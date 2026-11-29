import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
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
let currentCloudReports: FieldDocReport[] = [];
let currentSignedInUser: User | null = null;
let migrationInFlight = false;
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

export function getCurrentAuthUser(): User | null {
  return auth?.currentUser ?? currentSignedInUser;
}

function stopSnapshotListener(): void {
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

  // Pre-compress any legacy photo exceeding 420KB instead of dropping it
  const preparedSlots: FieldDocSlot[] = await Promise.all(
    (Array.isArray(report.slots) && report.slots.length > 0
      ? report.slots
      : [createBlankSlot()]
    ).map(async (slot) => ({
      desc: slot.desc,
      img:
        slot.img && slot.img.length > 420000
          ? await compressDataUrlForCloud(slot.img, 420000)
          : slot.img,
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

  try {
    const existingSnap = await getDoc(reportRef);
    if (existingSnap.exists()) {
      alreadyExistsInCloud = true;
      const existingData = existingSnap.data() as { ownerUid?: string };
      if (existingData.ownerUid) {
        preservedOwnerUid = existingData.ownerUid;
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, reportPath);
  }

  let existingSlotIds: string[] = [];
  if (alreadyExistsInCloud) {
    try {
      const slotSnap = await getDocs(slotsColRef);
      existingSlotIds = slotSnap.docs.map((d) => d.id);
    } catch {
      existingSlotIds = [];
    }
  }

  const baseReportPayload = {
    id: clamped.id,
    ownerUid: preservedOwnerUid,
    visibility: clamped.visibility,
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
    clientUpdatedMs: clamped.clientUpdatedMs,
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
      visibility: clamped.visibility,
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
  let finalClientUpdatedMs = clamped.clientUpdatedMs;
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
        finalClientUpdatedMs = Math.max(Date.now(), clamped.clientUpdatedMs + 1);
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

  return {
    ...report,
    id: clamped.id,
    ownerUid: preservedOwnerUid,
    visibility: clamped.visibility,
    slots: preparedSlots,
    slotCount: clamped.slotCount,
    filledCount: clamped.filledCount,
    updated: finalClientUpdatedMs,
    syncStatus: 'synced',
  };
}

/**
 * Non-destructively migrates any local-only or newer local reports from Arsip Tim into Firestore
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
      if (localItem.visibility === 'private') {
        const user = getCurrentAuthUser();
        if (!user || !user.emailVerified) continue;
      }

      const cloudMatch = knownCloudById.get(String(localItem.id));
      const needsUpload =
        localItem.syncStatus === 'local-only' ||
        (cloudMatch && (localItem.updated || 0) > (cloudMatch.updated || 0)) ||
        (!cloudSnapshotIds && !cloudMatch && localItem.syncStatus !== 'synced');

      if (!needsUpload) continue;

      try {
        const synced = await writeReportAndSlotsToFirestore(
          localItem,
          actorUid,
          cloudMatch?.ownerUid
        );
        updatedLocalList[i] = synced;
        uploadedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    if (uploadedCount > 0) {
      persistLocalReportsSafely(updatedLocalList);
    }
  } finally {
    migrationInFlight = false;
  }

  return { uploadedCount, failedCount };
}

export async function loadReportWithSlots(
  report: FieldDocReport
): Promise<FieldDocReport> {
  if (report.slots && report.slots.some((s) => Boolean(s.img || s.desc.trim()))) {
    return report;
  }

  if (report.id) {
    const memMatch = currentCloudReports.find((r) => String(r.id) === String(report.id));
    if (memMatch && memMatch.slots && memMatch.slots.some((s) => Boolean(s.img || s.desc.trim()))) {
      return memMatch;
    }
  }

  if (!db || !report.id) {
    return report;
  }

  const slotsPath = `${REPORTS_COLLECTION}/${report.id}/slots`;
  try {
    const snap = await getDocs(
      collection(db, REPORTS_COLLECTION, report.id, 'slots')
    );
    if (snap.empty) {
      const memMatch = currentCloudReports.find((r) => String(r.id) === String(report.id));
      if (memMatch && memMatch.slots?.length) return memMatch;
      return report;
    }

    const fetchedSlots = snap.docs
      .map((d) => {
        const data = d.data() as { slotIndex?: number; img?: string; desc?: string };
        const idNum = parseInt(d.id.replace(/\D/g, ''), 10);
        const slotIndex = typeof data.slotIndex === 'number' ? data.slotIndex : (isNaN(idNum) ? 0 : idNum);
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

    const hydrated: FieldDocReport = {
      ...report,
      slots: fetchedSlots.length > 0 ? fetchedSlots : (report.slots?.length ? report.slots : [createBlankSlot()]),
      syncStatus: 'synced',
    };

    const cIdx = currentCloudReports.findIndex((r) => String(r.id) === String(hydrated.id));
    if (cIdx >= 0) {
      currentCloudReports[cIdx] = hydrated;
    }

    return hydrated;
  } catch (error) {
    const memMatch = currentCloudReports.find((r) => String(r.id) === String(report.id));
    if (memMatch && memMatch.slots?.length) return memMatch;
    handleFirestoreError(error, OperationType.LIST, slotsPath);
    return report;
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

  const slots: FieldDocSlot[] =
    cachedLocal && cachedLocal.slots.length > 0 && cachedLocal.slots.some((s) => Boolean(s.img || s.desc.trim()))
      ? cachedLocal.slots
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
      const cIdx = currentCloudReports.findIndex((r) => String(r.id) === String(hydrated.id));
      if (cIdx >= 0) {
        currentCloudReports[cIdx] = hydrated;
      }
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
    let snap;
    try {
      snap = await getDocsFromServer(teamQuery);
    } catch {
      snap = await getDocs(teamQuery);
    }

    const localBeforeMerge = currentCloudReports.length > 0 ? currentCloudReports : getSanitizedLocalReports();
    const localById = new Map(localBeforeMerge.map((r) => [String(r.id), r]));
    const cloudIds = new Set<string>();
    const toHydrate: Array<{ report: FieldDocReport; notifyOpenEditor: boolean }> = [];
    const activeOpenId = activeCallbacks?.getActiveOpenReportId?.() ?? null;

    const cloudList: FieldDocReport[] = snap.docs.map((docSnap) => {
      const data = docSnap.data() as Record<string, unknown>;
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
    });

    const remoteDeleted: Array<{ id: string; title: string }> = [];
    for (const prevLocal of localBeforeMerge) {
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

    currentCloudReports = cloudList;
    const merged = mergeLocalAndCloudReports(localBeforeMerge, cloudList, {
      pruneDeletedSynced: true,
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

  callbacks.onReportsMerged([...currentCloudReports]);

  const firestore = db;
  if (!firestore) {
    callbacks.onStatusChange({
      mode: 'local',
      label: 'Cloud Database Unavailable',
    });
    return;
  }

  void testConnection();

  if (auth) {
    activeAuthUnsub = onAuthStateChanged(auth, async (user) => {
      currentSignedInUser = user;
      if (user && user.emailVerified && navigator.onLine) {
        try {
          await upsertUserPrivateProfile(user);
        } catch {}
      }
    });
  }

  const teamQuery = query(
    collection(firestore, REPORTS_COLLECTION),
    where('visibility', '==', 'team')
  );

  activeSnapshotUnsub = onSnapshot(
    teamQuery,
    async (snapshot) => {
      const existingById = new Map(currentCloudReports.map((r) => [String(r.id), r]));
      const cloudList: FieldDocReport[] = snapshot.docs.map((docSnap) => {
        const data = docSnap.data() as Record<string, unknown>;
        const id = String(data.id || docSnap.id);
        const cached = existingById.get(id);
        return mapCloudDocSnapToReport(id, data, cached);
      });

      currentCloudReports = cloudList;
      const user = getCurrentAuthUser();
      const actorUid = resolveActorUid(user);
      callbacks.onStatusChange({
        mode: 'connected',
        label: user?.displayName ? `Team Online (${user.displayName})` : 'Team Online Active',
        room: 'team',
        userEmail: user?.email || undefined,
        uid: actorUid,
      });
      callbacks.onReportsMerged([...currentCloudReports]);
    },
    (error) => {
      callbacks.onStatusChange({
        mode: 'disconnected',
        label: 'Cloud Disconnected',
      });
      callbacks.onError?.('Unable to load Online Archive.');
      try {
        handleFirestoreError(error, OperationType.LIST, REPORTS_COLLECTION);
      } catch {}
    }
  );
}

export const FieldDocStorageEngine = {
  async saveReport(report: FieldDocReport): Promise<FieldDocReport> {
    const safeId = report.id
      ? String(report.id).replace(/[^a-zA-Z0-9_\-]/g, '_')
      : generateFieldDocId();

    const baseSaved: FieldDocReport = {
      ...report,
      id: safeId,
      updated: Date.now(),
      visibility: report.visibility || 'team',
      syncStatus: 'synced',
    };

    const idx = currentCloudReports.findIndex((x) => String(x.id) === baseSaved.id);
    if (idx >= 0) currentCloudReports[idx] = baseSaved;
    else currentCloudReports.unshift(baseSaved);
    activeCallbacks?.onReportsMerged([...currentCloudReports]);

    const firestore = db;
    const actorUid = resolveActorUid(getCurrentAuthUser());
    if (firestore) {
      void writeReportAndSlotsToFirestore(baseSaved, actorUid, baseSaved.ownerUid)
        .then((synced) => {
          const rIdx = currentCloudReports.findIndex((x) => String(x.id) === synced.id);
          if (rIdx >= 0) currentCloudReports[rIdx] = synced;
          activeCallbacks?.onReportsMerged([...currentCloudReports]);
        })
        .catch(() => {});
    }

    return baseSaved;
  },

  getReports(): FieldDocReport[] {
    return [...currentCloudReports];
  },

  async deleteReport(id: string, visibility: 'team' | 'private' = 'team'): Promise<void> {
    const targetId = String(id);
    selfDeletedIds.add(targetId);
    currentCloudReports = currentCloudReports.filter((x) => String(x.id) !== targetId);
    activeCallbacks?.onReportsMerged([...currentCloudReports]);

    const firestore = db;
    if (firestore) {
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
