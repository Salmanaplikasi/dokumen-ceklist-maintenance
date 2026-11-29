import {
  DEFAULT_FIELDDOC_LOC,
  DEFAULT_FIELDDOC_ORG,
  DEFAULT_FIELDDOC_ROLE,
  FIELDDOC_DAYS,
  FIELDDOC_MONTHS,
  FIELDDOC_RAW_ASSETS,
  FIELDDOC_SYSTEMS,
  LEGACY_DEFAULT_FIELDDOC_LOC,
  LEGACY_DEFAULT_FIELDDOC_ORG,
  LEGACY_DEFAULT_FIELDDOC_ROLE,
} from '../data/fieldDocAssets.ts';
import type {
  FieldDocAssetItem,
  FieldDocCloudConfig,
  FieldDocReport,
  FieldDocSlot,
} from '../types/fielddoc.ts';

export const FDOC_KEYS = {
  sitePrefix: 'fdoc_site_prefix',
  engineerName: 'fdoc_engineer_name',
  engineerEmail: 'fdoc_engineer_email',
  orgHeader: 'fdoc_org_header',
  wmLoc: 'fdoc_wm_loc',
  wmGps: 'fdoc_wm_gps',
  lastOnlinePos: 'fdoc_last_online_pos',
  privateCloudCfg: 'fdoc_private_cloud_cfg',
  localReports: 'fdoc_local_reports',
} as const;

export function todayIso(): string {
  const d = new Date();
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseStrictIsoDate(isoDate: string): [number, number, number] | null {
  const trimmed = (isoDate || '').trim();
  if (!STRICT_ISO_DATE_RE.test(trimmed)) return null;
  const parts = trimmed.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return null;
  const [y, m, d] = parts;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dtObj = new Date(y, m - 1, d);
  if (
    dtObj.getFullYear() !== y ||
    dtObj.getMonth() !== m - 1 ||
    dtObj.getDate() !== d
  ) {
    return null;
  }
  return [y, m, d];
}

export function todayEnglishDate(): string {
  return formatEnglishDate(todayIso());
}

function findEnglishMonthIndex(monthToken: string): number {
  const lower = monthToken.trim().toLowerCase();
  if (!lower) return -1;
  return FIELDDOC_MONTHS.findIndex((m) => {
    const ml = m.toLowerCase();
    return ml === lower || (lower.length === 3 && ml.startsWith(lower)) || (lower === 'sept' && ml === 'september');
  });
}

export function toIsoDateIfValid(dateStr: string): string {
  const trimmed = (dateStr || '').trim();
  if (!trimmed) return '';
  if (parseStrictIsoDate(trimmed)) return trimmed;

  const mdy = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (mdy) {
    const mIdx = findEnglishMonthIndex(mdy[1]);
    const day = Number(mdy[2]);
    const year = Number(mdy[3]);
    if (mIdx >= 0) {
      const candidate = `${year}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (parseStrictIsoDate(candidate)) return candidate;
    }
  }

  const dmy = /^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/.exec(trimmed);
  if (dmy) {
    const day = Number(dmy[1]);
    const mIdx = findEnglishMonthIndex(dmy[2]);
    const year = Number(dmy[3]);
    if (mIdx >= 0) {
      const candidate = `${year}-${String(mIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (parseStrictIsoDate(candidate)) return candidate;
    }
  }

  return '';
}

export function formatEnglishDateRange(startIso: string, endIso?: string): string {
  const sParsed = parseStrictIsoDate(startIso);
  if (!sParsed) return '';
  const [sy, sm, sd] = sParsed;
  const startMonth = FIELDDOC_MONTHS[sm - 1] ?? '';

  const trimmedEnd = (endIso || '').trim();
  if (!trimmedEnd || trimmedEnd === startIso.trim()) {
    return `${startMonth} ${sd}, ${sy}`;
  }

  const eParsed = parseStrictIsoDate(trimmedEnd);
  if (!eParsed) {
    return `${startMonth} ${sd}, ${sy}`;
  }

  // Ensure chronological order
  if (trimmedEnd < startIso.trim()) {
    return formatEnglishDateRange(trimmedEnd, startIso.trim());
  }

  const [ey, em, ed] = eParsed;
  const endMonth = FIELDDOC_MONTHS[em - 1] ?? '';

  if (sy === ey && sm === em) {
    return `${startMonth} ${sd} \u2013 ${ed}, ${sy}`;
  }
  if (sy === ey) {
    return `${startMonth} ${sd} \u2013 ${endMonth} ${ed}, ${sy}`;
  }
  return `${startMonth} ${sd}, ${sy} \u2013 ${endMonth} ${ed}, ${ey}`;
}

export function parseDateRangeToIsoPair(dateStr: string): { start: string; end: string } {
  const trimmed = (dateStr || '').trim();
  if (!trimmed) return { start: '', end: '' };

  const singleIso = toIsoDateIfValid(trimmed);
  if (singleIso) return { start: singleIso, end: '' };

  // Pattern 1: Same-month compact range: "November 11 - 13, 2026" or "Nov 11 – 13, 2026"
  const sameMonthMatch = /^([A-Za-z]+)\s+(\d{1,2})\s*[-–—]\s*(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (sameMonthMatch) {
    const mIdx = findEnglishMonthIndex(sameMonthMatch[1]);
    const d1 = Number(sameMonthMatch[2]);
    const d2 = Number(sameMonthMatch[3]);
    const year = Number(sameMonthMatch[4]);
    if (mIdx >= 0) {
      const mm = String(mIdx + 1).padStart(2, '0');
      const s = `${year}-${mm}-${String(d1).padStart(2, '0')}`;
      const e = `${year}-${mm}-${String(d2).padStart(2, '0')}`;
      if (parseStrictIsoDate(s) && parseStrictIsoDate(e)) {
        return s <= e ? { start: s, end: e } : { start: e, end: s };
      }
    }
  }

  // Pattern 1b: Day-first same-month range: "11-13 November 2026" or "11 – 13 November, 2026"
  const dayFirstSameMonth = /^(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/.exec(trimmed);
  if (dayFirstSameMonth) {
    const d1 = Number(dayFirstSameMonth[1]);
    const d2 = Number(dayFirstSameMonth[2]);
    const mIdx = findEnglishMonthIndex(dayFirstSameMonth[3]);
    const year = Number(dayFirstSameMonth[4]);
    if (mIdx >= 0) {
      const mm = String(mIdx + 1).padStart(2, '0');
      const s = `${year}-${mm}-${String(d1).padStart(2, '0')}`;
      const e = `${year}-${mm}-${String(d2).padStart(2, '0')}`;
      if (parseStrictIsoDate(s) && parseStrictIsoDate(e)) {
        return s <= e ? { start: s, end: e } : { start: e, end: s };
      }
    }
  }

  // Pattern 2: Same-year cross-month range: "November 29 - December 2, 2026"
  const crossMonthMatch = /^([A-Za-z]+)\s+(\d{1,2})\s*[-–—]\s*([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (crossMonthMatch) {
    const m1Idx = findEnglishMonthIndex(crossMonthMatch[1]);
    const d1 = Number(crossMonthMatch[2]);
    const m2Idx = findEnglishMonthIndex(crossMonthMatch[3]);
    const d2 = Number(crossMonthMatch[4]);
    const year = Number(crossMonthMatch[5]);
    if (m1Idx >= 0 && m2Idx >= 0) {
      const s = `${year}-${String(m1Idx + 1).padStart(2, '0')}-${String(d1).padStart(2, '0')}`;
      const e = `${year}-${String(m2Idx + 1).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
      if (parseStrictIsoDate(s) && parseStrictIsoDate(e)) {
        return s <= e ? { start: s, end: e } : { start: e, end: s };
      }
    }
  }

  // Pattern 3: Two full dates separated by dash/en-dash/to (e.g. "2026-11-11 - 2026-11-13" or "November 11, 2026 - November 13, 2026" or "Nov 11 - Nov 13, 2026")
  const splitParts = trimmed.split(/\s*(?:–|—|\s-\s|\sto\s)\s*/i).filter(Boolean);
  if (splitParts.length === 2) {
    const leftYearSuffix = /,\s*(\d{4})$/.exec(splitParts[1]);
    const leftCandidate =
      leftYearSuffix && !/\d{4}/.test(splitParts[0])
        ? `${splitParts[0]}, ${leftYearSuffix[1]}`
        : splitParts[0];
    const s = toIsoDateIfValid(leftCandidate);
    const e = toIsoDateIfValid(splitParts[1]);
    if (s && e) {
      return s <= e ? { start: s, end: e } : { start: e, end: s };
    }
  }

  return { start: '', end: '' };
}

export function normalizeEnglishDateText(dateStr: string): string {
  const trimmed = (dateStr || '').trim();
  if (!trimmed) return todayEnglishDate();
  if (parseStrictIsoDate(trimmed)) {
    return formatEnglishDate(trimmed);
  }
  const rangePair = parseDateRangeToIsoPair(trimmed);
  if (rangePair.start && rangePair.end) {
    return formatEnglishDateRange(rangePair.start, rangePair.end);
  }
  return trimmed;
}

export function formatEnglishDate(dateStr: string): string {
  const trimmed = (dateStr || '').trim();
  if (!trimmed) return '';
  const parsed = parseStrictIsoDate(trimmed);
  if (!parsed) return trimmed;
  const [y, m, d] = parsed;
  return `${FIELDDOC_MONTHS[m - 1] ?? ''} ${d}, ${y}`;
}

export function formatEnglishFullDay(dateStr: string): string {
  const trimmed = (dateStr || '').trim();
  if (!trimmed) return '';
  const iso = toIsoDateIfValid(trimmed);
  const parsed = iso ? parseStrictIsoDate(iso) : null;
  if (!parsed) return trimmed;
  const [y, m, d] = parsed;
  const dtObj = new Date(y, m - 1, d);
  return `${FIELDDOC_DAYS[dtObj.getDay()] ?? ''}, ${FIELDDOC_MONTHS[m - 1] ?? ''} ${d}, ${y}`;
}

export const formatIndonesianDate = formatEnglishDate;
export const formatIndonesianFullDay = formatEnglishFullDay;

export function normalizeLegacyFieldDocDefaults(report: FieldDocReport): FieldDocReport {
  const rawOrg = (report.org || '').trim();
  const rawLoc = (report.wmLoc || '').trim();
  const rawRole = (report.email || '').trim();
  const rawDate = (report.date || '').trim();
  return {
    ...report,
    org:
      !rawOrg || rawOrg === LEGACY_DEFAULT_FIELDDOC_ORG
        ? DEFAULT_FIELDDOC_ORG
        : report.org,
    date: rawDate ? normalizeEnglishDateText(rawDate) : todayEnglishDate(),
    wmLoc:
      rawLoc === LEGACY_DEFAULT_FIELDDOC_LOC
        ? DEFAULT_FIELDDOC_LOC
        : report.wmLoc,
    email:
      !rawRole || rawRole === LEGACY_DEFAULT_FIELDDOC_ROLE
        ? DEFAULT_FIELDDOC_ROLE
        : report.email,
  };
}

export function nowTimeStr(now: Date = new Date()): string {
  return (
    String(now.getHours()).padStart(2, '0') +
    ':' +
    String(now.getMinutes()).padStart(2, '0') +
    ':' +
    String(now.getSeconds()).padStart(2, '0')
  );
}

export function buildItemsList(sitePrefix: string): FieldDocAssetItem[] {
  const pfx = sitePrefix.trim();
  const fullPfx = pfx ? `${pfx}-` : '';

  const systemItems: FieldDocAssetItem[] = FIELDDOC_SYSTEMS.map((s) => ({
    t: s,
    n: s,
    k: 'All systems',
    r: '',
    l: s.toLowerCase(),
  }));

  const assetItems: FieldDocAssetItem[] = FIELDDOC_RAW_ASSETS.map(([sysIdx, tag, room]) => {
    const sysName = FIELDDOC_SYSTEMS[sysIdx] ?? '';
    const tagged = `${fullPfx}${tag}`;
    const fullText = `${sysName} - ${tagged}${room ? ` - ${room}` : ''}`;
    return {
      t: fullText,
      n: tagged,
      k: `${sysName}${room ? ` · ${room}` : ''}`,
      r: room || '',
      l: fullText.toLowerCase(),
    };
  });

  return [...systemItems, ...assetItems];
}

export function filterAssetItems(
  items: FieldDocAssetItem[],
  query: string,
  limit = 30
): { matches: FieldDocAssetItem[]; overflowCount: number } {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered =
    tokens.length === 0
      ? items
      : items.filter((item) => tokens.every((tok) => item.l.includes(tok)));
  return {
    matches: filtered.slice(0, limit),
    overflowCount: Math.max(0, filtered.length - limit),
  };
}

export function generateFieldDocId(): string {
  return `rep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

export function createBlankSlot(): FieldDocSlot {
  return { img: '', desc: '' };
}

export interface ClipboardItemLike {
  kind: string;
  type: string;
  getAsFile: () => Blob | null;
}

export type PhotoInputSource = 'camera' | 'gallery' | 'paste' | 'drop';

/**
 * Watermark is auto-stamped by default ONLY when capturing directly with the web camera
 * while watermark is enabled. Drag-and-drop, gallery upload, and clipboard paste keep photos clean.
 */
export function shouldDefaultWatermarkForSource(
  source: PhotoInputSource,
  globalWatermarkEnabled: boolean
): boolean {
  return source === 'camera' && Boolean(globalWatermarkEnabled);
}

export function extractImageFromClipboardLike(
  items?: ArrayLike<ClipboardItemLike> | null,
  files?: ArrayLike<{ type?: string; name?: string } & Blob> | null
): Blob | null {
  const isLikelyImageFile = (file: { type?: string; name?: string }): boolean => {
    if (file.type) return file.type.startsWith('image/');
    if (typeof file.name === 'string' && file.name.trim()) {
      return /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif|svg)$/i.test(file.name.trim());
    }
    return true;
  };

  if (items) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === 'file' && item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) return blob;
      }
    }
  }
  if (files) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (file && isLikelyImageFile(file)) {
        return file;
      }
    }
  }
  return null;
}

export function resolvePasteTargetSlot(
  slots: ReadonlyArray<Pick<FieldDocSlot, 'img'>>,
  preferredIndex: number | null,
  maxSlots = 50
): { slotIndex: number; appendNewSlot: boolean } {
  if (
    preferredIndex !== null &&
    preferredIndex >= 0 &&
    preferredIndex < slots.length &&
    !slots[preferredIndex]?.img
  ) {
    return { slotIndex: preferredIndex, appendNewSlot: false };
  }

  const firstEmpty = slots.findIndex((s) => !s.img);
  if (firstEmpty !== -1) {
    return { slotIndex: firstEmpty, appendNewSlot: false };
  }

  if (slots.length < maxSlots) {
    return { slotIndex: slots.length, appendNewSlot: true };
  }

  const fallbackIndex =
    preferredIndex !== null && preferredIndex >= 0 && preferredIndex < slots.length
      ? preferredIndex
      : Math.max(0, slots.length - 1);
  return { slotIndex: fallbackIndex, appendNewSlot: false };
}

export function createFreshFieldDocReport(opts?: {
  org?: string;
  site?: string;
  wmLoc?: string;
  wmGps?: string;
  author?: string;
  email?: string;
  title?: string;
  date?: string;
}): FieldDocReport {
  const rawOrg = (opts?.org ?? DEFAULT_FIELDDOC_ORG).trim();
  const org =
    !rawOrg || rawOrg === LEGACY_DEFAULT_FIELDDOC_ORG
      ? DEFAULT_FIELDDOC_ORG
      : rawOrg;
  const rawLoc = (opts?.wmLoc ?? DEFAULT_FIELDDOC_LOC).trim();
  const wmLoc =
    !rawLoc || rawLoc === LEGACY_DEFAULT_FIELDDOC_LOC
      ? DEFAULT_FIELDDOC_LOC
      : rawLoc;
  const rawRole = (opts?.email ?? DEFAULT_FIELDDOC_ROLE).trim();
  const email =
    !rawRole || rawRole === LEGACY_DEFAULT_FIELDDOC_ROLE
      ? DEFAULT_FIELDDOC_ROLE
      : rawRole;

  return {
    id: null,
    org,
    site: opts?.site ?? '',
    title: opts?.title ?? '',
    date: opts?.date ? normalizeEnglishDateText(opts.date) : todayEnglishDate(),
    wmOn: true,
    wmLoc,
    wmGps: opts?.wmGps || '',
    slots: Array.from({ length: 3 }, createBlankSlot),
    author: opts?.author || 'M. Salman. A',
    email,
  };
}

export function sanitizeFieldDocFilename(
  title: string,
  date: string,
  ext: 'docx' | 'pdf' | 'xlsx'
): string {
  const safeTitle =
    title
      .replace(/[^\w\- ]+/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 40) || 'Technical';
  const rawDate = (date || todayIso()).trim();
  const safeDate =
    rawDate
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || todayIso();
  return `Documentation_Report_${safeTitle}_${safeDate}.${ext}`;
}

export function sanitizeLocalReports(rawJson: string | null): {
  reports: FieldDocReport[];
  mutated: boolean;
} {
  let list: unknown[] = [];
  let mutated = false;
  try {
    const parsed = JSON.parse(rawJson || '[]');
    if (Array.isArray(parsed)) {
      list = parsed;
    } else {
      mutated = true;
    }
  } catch {
    return { reports: [], mutated: false };
  }

  const seen = new Set<string>();
  const reports: FieldDocReport[] = [];

  list.forEach((rawItem, idx) => {
    if (!rawItem || typeof rawItem !== 'object') {
      mutated = true;
      return;
    }
    const item = { ...(rawItem as Record<string, unknown>) };
    if (!item.id || seen.has(String(item.id))) {
      item.id = `rep_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      mutated = true;
    } else if (typeof item.id !== 'string') {
      item.id = String(item.id);
      mutated = true;
    }
    seen.add(item.id as string);

    const rawSlots = Array.isArray(item.slots) ? item.slots : [];
    const slots: FieldDocSlot[] = rawSlots.map((s) => {
      if (s && typeof s === 'object') {
        const sr = s as Record<string, unknown>;
        return {
          img: typeof sr.img === 'string' ? sr.img : '',
          desc: typeof sr.desc === 'string' ? sr.desc : '',
        };
      }
      return createBlankSlot();
    });

    reports.push({
      id: item.id as string,
      org:
        typeof item.org === 'string' &&
        item.org.trim() &&
        item.org.trim() !== LEGACY_DEFAULT_FIELDDOC_ORG
          ? item.org
          : DEFAULT_FIELDDOC_ORG,
      site: typeof item.site === 'string' ? item.site : '',
      title: typeof item.title === 'string' ? item.title : '',
      date:
        typeof item.date === 'string' && item.date.trim()
          ? normalizeEnglishDateText(item.date)
          : todayEnglishDate(),
      wmOn: item.wmOn === undefined ? true : Boolean(item.wmOn),
      wmLoc:
        typeof item.wmLoc === 'string' &&
        item.wmLoc.trim() !== LEGACY_DEFAULT_FIELDDOC_LOC
          ? item.wmLoc
          : DEFAULT_FIELDDOC_LOC,
      wmGps: typeof item.wmGps === 'string' ? item.wmGps : '',
      slots: slots.length > 0 ? slots : Array.from({ length: 3 }, createBlankSlot),
      author: typeof item.author === 'string' ? item.author : 'M. Salman. A',
      email:
        typeof item.email === 'string' &&
        item.email.trim() !== LEGACY_DEFAULT_FIELDDOC_ROLE
          ? item.email
          : DEFAULT_FIELDDOC_ROLE,
      updated: typeof item.updated === 'number' ? item.updated : 0,
      ownerUid: typeof item.ownerUid === 'string' ? item.ownerUid : undefined,
      visibility: item.visibility === 'private' ? 'private' : 'team',
      slotCount: typeof item.slotCount === 'number' ? item.slotCount : undefined,
      filledCount: typeof item.filledCount === 'number' ? item.filledCount : undefined,
      syncStatus: item.syncStatus === 'synced' ? 'synced' : 'local-only',
    });
  });

  reports.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return { reports, mutated };
}

export function filterArchiveReports(
  reports: FieldDocReport[],
  query: string
): FieldDocReport[] {
  const q = query.toLowerCase().trim();
  if (!q) return reports;
  return reports.filter((x) => {
    const haystack = [
      x.org || '',
      x.title || '',
      x.date || '',
      formatEnglishDate(x.date),
      x.author || '',
      x.email || '',
      x.wmLoc || '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function parseCloudAutoConnectParam(search: string): FieldDocCloudConfig | null {
  try {
    const params = new URLSearchParams(search);
    const encoded = params.get('cloud_cfg');
    if (!encoded) return null;
    const jsonStr =
      typeof atob === 'function'
        ? atob(encoded)
        : Buffer.from(encoded, 'base64').toString('utf8');
    const decoded = JSON.parse(jsonStr) as Partial<FieldDocCloudConfig>;
    if (decoded && decoded.apiKey && decoded.projectId && decoded.room) {
      return {
        apiKey: String(decoded.apiKey).trim(),
        projectId: String(decoded.projectId).trim(),
        room: String(decoded.room).trim(),
        consent: true,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function buildCloudShareUrl(
  origin: string,
  pathname: string,
  cfg: Pick<FieldDocCloudConfig, 'apiKey' | 'projectId' | 'room'>
): string {
  const payload = JSON.stringify({
    apiKey: cfg.apiKey.trim(),
    projectId: cfg.projectId.trim(),
    room: cfg.room.trim() || 'tim_fasilitas_1',
  });
  const encoded =
    typeof btoa === 'function'
      ? btoa(payload)
      : Buffer.from(payload, 'utf8').toString('base64');
  return `${origin}${pathname}?cloud_cfg=${encodeURIComponent(encoded)}`;
}

export function wrapCanvasLines(
  measureWidth: (text: string) => number,
  text: string,
  maxWidth: number
): string[] {
  const out: string[] = [];
  const safeMaxWidth = Math.max(12, maxWidth);

  const splitLongToken = (token: string): string[] => {
    if (measureWidth(token) <= safeMaxWidth) return [token];
    const parts: string[] = [];
    let chunk = '';
    for (const ch of token) {
      const nextChunk = chunk + ch;
      if (chunk && measureWidth(nextChunk) > safeMaxWidth) {
        parts.push(chunk);
        chunk = ch;
      } else {
        chunk = nextChunk;
      }
    }
    if (chunk) parts.push(chunk);
    return parts;
  };

  String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .forEach((par) => {
      if (!par) {
        out.push('');
        return;
      }
      let line = '';
      const rawWords = par.split(' ');
      rawWords.forEach((rawWord) => {
        const chunks = splitLongToken(rawWord);
        chunks.forEach((word) => {
          const candidate = line ? `${line} ${word}` : word;
          if (measureWidth(candidate) > safeMaxWidth && line) {
            out.push(line);
            line = word;
          } else {
            line = candidate;
          }
        });
      });
      out.push(line);
    });
  return out;
}

export function estimateWrappedLineCount(
  text: string,
  maxCharsPerLine: number
): number {
  const lines = wrapCanvasLines(
    (s) => s.length,
    text || '',
    Math.max(8, maxCharsPerLine)
  );
  return Math.max(1, lines.length);
}

export interface MergeReportsOptions {
  pruneDeletedSynced?: boolean;
  deletedIds?: ReadonlySet<string>;
}

/**
 * Merges locally archived reports with cloud reports:
 * - Never drops unsynced local-only reports so existing local Arsip Tim stays intact.
 * - Prunes previously synced reports that were deleted from cloud by another user when pruneDeletedSynced is true.
 * - Preserves locally cached photo slots if cloud summary metadata has not yet hydrated subcollection slots.
 * - Keeps the newest version when both local and cloud have the same report ID.
 */
export function mergeLocalAndCloudReports(
  localReports: FieldDocReport[],
  cloudReports: FieldDocReport[],
  options?: MergeReportsOptions
): FieldDocReport[] {
  const byId = new Map<string, FieldDocReport>();
  const pruneDeletedSynced = Boolean(options?.pruneDeletedSynced);
  const deletedIds = options?.deletedIds;
  const cloudIdSet = new Set(
    cloudReports.filter((c) => Boolean(c.id)).map((c) => String(c.id))
  );

  for (const local of localReports) {
    if (!local.id) continue;
    const id = String(local.id);
    const status = local.syncStatus ?? 'local-only';
    if (deletedIds?.has(id)) continue;
    if (pruneDeletedSynced && status === 'synced' && !cloudIdSet.has(id)) {
      continue;
    }
    byId.set(id, {
      ...local,
      id,
      syncStatus: status,
    });
  }

  for (const cloud of cloudReports) {
    if (!cloud.id) continue;
    const id = String(cloud.id);
    if (deletedIds?.has(id)) continue;
    const existing = byId.get(id);
    const cloudSlots = Array.isArray(cloud.slots) ? cloud.slots : [];
    const existingSlots = existing && Array.isArray(existing.slots) ? existing.slots : [];

    const cloudHasAnyContent = cloudSlots.some((s) => Boolean(s.img || s.desc.trim()));
    const existingHasAnyContent = existingSlots.some((s) => Boolean(s.img || s.desc.trim()));

    const resolvedSlots =
      cloudHasAnyContent || !existingHasAnyContent
        ? cloudSlots
        : existingSlots;

    if (!existing || (cloud.updated || 0) >= (existing.updated || 0)) {
      byId.set(id, {
        ...cloud,
        id,
        slots: resolvedSlots.length > 0 ? resolvedSlots : cloudSlots,
        syncStatus: 'synced',
      });
    } else {
      byId.set(id, {
        ...existing,
        ownerUid: existing.ownerUid || cloud.ownerUid,
        visibility: existing.visibility || cloud.visibility || 'team',
        syncStatus: 'local-only',
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

/**
 * Clamps all fields of a FieldDocReport strictly within the limits declared in firebase-blueprint.json
 * and firestore.rules so Firestore mutations never fail schema bounds.
 */
export function clampFieldDocReportForCloud(
  report: FieldDocReport,
  fallbackOwnerUid: string
): {
  id: string;
  ownerUid: string;
  visibility: 'team' | 'private';
  org: string;
  site: string;
  title: string;
  date: string;
  wmOn: boolean;
  wmLoc: string;
  wmGps: string;
  author: string;
  roleLabel: string;
  slotCount: number;
  filledCount: number;
  clientUpdatedMs: number;
  slots: Array<{ slotIndex: number; img: string; desc: string }>;
} {
  const safeId =
    (report.id || `rep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
      .replace(/[^a-zA-Z0-9_\-]/g, '_')
      .slice(0, 128) || `rep_${Date.now()}`;
  const rawOwner = (report.ownerUid || fallbackOwnerUid).replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
  const clampedSlots = (Array.isArray(report.slots) && report.slots.length > 0
    ? report.slots
    : [createBlankSlot()]
  )
    .slice(0, 50)
    .map((s, idx) => ({
      slotIndex: idx,
      img: typeof s.img === 'string' && s.img.length <= 450000 ? s.img : '',
      desc: String(s.desc || '').slice(0, 4000),
    }));

  const filledCount = clampedSlots.filter((s) => Boolean(s.img)).length;

  const normalized = normalizeLegacyFieldDocDefaults(report);

  return {
    id: safeId,
    ownerUid: rawOwner,
    visibility: normalized.visibility === 'private' ? 'private' : 'team',
    org: (normalized.org || DEFAULT_FIELDDOC_ORG).trim().slice(0, 200) || DEFAULT_FIELDDOC_ORG,
    site: String(normalized.site || '').slice(0, 64),
    title:
      (normalized.title || 'Work Documentation Report').trim().slice(0, 250) ||
      'Work Documentation Report',
    date: (normalized.date || todayEnglishDate()).trim().slice(0, 80) || todayEnglishDate(),
    wmOn: Boolean(normalized.wmOn),
    wmLoc: String(normalized.wmLoc || '').slice(0, 200),
    wmGps: String(normalized.wmGps || '').slice(0, 160),
    author:
      (normalized.author || DEFAULT_FIELDDOC_ROLE).trim().slice(0, 120) ||
      DEFAULT_FIELDDOC_ROLE,
    roleLabel: String(normalized.email || DEFAULT_FIELDDOC_ROLE).slice(0, 120),
    slotCount: clampedSlots.length,
    filledCount,
    clientUpdatedMs:
      typeof normalized.updated === 'number' && normalized.updated >= 0
        ? normalized.updated
        : Date.now(),
    slots: clampedSlots,
  };
}

export interface PhotoFrameTransform {
  zoom: number;
  panX: number; // Normalized fraction of frame width (-1.5 .. 1.5)
  panY: number; // Normalized fraction of frame height (-1.5 .. 1.5)
  rotationDeg: 0 | 90 | 180 | 270;
}

export const DEFAULT_PHOTO_TRANSFORM: PhotoFrameTransform = {
  zoom: 1,
  panX: 0,
  panY: 0,
  rotationDeg: 0,
};

export function getEffectiveRotatedSize(
  imgW: number,
  imgH: number,
  rotationDeg: 0 | 90 | 180 | 270
): { width: number; height: number } {
  const safeW = Math.max(1, imgW);
  const safeH = Math.max(1, imgH);
  return rotationDeg === 90 || rotationDeg === 270
    ? { width: safeH, height: safeW }
    : { width: safeW, height: safeH };
}

/**
 * Returns the zoom multiplier (relative to 4:3 cover scale = 1.0) that fits the entire image
 * inside the frame without cropping any edge. Always <= 1.
 */
export function getContainZoomRatio(
  imgW: number,
  imgH: number,
  frameW: number,
  frameH: number,
  rotationDeg: 0 | 90 | 180 | 270 = 0
): number {
  const rot = getEffectiveRotatedSize(imgW, imgH, rotationDeg);
  const coverScale = Math.max(frameW / rot.width, frameH / rot.height);
  const containScale = Math.min(frameW / rot.width, frameH / rot.height);
  if (!coverScale) return 1;
  return Number(Math.max(0.25, Math.min(1, containScale / coverScale)).toFixed(3));
}

export function computePhotoFrameRect(
  imgW: number,
  imgH: number,
  frameW: number,
  frameH: number,
  transform: PhotoFrameTransform
): {
  drawW: number;
  drawH: number;
  centerX: number;
  centerY: number;
  unrotatedDrawW: number;
  unrotatedDrawH: number;
} {
  const safeZoom = Math.max(0.25, Math.min(4.0, Number.isFinite(transform.zoom) ? transform.zoom : 1));
  const safePanX = Math.max(-1.5, Math.min(1.5, Number.isFinite(transform.panX) ? transform.panX : 0));
  const safePanY = Math.max(-1.5, Math.min(1.5, Number.isFinite(transform.panY) ? transform.panY : 0));

  const rot = getEffectiveRotatedSize(imgW, imgH, transform.rotationDeg);
  const coverScale = Math.max(frameW / rot.width, frameH / rot.height);
  const scale = coverScale * safeZoom;

  return {
    drawW: rot.width * scale,
    drawH: rot.height * scale,
    unrotatedDrawW: Math.max(1, imgW) * scale,
    unrotatedDrawH: Math.max(1, imgH) * scale,
    centerX: frameW / 2 + safePanX * frameW,
    centerY: frameH / 2 + safePanY * frameH,
  };
}

export interface RgbaPixelReader {
  width: number;
  height: number;
  getPixel: (x: number, y: number) => readonly [number, number, number, number];
}

/**
 * Detects the clean horizontal cut Y coordinate above a baked-in Conota watermark strip.
 * Matches the deterministic #f59e0b amber vertical accent bar at x ≈ 2.5% width adjacent to the
 * dark #0f172a gradient band in the bottom 48% of the photo. Returns null if not found.
 */
export function detectConotaWatermarkCutY(reader: RgbaPixelReader): number | null {
  const { width: w, height: h } = reader;
  if (w < 120 || h < 90) return null;

  const barSearchXStart = Math.max(2, Math.floor(w * 0.02));
  const barSearchXEnd = Math.min(w - 10, Math.ceil(w * 0.038));
  const yMin = Math.floor(h * 0.52);
  const yMax = h - 4;
  const minRunHeight = Math.max(28, Math.round(h * 0.07));

  const isAmberPixel = (r: number, g: number, b: number) =>
    r >= 180 && g >= 100 && g <= 210 && b <= 85 && r - b >= 110;

  const isDarkSlatePixel = (r: number, g: number, b: number) =>
    r <= 105 && g <= 112 && b <= 130;

  let bestBarTop: number | null = null;
  let bestRunLen = 0;

  for (let x = barSearchXStart; x <= barSearchXEnd; x += 1) {
    let curStart = -1;
    let curLen = 0;
    let darkNeighborHits = 0;
    const leftCheckX = Math.max(0, x - Math.max(4, Math.round(w * 0.01)));

    for (let y = yMin; y <= yMax; y += 1) {
      const [r, g, b] = reader.getPixel(x, y);
      if (isAmberPixel(r, g, b)) {
        if (curStart === -1) {
          curStart = y;
          curLen = 0;
          darkNeighborHits = 0;
        }
        curLen += 1;
        const [lr, lg, lb] = reader.getPixel(leftCheckX, y);
        if (isDarkSlatePixel(lr, lg, lb)) {
          darkNeighborHits += 1;
        }
      } else {
        if (curLen >= minRunHeight && darkNeighborHits >= Math.floor(curLen * 0.45)) {
          if (curLen > bestRunLen) {
            bestRunLen = curLen;
            bestBarTop = curStart;
          }
        }
        curStart = -1;
        curLen = 0;
        darkNeighborHits = 0;
      }
    }
    if (curLen >= minRunHeight && darkNeighborHits >= Math.floor(curLen * 0.45)) {
      if (curLen > bestRunLen) {
        bestRunLen = curLen;
        bestBarTop = curStart;
      }
    }
  }

  if (bestBarTop === null) return null;

  const gradientLead = Math.max(24, Math.round(h * 0.06));
  return Math.max(Math.round(h * 0.45), bestBarTop - gradientLead);
}


