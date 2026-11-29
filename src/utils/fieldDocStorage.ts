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
      const slotSnap = await getDocs(
        query(slotsColRef, where('visibility', '==', clamped.visibility))
      );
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
      slotIndex: slot.slotIndex,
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
  if (!db || !navigator.onLine || !report.id) {
    return report;
  }

  const slotsPath = `${REPORTS_COLLECTION}/${report.id}/slots`;
  try {
    const q = query(
      collection(db, REPORTS_COLLECTION, report.id, 'slots'),
      where('visibility', '==', report.visibility || 'team')
    );
    const snap = await getDocs(q);
    if (snap.empty) {
      return report;
    }

    const fetchedSlots = snap.docs
      .map((d) => d.data() as { slotIndex?: number; img?: string; desc?: string })
      .sort((a, b) => (a.slotIndex ?? 0) - (b.slotIndex ?? 0))
      .map((d): FieldDocSlot => ({
        img: typeof d.img === 'string' ? d.img : '',
        desc: typeof d.desc === 'string' ? d.desc : '',
      }));

    const hydrated: FieldDocReport = {
      ...report,
      slots: fetchedSlots.length > 0 ? fetchedSlots : [createBlankSlot()],
      syncStatus: 'synced',
    };

    const localList = getSanitizedLocalReports();
    const idx = localList.findIndex((x) => String(x.id) === String(hydrated.id));
    if (idx >= 0) localList[idx] = hydrated;
    else localList.unshift(hydrated);
    persistLocalReportsSafely(localList);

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

  const slots: FieldDocSlot[] =
    cachedLocal && cachedLocal.slots.length > 0 && !isStaleCache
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

    const localBeforeMerge = getSanitizedLocalReports();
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

  // Immediately render existing local Arsip Tim so nothing is ever lost or hidden
  callbacks.onReportsMerged(getSanitizedLocalReports());

  const firestore = db;
  if (!firestore) {
    callbacks.onStatusChange({
      mode: 'local',
      label: 'Local Storage',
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
        } catch {
          // Optional profile sync never blocks shared team archive
        }
      }
    });
  }

  if (!navigator.onLine) {
    callbacks.onStatusChange({
      mode: 'disconnected',
      label: 'Offline (Local Backup Saved)',
    });
    callbacks.onReportsMerged(getSanitizedLocalReports());
    return;
  }

  const teamQuery = query(
    collection(firestore, REPORTS_COLLECTION),
    where('visibility', '==', 'team')
  );

  let firstSnapshotHandled = false;

  activeSnapshotUnsub = onSnapshot(
    teamQuery,
    async (snapshot) => {
      const localBeforeMerge = getSanitizedLocalReports();
      const localById = new Map(localBeforeMerge.map((r) => [String(r.id), r]));
      const cloudIds = new Set<string>();
      const activeOpenId = callbacks.getActiveOpenReportId?.() ?? null;
      const toHydrate: Array<{ report: FieldDocReport; notifyOpenEditor: boolean }> = [];

      const explicitRemovedIds = new Set<string>();
      const remoteDeletedMap = new Map<string, string>();

      for (const change of snapshot.docChanges()) {
        if (change.type === 'removed') {
          const removedId = String(change.doc.id);
          explicitRemovedIds.add(removedId);
          if (selfDeletedIds.has(removedId)) {
            selfDeletedIds.delete(removedId);
          } else {
            const rawTitle = change.doc.data()?.title;
            const fallbackTitle = localById.get(removedId)?.title;
            remoteDeletedMap.set(
              removedId,
              typeof rawTitle === 'string' && rawTitle.trim()
                ? rawTitle
                : fallbackTitle || 'Untitled Report'
            );
          }
        }
      }

      const cloudList: FieldDocReport[] = snapshot.docs.map((docSnap) => {
        const data = docSnap.data() as Record<string, unknown>;
        const id = String(data.id || docSnap.id);
        cloudIds.add(id);

        const cachedLocal = localById.get(id);
        const mapped = mapCloudDocSnapToReport(id, data, cachedLocal);
        const isEchoFromSelf = selfSavedTimestamps.get(id) === mapped.updated;
        const isCloudNewerThanLocal =
          !cachedLocal || (mapped.updated || 0) > (cachedLocal.updated || 0);
        const isOpenInEditor = activeOpenId === id;

        if (!isEchoFromSelf && isCloudNewerThanLocal && (cachedLocal || isOpenInEditor)) {
          toHydrate.push({
            report: mapped,
            notifyOpenEditor: isOpenInEditor,
          });
        }

        return mapped;
      });

      const authoritativeServerSync = !snapshot.metadata.fromCache;
      if (authoritativeServerSync) {
        for (const prevLocal of localBeforeMerge) {
          const lid = String(prevLocal.id || '');
          if (
            lid &&
            prevLocal.syncStatus === 'synced' &&
            !cloudIds.has(lid) &&
            !selfDeletedIds.has(lid) &&
            !remoteDeletedMap.has(lid)
          ) {
            remoteDeletedMap.set(lid, prevLocal.title || 'Untitled Report');
          }
        }
      }

      currentCloudReports = cloudList;
      const merged = mergeLocalAndCloudReports(localBeforeMerge, cloudList, {
        pruneDeletedSynced: authoritativeServerSync || explicitRemovedIds.size > 0,
        deletedIds: explicitRemovedIds,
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

      if (remoteDeletedMap.size > 0) {
        callbacks.onRemoteReportDeleted?.(
          Array.from(remoteDeletedMap.entries()).map(([id, title]) => ({ id, title }))
        );
      }

      if (toHydrate.length > 0) {
        void hydrateStaleReportsInBackground(toHydrate, callbacks);
      }

      if (!firstSnapshotHandled && authoritativeServerSync) {
        firstSnapshotHandled = true;
        const { uploadedCount } = await syncLocalArchiveToCloud(cloudIds);
        if (uploadedCount > 0) {
          callbacks.onLocalMigrated?.(uploadedCount);
        }
      }
    },
    (error) => {
      callbacks.onStatusChange({
        mode: 'disconnected',
        label: 'Cloud Disconnected (Local Mode)',
      });
      callbacks.onError?.('Unable to load Online Archive. Showing local archive.');
      try {
        handleFirestoreError(error, OperationType.LIST, REPORTS_COLLECTION);
      } catch {
        // Keep UI resilient while preserving structured console diagnostics
      }
    }
  );
}

export const FieldDocStorageEngine = {
  async saveReport(report: FieldDocReport): Promise<FieldDocReport> {
    const safeId = report.id
      ? String(report.id).replace(/[^a-zA-Z0-9_\-]/g, '_')
      : generateFieldDocId();

    const runSave = async (): Promise<FieldDocReport> => {
      const baseSaved: FieldDocReport = {
        ...report,
        id: safeId,
        updated: Date.now(),
        visibility: report.visibility || 'team',
        syncStatus: 'local-only',
      };

      const list = getSanitizedLocalReports();
      const idx = list.findIndex((x) => String(x.id) === baseSaved.id);
      if (idx >= 0) list[idx] = baseSaved;
      else list.unshift(baseSaved);
      persistLocalReportsSafely(list);

      const firestore = db;
      const actorUid = resolveActorUid(getCurrentAuthUser());
      if (firestore && navigator.onLine) {
        const synced = await writeReportAndSlotsToFirestore(
          baseSaved,
          actorUid,
          baseSaved.ownerUid
        );
        const refreshedList = getSanitizedLocalReports();
        const rIdx = refreshedList.findIndex((x) => String(x.id) === synced.id);
        if (rIdx >= 0) refreshedList[rIdx] = synced;
        else refreshedList.unshift(synced);
        persistLocalReportsSafely(refreshedList);
        return synced;
      }

      return baseSaved;
    };

    const previous = inFlightReportSaves.get(safeId);
    const nextPromise = previous
      ? previous.catch(() => undefined).then(runSave)
      : runSave();
    inFlightReportSaves.set(safeId, nextPromise);
    try {
      return await nextPromise;
    } finally {
      if (inFlightReportSaves.get(safeId) === nextPromise) {
        inFlightReportSaves.delete(safeId);
      }
    }
  },

  getReports(): FieldDocReport[] {
    return mergeLocalAndCloudReports(getSanitizedLocalReports(), currentCloudReports);
  },

  async deleteReport(id: string, visibility: 'team' | 'private' = 'team'): Promise<void> {
    const targetId = String(id);
    const pendingSave = inFlightReportSaves.get(targetId);
    if (pendingSave) {
      await pendingSave.catch(() => undefined);
    }

    selfDeletedIds.add(targetId);
    currentCloudReports = currentCloudReports.filter((x) => String(x.id) !== targetId);
    const list = getSanitizedLocalReports().filter((x) => String(x.id) !== targetId);
    persistLocalReportsSafely(list);

    const firestore = db;
    if (firestore && navigator.onLine) {
      const reportPath = `${REPORTS_COLLECTION}/${targetId}`;
      const parentRef = doc(firestore, REPORTS_COLLECTION, targetId);
      try {
        const parentSnap = await getDoc(parentRef);
        if (!parentSnap.exists()) {
          return;
        }
        const slotSnap = await getDocs(
          query(
            collection(firestore, REPORTS_COLLECTION, targetId, 'slots'),
            where('visibility', '==', visibility)
          )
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
        handleFirestoreError(error, OperationType.DELETE, reportPath);
      }
    }
  },
};
