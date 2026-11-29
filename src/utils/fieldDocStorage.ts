import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  DEFAULT_FIELDDOC_ORG,
  DEFAULT_FIELDDOC_ROLE,
} from '../data/fieldDocAssets.ts';
import type {
  CloudConnectionState,
  FieldDocReport,
  FieldDocSlot,
} from '../types/fielddoc.ts';
import {
  FDOC_KEYS,
  clampFieldDocReportForCloud,
  createBlankSlot,
  generateFieldDocId,
  mergeLocalAndCloudReports,
  normalizeLegacyFieldDocDefaults,
  sanitizeLocalReports,
  todayEnglishDate,
} from './fieldDocLogic.ts';
import { compressDataUrlForCloud } from './fieldDocWatermark.ts';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
  testConnection,
} from './firebaseClient.ts';

const REPORTS_COLLECTION = 'fielddoc_reports';
const TEAM_DEVICE_UID_KEY = 'fdoc_team_device_uid';
const SLOTS_PER_BATCH = 5;

let activeAuthUnsub: Unsubscribe | null = null;
let activeSnapshotUnsub: Unsubscribe | null = null;
let activePrivateSnapshotUnsub: Unsubscribe | null = null;
let teamCloudReports: FieldDocReport[] = [];
let privateCloudReports: FieldDocReport[] = [];
let currentCloudReports: FieldDocReport[] = [];
let currentSignedInUser: User | null = null;
let migrationInFlight = false;
let initialLocalSyncAttempted = false;
const inFlightReportSaves = new Map<string, Promise<FieldDocReport>>();
const selfSavedTimestamps = new Map<string, number>();
const selfDeletedIds = new Set<string>();
let activeCallbacks: OnlineSyncCallbacks | null = null;

export interface OnlineSyncCallbacks {
  onReportsMerged: (reports: FieldDocReport[]) => void;
  onStatusChange: (status: CloudConnectionState) => void;
  onLocalMigrated?: (count: number) => void;
  onRemoteReportUpdated?: (report: FieldDocReport) => void;
  onRemoteReportDeleted?: (deletedReports: Array<{ id: string; title: string }>) => void;
  getActiveOpenReportId?: () => string | null;
  onError?: (msg: string) => void;
}

export function getOrCreateTeamActorUid(): string {
  try {
    const existing = window.localStorage.getItem(TEAM_DEVICE_UID_KEY);
    if (existing && /^team_[a-zA-Z0-9_\-]{4,100}$/.test(existing)) {
      return existing;
    }
    const generated = `team_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(TEAM_DEVICE_UID_KEY, generated);
    return generated;
  } catch {
    return `team_${Date.now().toString(36)}_web`;
  }
}

export function resolveActorUid(user: User | null): string {
  if (user && user.emailVerified && user.uid) {
    return user.uid;
  }
  return getOrCreateTeamActorUid();
}

export function getSanitizedLocalReports(): FieldDocReport[] {
  try {
    const raw = window.localStorage.getItem(FDOC_KEYS.localReports);
    const { reports, mutated } = sanitizeLocalReports(raw);
    if (mutated) {
      window.localStorage.setItem(FDOC_KEYS.localReports, JSON.stringify(reports));
    }
    return reports;
  } catch {
    return [];
  }
}

function persistLocalReportsSafely(reports: FieldDocReport[]): void {
  try {
    window.localStorage.setItem(FDOC_KEYS.localReports, JSON.stringify(reports));
  } catch {
    try {
      const compact = reports.slice(0, 15).map((r) => ({
        ...r,
        slots: r.slots.map((s) => ({ desc: s.desc, img: s.img })),
      }));
      window.localStorage.setItem(FDOC_KEYS.localReports, JSON.stringify(compact));
    } catch {
      // Ignore quota exhaustion
    }
  }
}

function upsertSingleLocalReport(report: FieldDocReport): FieldDocReport[] {
  const safeId = String(report.id || '');
  if (!safeId) return getSanitizedLocalReports();
  const list = getSanitizedLocalReports().filter((r) => String(r.id) !== safeId);
  list.unshift({ ...report, id: safeId });
  list.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  persistLocalReportsSafely(list);
  return list;
}

function removeSingleLocalReport(id: string): FieldDocReport[] {
  const safeId = String(id);
  const next = getSanitizedLocalReports().filter((r) => String(r.id) !== safeId);
  persistLocalReportsSafely(next);
  return next;
}

function rebuildCurrentCloudReports(): void {
  const byId = new Map<string, FieldDocReport>();
  for (const r of teamCloudReports) {
    if (r.id) byId.set(String(r.id), r);
  }
  for (const r of privateCloudReports) {
    if (!r.id) continue;
    const id = String(r.id);
    const existing = byId.get(id);
    if (!existing || (r.updated || 0) >= (existing.updated || 0)) {
      byId.set(id, r);
    }
  }
  currentCloudReports = Array.from(byId.values()).sort(
    (a, b) => (b.updated || 0) - (a.updated || 0)
  );
}

function upsertInMemoryCloudReport(report: FieldDocReport): void {
  const id = String(report.id || '');
  if (!id) return;
  if (report.visibility === 'private') {
    const pIdx = privateCloudReports.findIndex((r) => String(r.id) === id);
    if (pIdx >= 0) privateCloudReports[pIdx] = report;
    else privateCloudReports.unshift(report);
  } else {
    const tIdx = teamCloudReports.findIndex((r) => String(r.id) === id);
    if (tIdx >= 0) teamCloudReports[tIdx] = report;
    else teamCloudReports.unshift(report);
  }
  rebuildCurrentCloudReports();
}

export function getCurrentAuthUser(): User | null {
  return auth?.currentUser ?? currentSignedInUser;
}

function stopPrivateSnapshotListener(): void {
  if (activePrivateSnapshotUnsub) {
    try {
      activePrivateSnapshotUnsub();
    } catch {
      // Ignore
    }
    activePrivateSnapshotUnsub = null;
  }
  privateCloudReports = [];
}

function stopSnapshotListener(): void {
  stopPrivateSnapshotListener();
  if (activeSnapshotUnsub) {
    try {
      activeSnapshotUnsub();
    } catch {
      // Ignore
    }
    activeSnapshotUnsub = null;
  }
}

export function stopOnlineFirebaseSync(): void {
  stopSnapshotListener();
  if (activeAuthUnsub) {
    try {
      activeAuthUnsub();
    } catch {
      // Ignore
    }
    activeAuthUnsub = null;
  }
}

async function upsertUserPrivateProfile(user: User): Promise<void> {
  if (!db || !user.emailVerified) return;
  const path = `users/${user.uid}/private/profile`;
  try {
    await setDoc(
      doc(db, 'users', user.uid, 'private', 'profile'),
      {
        uid: user.uid,
        displayName: (user.displayName || DEFAULT_FIELDDOC_ROLE).slice(0, 120),
        email: (user.email || '').slice(0, 200),
        roleLabel: DEFAULT_FIELDDOC_ROLE,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

async function writeReportAndSlotsToFirestore(
  report: FieldDocReport,
  actorUid: string,
  existingOwnerUid?: string
): Promise<FieldDocReport> {
  const firestore = db;
  if (!firestore) throw new Error('Firestore has not been initialized.');

  // Pre-compress any photo exceeding 420KB instead of dropping it
  const preparedSlots: FieldDocSlot[] = await Promise.all(
    (Array.isArray(report.slots) && report.slots.length > 0
      ? report.slots
      : [createBlankSlot()]
    ).map(async (slot) => ({
      desc: typeof slot.desc === 'string' ? slot.desc : '',
      img:
        slot.img && slot.img.length > 420000
          ? await compressDataUrlForCloud(slot.img, 420000)
          : slot.img || '',
    }))
  );

  const clamped = clampFieldDocReportForCloud(
    { ...report, slots: preparedSlots },
    existingOwnerUid || actorUid
  );
  const reportPath = `${REPORTS_COLLECTION}/${clamped.id}`;
  const reportRef = doc(firestore, REPORTS_COLLECTION, clamped.id);
  const slotsColRef = collection(firestore, REPORTS_COLLECTION, clamped.id, 'slots');

  let alreadyExistsInCloud = false;
  let preservedOwnerUid = clamped.ownerUid;
  let preservedVisibility: 'team' | 'private' = clamped.visibility;

  try {
    let existingSnap;
    try {
      existingSnap = await getDocFromServer(reportRef);
    } catch {
      existingSnap = await getDoc(reportRef);
    }
    if (existingSnap.exists()) {
      alreadyExistsInCloud = true;
      const existingData = existingSnap.data() as {
        ownerUid?: string;
        visibility?: string;
      };
      if (existingData.ownerUid) {
        preservedOwnerUid = existingData.ownerUid;
      }
      const user = getCurrentAuthUser();
      const isVerifiedOwner = Boolean(
        user && user.emailVerified && user.uid === preservedOwnerUid
      );
      if (!isVerifiedOwner && existingData.visibility === 'team') {
        preservedVisibility = 'team';
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, reportPath);
  }

  let existingSlotIds: string[] = [];
  if (alreadyExistsInCloud) {
    try {
      let slotSnap;
      try {
        slotSnap = await getDocsFromServer(slotsColRef);
      } catch {
        slotSnap = await getDocs(slotsColRef);
      }
      existingSlotIds = slotSnap.docs.map((d) => d.id);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `${reportPath}/slots`);
    }
  }

  let finalClientUpdatedMs = Math.max(Date.now(), clamped.clientUpdatedMs);

  const baseReportPayload = {
    id: clamped.id,
    ownerUid: preservedOwnerUid,
    visibility: preservedVisibility,
    org: clamped.org,
    site: clamped.site,
    title: clamped.title,
    date: clamped.date,
    wmOn: clamped.wmOn,
    wmLoc: clamped.wmLoc,
    wmGps: clamped.wmGps,
    author: clamped.author,
    roleLabel: clamped.roleLabel,
    slotCount: clamped.slotCount,
    filledCount: clamped.filledCount,
    clientUpdatedMs: finalClientUpdatedMs,
    updatedAt: serverTimestamp(),
  };

  const desiredSlotIds = new Set<string>();
  const slotOps = clamped.slots.map((slot, idx) => {
    const slotId = `slot_${idx}`;
    desiredSlotIds.add(slotId);
    const slotRef = doc(firestore, REPORTS_COLLECTION, clamped.id, 'slots', slotId);
    const isExistingSlot = existingSlotIds.includes(slotId);

    const slotPayload = {
      reportId: clamped.id,
      ownerUid: preservedOwnerUid,
      visibility: preservedVisibility,
      slotIndex: idx,
      img: slot.img,
      desc: slot.desc,
      updatedAt: serverTimestamp(),
    };

    return { slotRef, isExistingSlot, slotPayload };
  });

  const deleteRefs: DocumentReference[] = existingSlotIds
    .filter((oldSlotId) => !desiredSlotIds.has(oldSlotId))
    .map((oldSlotId) => doc(firestore, REPORTS_COLLECTION, clamped.id, 'slots', oldSlotId));

  selfDeletedIds.delete(clamped.id);
  selfSavedTimestamps.set(clamped.id, finalClientUpdatedMs);

  try {
    if (alreadyExistsInCloud) {
      // Commit slot updates/creations/deletes FIRST so remote onSnapshot listeners
      // only receive the parent update once all photo slots are already committed.
      for (let i = 0; i < slotOps.length; i += SLOTS_PER_BATCH) {
        const chunkBatch = writeBatch(firestore);
        for (const op of slotOps.slice(i, i + SLOTS_PER_BATCH)) {
          if (op.isExistingSlot) {
            chunkBatch.update(op.slotRef, op.slotPayload);
          } else {
            chunkBatch.set(op.slotRef, {
              ...op.slotPayload,
              createdAt: serverTimestamp(),
            });
          }
        }
        await chunkBatch.commit();
      }

      for (let i = 0; i < deleteRefs.length; i += 10) {
        const delBatch = writeBatch(firestore);
        for (const ref of deleteRefs.slice(i, i + 10)) {
          delBatch.delete(ref);
        }
        await delBatch.commit();
      }

      const finalBatch = writeBatch(firestore);
      finalBatch.update(reportRef, baseReportPayload);
      await finalBatch.commit();
    } else {
      // New report: Batch 1 creates parent + first SLOTS_PER_BATCH slots
      const firstBatch = writeBatch(firestore);
      firstBatch.set(reportRef, {
        ...baseReportPayload,
        createdAt: serverTimestamp(),
      });

      for (const op of slotOps.slice(0, SLOTS_PER_BATCH)) {
        if (op.isExistingSlot) {
          firstBatch.update(op.slotRef, op.slotPayload);
        } else {
          firstBatch.set(op.slotRef, {
            ...op.slotPayload,
            createdAt: serverTimestamp(),
          });
        }
      }
      await firstBatch.commit();

      for (let i = SLOTS_PER_BATCH; i < slotOps.length; i += SLOTS_PER_BATCH) {
        const chunkBatch = writeBatch(firestore);
        for (const op of slotOps.slice(i, i + SLOTS_PER_BATCH)) {
          if (op.isExistingSlot) {
            chunkBatch.update(op.slotRef, op.slotPayload);
          } else {
            chunkBatch.set(op.slotRef, {
              ...op.slotPayload,
              createdAt: serverTimestamp(),
            });
          }
        }
        await chunkBatch.commit();
      }

      if (slotOps.length > SLOTS_PER_BATCH) {
        finalClientUpdatedMs = Math.max(Date.now(), finalClientUpdatedMs + 1);
        selfSavedTimestamps.set(clamped.id, finalClientUpdatedMs);
        await updateDoc(reportRef, {
          clientUpdatedMs: finalClientUpdatedMs,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, reportPath);
  }

  return normalizeLegacyFieldDocDefaults({
    ...report,
    id: clamped.id,
    ownerUid: preservedOwnerUid,
    visibility: preservedVisibility,
    org: clamped.org,
    site: clamped.site,
    title: clamped.title,
    date: clamped.date,
    wmOn: clamped.wmOn,
    wmLoc: clamped.wmLoc,
    wmGps: clamped.wmGps,
    author: clamped.author,
    email: clamped.roleLabel,
    slots: preparedSlots,
    slotCount: clamped.slotCount,
    filledCount: clamped.filledCount,
    updated: finalClientUpdatedMs,
    syncStatus: 'synced',
  });
}

/**
 * Non-destructively migrates any local-only or newer local reports from Team Archive into Firestore
 * without deleting or overwriting existing local archives. Works for all users without login.
 */
export async function syncLocalArchiveToCloud(
  cloudSnapshotIds?: Set<string>
): Promise<{ uploadedCount: number; failedCount: number }> {
  if (!db || !navigator.onLine || migrationInFlight) {
    return { uploadedCount: 0, failedCount: 0 };
  }

  migrationInFlight = true;
  let uploadedCount = 0;
  let failedCount = 0;
  const actorUid = resolveActorUid(getCurrentAuthUser());

  try {
    const localList = getSanitizedLocalReports();
    const knownCloudById = new Map(
      currentCloudReports.map((r) => [String(r.id), r])
    );

    const updatedLocalList = [...localList];

    for (let i = 0; i < updatedLocalList.length; i++) {
      const localItem = updatedLocalList[i];
      if (!localItem.id || !localItem.title?.trim()) continue;
      if (selfDeletedIds.has(String(localItem.id))) continue;
      if (localItem.visibility === 'private') {
        const user = getCurrentAuthUser();
        if (!user || !user.emailVerified) continue;
      }

      const cloudMatch = knownCloudById.get(String(localItem.id));
      const needsUpload =
        localItem.syncStatus !== 'synced' ||
        !cloudMatch ||
        (localItem.updated || 0) > (cloudMatch.updated || 0) ||
        Boolean(cloudSnapshotIds && !cloudSnapshotIds.has(String(localItem.id)));

      if (!needsUpload) continue;

      try {
        const synced = await writeReportAndSlotsToFirestore(
          localItem,
          actorUid,
          cloudMatch?.ownerUid
        );
        updatedLocalList[i] = synced;
        upsertInMemoryCloudReport(synced);
        uploadedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    if (uploadedCount > 0) {
      persistLocalReportsSafely(updatedLocalList);
      activeCallbacks?.onReportsMerged(FieldDocStorageEngine.getReports());
    }
  } finally {
    migrationInFlight = false;
  }

  return { uploadedCount, failedCount };
}

/**
 * Always loads authoritative slots and parent metadata from Firestore when online & synced,
 * so clicking "Edit" on any archived report shows the exact latest saved photos & descriptions.
 */
export async function loadReportWithSlots(
  report: FieldDocReport
): Promise<FieldDocReport> {
  const localMatch = report.id
    ? getSanitizedLocalReports().find((r) => String(r.id) === String(report.id))
    : undefined;

  if (!db || !report.id || !navigator.onLine) {
    if (localMatch && (localMatch.updated || 0) >= (report.updated || 0)) {
      return localMatch;
    }
    return report;
  }

  // Keep unsynced local edits intact if local version is strictly newer
  if (
    report.syncStatus === 'local-only' &&
    (!localMatch || (report.updated || 0) >= (localMatch.updated || 0))
  ) {
    return report;
  }
  if (
    localMatch &&
    localMatch.syncStatus === 'local-only' &&
    (localMatch.updated || 0) > (report.updated || 0)
  ) {
    return localMatch;
  }

  const reportPath = `${REPORTS_COLLECTION}/${report.id}`;
  const slotsPath = `${reportPath}/slots`;
  const reportRef = doc(db, REPORTS_COLLECTION, report.id);
  const slotsColRef = collection(db, REPORTS_COLLECTION, report.id, 'slots');

  try {
    let parentSnap;
    try {
      parentSnap = await getDocFromServer(reportRef);
    } catch {
      parentSnap = await getDoc(reportRef);
    }

    let slotSnap;
    try {
      slotSnap = await getDocsFromServer(slotsColRef);
    } catch {
      slotSnap = await getDocs(slotsColRef);
    }

    const baseFromParent = parentSnap.exists()
      ? mapCloudDocSnapToReport(
          report.id,
          parentSnap.data() as Record<string, unknown>,
          report
        )
      : report;

    if (slotSnap.empty) {
      if (localMatch && localMatch.slots?.some((s) => Boolean(s.img || s.desc.trim()))) {
        return { ...baseFromParent, slots: localMatch.slots };
      }
      return baseFromParent;
    }

    const fetchedSlots = slotSnap.docs
      .map((d) => {
        const data = d.data() as { slotIndex?: number; img?: string; desc?: string };
        const idNum = parseInt(d.id.replace(/\D/g, ''), 10);
        const slotIndex =
          typeof data.slotIndex === 'number'
            ? data.slotIndex
            : isNaN(idNum)
              ? 0
              : idNum;
        return {
          slotIndex,
          img: typeof data.img === 'string' ? data.img : '',
          desc: typeof data.desc === 'string' ? data.desc : '',
        };
      })
      .sort((a, b) => a.slotIndex - b.slotIndex)
      .map((d): FieldDocSlot => ({
        img: d.img,
        desc: d.desc,
      }));

    const hydrated: FieldDocReport = normalizeLegacyFieldDocDefaults({
      ...baseFromParent,
      slots:
        fetchedSlots.length > 0
          ? fetchedSlots
          : baseFromParent.slots?.length
            ? baseFromParent.slots
            : [createBlankSlot()],
      slotCount: fetchedSlots.length > 0 ? fetchedSlots.length : baseFromParent.slotCount,
      filledCount: fetchedSlots.filter((s) => Boolean(s.img)).length,
      syncStatus: 'synced',
    });

    upsertInMemoryCloudReport(hydrated);
    upsertSingleLocalReport(hydrated);

    return hydrated;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, slotsPath);
  }
}

function mapCloudDocSnapToReport(
  id: string,
  data: Record<string, unknown>,
  cachedLocal?: FieldDocReport
): FieldDocReport {
  const slotCount =
    typeof data.slotCount === 'number' && data.slotCount > 0
      ? data.slotCount
      : cachedLocal?.slots.length || 3;

  const cloudUpdated =
    typeof data.clientUpdatedMs === 'number' ? data.clientUpdatedMs : Date.now();
  const isStaleCache =
    Boolean(cachedLocal) && cloudUpdated > (cachedLocal?.updated || 0);

  const cachedHasContent = Boolean(
    cachedLocal &&
      cachedLocal.slots.length > 0 &&
      cachedLocal.slots.some((s) => Boolean(s.img || s.desc.trim()))
  );

  const slots: FieldDocSlot[] =
    cachedHasContent && (!isStaleCache || cachedLocal!.slots.length === slotCount)
      ? cachedLocal!.slots
      : Array.from({ length: slotCount }, createBlankSlot);

  return normalizeLegacyFieldDocDefaults({
    id,
    org:
      typeof data.org === 'string' && data.org.trim()
        ? data.org
        : DEFAULT_FIELDDOC_ORG,
    site: typeof data.site === 'string' ? data.site : '',
    title: typeof data.title === 'string' ? data.title : 'Untitled Report',
    date: typeof data.date === 'string' && data.date ? data.date : todayEnglishDate(),
    wmOn: data.wmOn === undefined ? true : Boolean(data.wmOn),
    wmLoc: typeof data.wmLoc === 'string' ? data.wmLoc : '',
    wmGps: typeof data.wmGps === 'string' ? data.wmGps : '',
    author: typeof data.author === 'string' ? data.author : 'Technician',
    email: typeof data.roleLabel === 'string' ? data.roleLabel : DEFAULT_FIELDDOC_ROLE,
    updated: cloudUpdated,
    ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : undefined,
    visibility: data.visibility === 'private' ? 'private' : 'team',
    slotCount,
    filledCount:
      typeof data.filledCount === 'number'
        ? data.filledCount
        : slots.filter((s) => Boolean(s.img)).length,
    slots,
    syncStatus: 'synced',
  });
}

async function hydrateStaleReportsInBackground(
  reportsToHydrate: Array<{ report: FieldDocReport; notifyOpenEditor: boolean }>,
  callbacks: OnlineSyncCallbacks | null
): Promise<void> {
  if (reportsToHydrate.length === 0) return;
  let anyHydrated = false;
  for (const item of reportsToHydrate) {
    try {
      const hydrated = await loadReportWithSlots(item.report);
      anyHydrated = true;
      if (item.notifyOpenEditor) {
        callbacks?.onRemoteReportUpdated?.(hydrated);
      }
    } catch {
      // Keep summary metadata intact if offline/transiently unavailable
    }
  }
  if (anyHydrated) {
    callbacks?.onReportsMerged(FieldDocStorageEngine.getReports());
  }
}

export async function refreshTeamArchiveFromServer(): Promise<FieldDocReport[]> {
  const firestore = db;
  if (!firestore || !navigator.onLine) {
    return FieldDocStorageEngine.getReports();
  }

  const teamQuery = query(
    collection(firestore, REPORTS_COLLECTION),
    where('visibility', '==', 'team')
  );

  try {
    let teamSnap;
    try {
      teamSnap = await getDocsFromServer(teamQuery);
    } catch {
      teamSnap = await getDocs(teamQuery);
    }

    const user = getCurrentAuthUser();
    let ownerSnap = null;
    if (user && user.emailVerified && user.uid) {
      const ownerQuery = query(
        collection(firestore, REPORTS_COLLECTION),
        where('ownerUid', '==', user.uid)
      );
      try {
        ownerSnap = await getDocsFromServer(ownerQuery);
      } catch {
        try {
          ownerSnap = await getDocs(ownerQuery);
        } catch {
          ownerSnap = null;
        }
      }
    }

    const localList = getSanitizedLocalReports();
    const localById = new Map<string, FieldDocReport>();
    for (const r of localList) {
      if (r.id) localById.set(String(r.id), r);
    }
    for (const r of currentCloudReports) {
      if (r.id) {
        const prev = localById.get(String(r.id));
        if (!prev || (r.updated || 0) >= (prev.updated || 0)) {
          localById.set(String(r.id), r);
        }
      }
    }

    const cloudIds = new Set<string>();
    const toHydrate: Array<{ report: FieldDocReport; notifyOpenEditor: boolean }> = [];
    const activeOpenId = activeCallbacks?.getActiveOpenReportId?.() ?? null;

    const mapDoc = (docSnap: { id: string; data: () => Record<string, unknown> }) => {
      const data = docSnap.data();
      const id = String(data.id || docSnap.id);
      cloudIds.add(id);
      const cachedLocal = localById.get(id);
      const mapped = mapCloudDocSnapToReport(id, data, cachedLocal);
      const isRemoteNewer =
        Boolean(cachedLocal && (mapped.updated || 0) > (cachedLocal.updated || 0)) &&
        selfSavedTimestamps.get(id) !== mapped.updated;
      const isOpen = activeOpenId === id;
      if (isRemoteNewer || (isOpen && selfSavedTimestamps.get(id) !== mapped.updated)) {
        toHydrate.push({ report: mapped, notifyOpenEditor: isOpen });
      }
      return mapped;
    };

    teamCloudReports = teamSnap.docs.map(mapDoc);
    if (ownerSnap) {
      privateCloudReports = ownerSnap.docs
        .map(mapDoc)
        .filter((r) => r.visibility === 'private');
    }
    rebuildCurrentCloudReports();

    const remoteDeleted: Array<{ id: string; title: string }> = [];
    for (const prevLocal of localList) {
      const lid = String(prevLocal.id || '');
      if (
        lid &&
        prevLocal.syncStatus === 'synced' &&
        !cloudIds.has(lid) &&
        !selfDeletedIds.has(lid)
      ) {
        remoteDeleted.push({ id: lid, title: prevLocal.title || 'Untitled Report' });
      }
    }

    const merged = mergeLocalAndCloudReports(localList, currentCloudReports, {
      pruneDeletedSynced: true,
      deletedIds: selfDeletedIds,
    });
    persistLocalReportsSafely(merged);
    activeCallbacks?.onReportsMerged(merged);
    if (remoteDeleted.length > 0) {
      activeCallbacks?.onRemoteReportDeleted?.(remoteDeleted);
    }
    if (toHydrate.length > 0) {
      void hydrateStaleReportsInBackground(toHydrate, activeCallbacks);
    }
    return merged;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, REPORTS_COLLECTION);
  }
}

export function initOnlineFirebaseSync(callbacks: OnlineSyncCallbacks): void {
  stopOnlineFirebaseSync();
  activeCallbacks = callbacks;
  initialLocalSyncAttempted = false;

  // Immediately emit locally cached & merged reports so existing local archives never vanish
  callbacks.onReportsMerged(FieldDocStorageEngine.getReports());

  const firestore = db;
  if (!firestore) {
    callbacks.onStatusChange({
      mode: 'local',
      label: 'Cloud Database Unavailable',
    });
    return;
  }

  void testConnection();

  const processSnapshotUpdate = (fromCache: boolean) => {
    rebuildCurrentCloudReports();
    const localList = getSanitizedLocalReports();
    const merged = mergeLocalAndCloudReports(localList, currentCloudReports, {
      pruneDeletedSynced: !fromCache,
      deletedIds: selfDeletedIds,
    });
    persistLocalReportsSafely(merged);

    const user = getCurrentAuthUser();
    const actorUid = resolveActorUid(user);
    callbacks.onStatusChange({
      mode: 'connected',
      label: user?.displayName ? `Team Online (${user.displayName})` : 'Team Online Active',
      room: 'team',
      userEmail: user?.email || undefined,
      uid: actorUid,
    });
    callbacks.onReportsMerged(merged);
  };

  if (auth) {
    activeAuthUnsub = onAuthStateChanged(auth, async (user) => {
      currentSignedInUser = user;
      stopPrivateSnapshotListener();

      if (user && user.emailVerified) {
        if (navigator.onLine) {
          try {
            await upsertUserPrivateProfile(user);
          } catch {
            // Ignore profile sync failure
          }
        }
        const ownerQuery = query(
          collection(firestore, REPORTS_COLLECTION),
          where('ownerUid', '==', user.uid)
        );
        activePrivateSnapshotUnsub = onSnapshot(
          ownerQuery,
          (snapshot) => {
            const localById = new Map(
              getSanitizedLocalReports().map((r) => [String(r.id), r])
            );
            for (const r of currentCloudReports) {
              if (r.id) localById.set(String(r.id), r);
            }
            privateCloudReports = snapshot.docs
              .map((docSnap) => {
                const data = docSnap.data() as Record<string, unknown>;
                const id = String(data.id || docSnap.id);
                return mapCloudDocSnapToReport(id, data, localById.get(id));
              })
              .filter((r) => r.visibility === 'private');
            processSnapshotUpdate(snapshot.metadata.fromCache);
          },
          () => {
            // Keep team listener active even if private listener fails
          }
        );
      }
    });
  }

  const teamQuery = query(
    collection(firestore, REPORTS_COLLECTION),
    where('visibility', '==', 'team')
  );

  activeSnapshotUnsub = onSnapshot(
    teamQuery,
    (snapshot) => {
      const localList = getSanitizedLocalReports();
      const cacheById = new Map<string, FieldDocReport>();
      for (const r of localList) {
        if (r.id) cacheById.set(String(r.id), r);
      }
      for (const r of currentCloudReports) {
        if (r.id) {
          const prev = cacheById.get(String(r.id));
          if (!prev || (r.updated || 0) >= (prev.updated || 0)) {
            cacheById.set(String(r.id), r);
          }
        }
      }

      const toHydrate: Array<{ report: FieldDocReport; notifyOpenEditor: boolean }> = [];
      const activeOpenId = callbacks.getActiveOpenReportId?.() ?? null;
      const cloudIds = new Set<string>();

      teamCloudReports = snapshot.docs.map((docSnap) => {
        const data = docSnap.data() as Record<string, unknown>;
        const id = String(data.id || docSnap.id);
        cloudIds.add(id);
        const cached = cacheById.get(id);
        const mapped = mapCloudDocSnapToReport(id, data, cached);
        const isRemoteNewer =
          Boolean(cached && (mapped.updated || 0) > (cached.updated || 0)) &&
          selfSavedTimestamps.get(id) !== mapped.updated;
        const isOpen = activeOpenId === id;
        if (isRemoteNewer && (!snapshot.metadata.fromCache || isOpen)) {
          toHydrate.push({ report: mapped, notifyOpenEditor: isOpen });
        }
        return mapped;
      });

      processSnapshotUpdate(snapshot.metadata.fromCache);

      if (!snapshot.metadata.fromCache) {
        if (toHydrate.length > 0) {
          void hydrateStaleReportsInBackground(toHydrate, callbacks);
        }
        if (!initialLocalSyncAttempted) {
          initialLocalSyncAttempted = true;
          void syncLocalArchiveToCloud(cloudIds).then((res) => {
            if (res.uploadedCount > 0) {
              callbacks.onLocalMigrated?.(res.uploadedCount);
            }
          });
        }
      }
    },
    (error) => {
      callbacks.onStatusChange({
        mode: 'disconnected',
        label: 'Cloud Disconnected',
      });
      callbacks.onError?.('Unable to load Online Archive.');
      try {
        handleFirestoreError(error, OperationType.LIST, REPORTS_COLLECTION);
      } catch {
        // Logged inside handleFirestoreError
      }
    }
  );
}

export const FieldDocStorageEngine = {
  async saveReport(report: FieldDocReport): Promise<FieldDocReport> {
    const safeId = report.id
      ? String(report.id).replace(/[^a-zA-Z0-9_\-]/g, '_')
      : generateFieldDocId();

    const nowMs = Date.now();
    const localDraft: FieldDocReport = normalizeLegacyFieldDocDefaults({
      ...report,
      id: safeId,
      updated: nowMs,
      visibility: report.visibility || 'team',
      slotCount: report.slots?.length || 1,
      filledCount: (report.slots || []).filter((s) => Boolean(s.img)).length,
      syncStatus: 'local-only',
    });

    // Save locally immediately so work is never lost even offline
    upsertSingleLocalReport(localDraft);
    activeCallbacks?.onReportsMerged(FieldDocStorageEngine.getReports());

    const firestore = db;
    if (!firestore || !navigator.onLine) {
      return localDraft;
    }

    const prevSave = inFlightReportSaves.get(safeId);
    const runSave = async (): Promise<FieldDocReport> => {
      if (prevSave) {
        try {
          await prevSave;
        } catch {
          // Proceed even if prior attempt failed
        }
      }

      const actorUid = resolveActorUid(getCurrentAuthUser());
      const synced = await writeReportAndSlotsToFirestore(
        localDraft,
        actorUid,
        localDraft.ownerUid
      );

      upsertInMemoryCloudReport(synced);
      upsertSingleLocalReport(synced);
      activeCallbacks?.onReportsMerged(FieldDocStorageEngine.getReports());
      return synced;
    };

    const savePromise = runSave();
    inFlightReportSaves.set(safeId, savePromise);
    try {
      return await savePromise;
    } finally {
      if (inFlightReportSaves.get(safeId) === savePromise) {
        inFlightReportSaves.delete(safeId);
      }
    }
  },

  getReports(): FieldDocReport[] {
    return mergeLocalAndCloudReports(
      getSanitizedLocalReports(),
      currentCloudReports,
      { deletedIds: selfDeletedIds }
    );
  },

  async deleteReport(id: string, _visibility: 'team' | 'private' = 'team'): Promise<void> {
    const targetId = String(id);
    selfDeletedIds.add(targetId);
    teamCloudReports = teamCloudReports.filter((x) => String(x.id) !== targetId);
    privateCloudReports = privateCloudReports.filter((x) => String(x.id) !== targetId);
    rebuildCurrentCloudReports();
    removeSingleLocalReport(targetId);
    activeCallbacks?.onReportsMerged(FieldDocStorageEngine.getReports());

    const firestore = db;
    if (firestore && navigator.onLine) {
      const parentRef = doc(firestore, REPORTS_COLLECTION, targetId);
      try {
        const slotSnap = await getDocs(
          collection(firestore, REPORTS_COLLECTION, targetId, 'slots')
        );
        const slotRefs = slotSnap.docs.map((d) => d.ref);
        for (let i = 0; i < slotRefs.length; i += 10) {
          const chunk = writeBatch(firestore);
          for (const ref of slotRefs.slice(i, i + 10)) {
            chunk.delete(ref);
          }
          await chunk.commit();
        }
        const parentBatch = writeBatch(firestore);
        parentBatch.delete(parentRef);
        await parentBatch.commit();
      } catch (error) {
        selfDeletedIds.delete(targetId);
        handleFirestoreError(error, OperationType.DELETE, `${REPORTS_COLLECTION}/${targetId}`);
      }
    }
  },
};
