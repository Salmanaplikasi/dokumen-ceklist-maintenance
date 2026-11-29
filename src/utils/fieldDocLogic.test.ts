import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PHOTO_TRANSFORM,
  buildCloudShareUrl,
  buildItemsList,
  clampFieldDocReportForCloud,
  computePhotoFrameRect,
  createFreshFieldDocReport,
  detectConotaWatermarkCutY,
  extractImageFromClipboardLike,
  filterArchiveReports,
  filterAssetItems,
  formatEnglishDate,
  formatEnglishDateRange,
  formatEnglishFullDay,
  getContainZoomRatio,
  mergeLocalAndCloudReports,
  normalizeEnglishDateText,
  normalizeLegacyFieldDocDefaults,
  parseCloudAutoConnectParam,
  parseDateRangeToIsoPair,
  resolvePasteTargetSlot,
  sanitizeFieldDocFilename,
  sanitizeLocalReports,
  shouldDefaultWatermarkForSource,
  toIsoDateIfValid,
  todayEnglishDate,
  wrapCanvasLines,
} from './fieldDocLogic.ts';
import {
  buildFieldDocDocxBlob,
  buildFieldDocExcelBlob,
} from './fieldDocExport.ts';

test('buildItemsList includes 20 systems and prepends optional site prefix to asset tags', () => {
  const withoutPrefix = buildItemsList('');
  assert.ok(withoutPrefix.length > 300);
  const fcuWithout = withoutPrefix.find((i) => i.n === 'CL-1.01-FCU-11.1 A');
  assert.ok(fcuWithout);
  assert.equal(fcuWithout.r, 'TRAFO ROOM A');

  const withPrefix = buildItemsList('CGK3A');
  const fcuWith = withPrefix.find((i) => i.n === 'CGK3A-CL-1.01-FCU-11.1 A');
  assert.ok(fcuWith);
  assert.match(fcuWith.t, /CGK3A-CL-1\.01-FCU-11\.1 A/);
});

test('filterAssetItems supports multi-token search and manual fallback tracking', () => {
  const items = buildItemsList('');
  const { matches } = filterAssetItems(items, 'chwp chiller');
  assert.ok(matches.length >= 2);
  assert.ok(matches.every((m) => m.l.includes('chwp') && m.l.includes('chiller')));
});

test('English date formatters render ISO dates in word months, round-trip calendar values, and preserve multi-day ranges', () => {
  assert.equal(formatEnglishDate('2026-11-26'), 'November 26, 2026');
  assert.equal(formatEnglishFullDay('2026-11-26'), 'Thursday, November 26, 2026');
  assert.equal(formatEnglishFullDay('November 26, 2026'), 'Thursday, November 26, 2026');
  assert.equal(toIsoDateIfValid('November 26, 2026'), '2026-11-26');
  assert.equal(toIsoDateIfValid('26 November 2026'), '2026-11-26');
  assert.equal(toIsoDateIfValid('November 11 - November 13, 2026'), '');
  assert.equal(normalizeEnglishDateText('2026-11-11'), 'November 11, 2026');
  assert.equal(normalizeEnglishDateText('11-13 November 2026'), 'November 11 \u2013 13, 2026');
  assert.equal(normalizeEnglishDateText('11 \u2013 13 November 2026'), 'November 11 \u2013 13, 2026');
  assert.equal(normalizeEnglishDateText('November 11 - November 13, 2026'), 'November 11 \u2013 13, 2026');
  assert.equal(normalizeEnglishDateText('November 11 - 13, 2026'), 'November 11 \u2013 13, 2026');
  assert.equal(normalizeEnglishDateText('2026-11-11 - 2026-11-13'), 'November 11 \u2013 13, 2026');
  assert.deepEqual(parseDateRangeToIsoPair('11-13 November 2026'), {
    start: '2026-11-11',
    end: '2026-11-13',
  });
  assert.equal(formatEnglishDateRange('2026-11-11'), 'November 11, 2026');
  assert.equal(formatEnglishDateRange('2026-11-11', '2026-11-13'), 'November 11 \u2013 13, 2026');
  assert.equal(formatEnglishDateRange('2026-11-29', '2026-12-02'), 'November 29 \u2013 December 2, 2026');
  assert.equal(formatEnglishDateRange('2026-12-30', '2027-01-02'), 'December 30, 2026 \u2013 January 2, 2027');
  assert.deepEqual(parseDateRangeToIsoPair('November 11 \u2013 13, 2026'), {
    start: '2026-11-11',
    end: '2026-11-13',
  });
  assert.deepEqual(parseDateRangeToIsoPair('November 29 \u2013 December 2, 2026'), {
    start: '2026-11-29',
    end: '2026-12-02',
  });
  assert.match(todayEnglishDate(), /^[A-Za-z]+ \d{1,2}, \d{4}$/);
  assert.equal(formatEnglishDate('November 11 \u2013 13, 2026'), 'November 11 \u2013 13, 2026');

  const fresh = createFreshFieldDocReport();
  assert.match(fresh.date, /^[A-Za-z]+ \d{1,2}, \d{4}$/);
  const legacyIso = normalizeLegacyFieldDocDefaults(createFreshFieldDocReport({ date: '2026-11-11' }));
  assert.equal(legacyIso.date, 'November 11, 2026');
});

test('sanitizeFieldDocFilename normalizes title, multi-day date ranges, and extension safely', () => {
  assert.equal(
    sanitizeFieldDocFilename('Chilled Water Pump / CHWP-01', '2026-11-26', 'docx'),
    'Documentation_Report_Chilled_Water_Pump_CHWP-01_2026-11-26.docx'
  );
  assert.equal(
    sanitizeFieldDocFilename('', '2026-11-26', 'pdf'),
    'Documentation_Report_Technical_2026-11-26.pdf'
  );
  assert.equal(
    sanitizeFieldDocFilename('PM CLCT', '11/11/2026 - 13/11/2026', 'xlsx'),
    'Documentation_Report_PM_CLCT_11-11-2026_-_13-11-2026.xlsx'
  );
});

test('sanitizeLocalReports handles corrupt JSON and deduplicates missing/duplicate IDs', () => {
  const corrupt = sanitizeLocalReports('{bad json');
  assert.equal(corrupt.reports.length, 0);

  const duped = sanitizeLocalReports(
    JSON.stringify([
      { id: 'r1', title: 'Job A', date: '2026-11-25', updated: 100 },
      { id: 'r1', title: 'Job B', date: '2026-11-26', updated: 200 },
      { title: 'Job C', date: '2026-11-24', updated: 50 },
    ])
  );
  assert.equal(duped.mutated, true);
  assert.equal(duped.reports.length, 3);
  const ids = new Set(duped.reports.map((r) => r.id));
  assert.equal(ids.size, 3);
  assert.equal(duped.reports[0].title, 'Job B');
  assert.equal(duped.reports[0].syncStatus, 'local-only');
});

test('filterArchiveReports searches title, room, date, and author case-insensitively', () => {
  const r1 = {
    ...createFreshFieldDocReport({ title: 'FCU Trafo A', wmLoc: 'Trafo Room A', author: 'Budi' }),
    id: '1',
  };
  const r2 = {
    ...createFreshFieldDocReport({ title: 'CHWP-01', wmLoc: 'Chiller Room', author: 'Salman' }),
    id: '2',
  };
  assert.equal(filterArchiveReports([r1, r2], 'trafo').length, 1);
  assert.equal(filterArchiveReports([r1, r2], 'salman')[0]?.id, '2');
});

test('buildCloudShareUrl and parseCloudAutoConnectParam round-trip cloud config cleanly', () => {
  const url = buildCloudShareUrl('https://example.app', '/portal', {
    apiKey: 'AIzaTestKey123',
    projectId: 'my-facility-proj',
    room: 'tim_cgk',
  });
  const parsedUrl = new URL(url);
  const decoded = parseCloudAutoConnectParam(parsedUrl.search);
  assert.deepEqual(decoded, {
    apiKey: 'AIzaTestKey123',
    projectId: 'my-facility-proj',
    room: 'tim_cgk',
    consent: true,
  });
});

test('wrapCanvasLines wraps long strings and splits unbroken tokens strictly within max width', () => {
  const lines = wrapCanvasLines(
    (t) => t.length * 8,
    'Pengecekan unit pompa chiller lantai basement gedung utama',
    160
  );
  assert.ok(lines.length >= 2);

  const unbroken = 'CHWP-SERIALNUMBER-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-END';
  const splitLines = wrapCanvasLines((t) => t.length * 8, unbroken, 120);
  assert.ok(splitLines.length >= 3);
  assert.ok(splitLines.every((l) => l.length * 8 <= 120));
});

test('buildFieldDocDocxBlob produces valid OOXML docx zip archive even with long multi-line descriptions', async () => {
  const report = createFreshFieldDocReport({
    title: 'Inspeksi Visual CHWP-01',
    wmLoc: 'Chiller Room Basement',
    author: 'M. Salman. A',
    email: 'teknisi@facility.local',
    date: '2026-11-26',
  });
  report.slots[0].desc =
    'Kondisi unit pompa bersih dan tidak ada kebocoran.\nSerialCode: SN-99887766554433221100AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQRRSSTT\nCatatan tambahan inspeksi suhu bearing pompa 48C.';
  const blob = await buildFieldDocDocxBlob(report);
  assert.ok(blob.size > 3000, `Expected docx > 3KB, got ${blob.size}`);
  const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  assert.equal(header[0], 0x50); // 'P'
  assert.equal(header[1], 0x4b); // 'K' (ZIP magic header)
});

test('buildFieldDocExcelBlob generates valid print-ready .xlsx archive with long photo descriptions', async () => {
  const report = createFreshFieldDocReport({
    title: 'Dokumentasi FCU-11.1 Trafo A',
    wmLoc: 'Trafo Room A',
    author: 'M. Salman. A',
    email: 'teknisi@facility.local',
    date: '2026-11-26',
  });
  report.slots[0].desc =
    'Baris 1: Filter udara dibersihkan.\nBaris 2: Pengecekan drain pan lancar.\nBaris 3: Amperemeter normal 2.4A dengan nomor seri UNIT-FCU-TRAFO-A-2026-000111222333444555.';
  const blob = await buildFieldDocExcelBlob(report);
  assert.ok(blob.size > 3000, `Expected xlsx > 3KB, got ${blob.size}`);
  const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  assert.equal(header[0], 0x50); // 'P'
  assert.equal(header[1], 0x4b); // 'K'
});

test('mergeLocalAndCloudReports preserves local-only items, newest local edits, and cached photos', () => {
  const localOnly = {
    ...createFreshFieldDocReport({ title: 'Arsip Lokal Lama', author: 'Salman' }),
    id: 'local_1',
    updated: 1000,
    slots: [{ img: 'data:image/jpeg;base64,ABC', desc: 'Foto lokal' }],
    syncStatus: 'local-only' as const,
  };
  const sharedLocalNewer = {
    ...createFreshFieldDocReport({ title: 'Edit Lokal Terbaru', author: 'Salman' }),
    id: 'shared_1',
    updated: 5000,
    slots: [{ img: 'data:image/jpeg;base64,NEWLOCAL', desc: 'Baru' }],
    syncStatus: 'local-only' as const,
  };
  const sharedCloudOlder = {
    ...createFreshFieldDocReport({ title: 'Versi Cloud Lama', author: 'Salman' }),
    id: 'shared_1',
    updated: 3000,
    ownerUid: 'uid_123',
    slots: [{ img: '', desc: '' }],
    syncStatus: 'synced' as const,
  };
  const cachedWithLocalImgs = {
    ...createFreshFieldDocReport({ title: 'Cached Photos', author: 'Budi' }),
    id: 'shared_2',
    updated: 2000,
    slots: [{ img: 'data:image/jpeg;base64,CACHED', desc: 'Foto tersimpan lokal' }],
    syncStatus: 'synced' as const,
  };
  const cloudSummaryNewer = {
    ...createFreshFieldDocReport({ title: 'Cached Photos', author: 'Budi' }),
    id: 'shared_2',
    updated: 4000,
    slotCount: 1,
    filledCount: 1,
    slots: [{ img: '', desc: '' }],
    syncStatus: 'synced' as const,
  };

  const merged = mergeLocalAndCloudReports(
    [localOnly, sharedLocalNewer, cachedWithLocalImgs],
    [sharedCloudOlder, cloudSummaryNewer]
  );

  assert.equal(merged.length, 3);
  const keptLocal = merged.find((r) => r.id === 'local_1');
  assert.ok(keptLocal);
  assert.equal(keptLocal.syncStatus, 'local-only');
  assert.equal(keptLocal.slots[0].img, 'data:image/jpeg;base64,ABC');

  const keptNewer = merged.find((r) => r.id === 'shared_1');
  assert.ok(keptNewer);
  assert.equal(keptNewer.title, 'Edit Lokal Terbaru');
  assert.equal(keptNewer.ownerUid, 'uid_123');
  assert.equal(keptNewer.syncStatus, 'local-only');

  const keptImgs = merged.find((r) => r.id === 'shared_2');
  assert.ok(keptImgs);
  assert.equal(keptImgs.syncStatus, 'synced');
  assert.equal(keptImgs.slots[0].img, 'data:image/jpeg;base64,CACHED');
});

test('clampFieldDocReportForCloud clamps oversized fields and IDs strictly inside blueprint bounds', () => {
  const longDesc = 'x'.repeat(5000);
  const hugeImg = `data:image/jpeg;base64,${'A'.repeat(460000)}`;
  const report = {
    ...createFreshFieldDocReport({
      org: 'O'.repeat(300),
      site: 'S'.repeat(100),
      title: 'T'.repeat(400),
      wmLoc: 'L'.repeat(300),
      wmGps: 'G'.repeat(250),
      author: 'A'.repeat(200),
      email: 'E'.repeat(200),
    }),
    id: 'rep/invalid id!@#',
    slots: [
      { img: hugeImg, desc: longDesc },
      { img: 'data:image/jpeg;base64,VALID', desc: 'Normal' },
    ],
  };

  const clamped = clampFieldDocReportForCloud(report, 'uid/test user');
  assert.match(clamped.id, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.match(clamped.ownerUid, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.equal(clamped.org.length, 200);
  assert.equal(clamped.site.length, 64);
  assert.equal(clamped.title.length, 250);
  assert.equal(clamped.wmLoc.length, 200);
  assert.equal(clamped.wmGps.length, 160);
  assert.equal(clamped.author.length, 120);
  assert.equal(clamped.roleLabel.length, 120);
  assert.equal(clamped.slots[0].img, ''); // Oversized image dropped safely rather than failing batch
  assert.equal(clamped.slots[0].desc.length, 4000);
  assert.equal(clamped.slots[1].img, 'data:image/jpeg;base64,VALID');
  assert.equal(clamped.filledCount, 1);
  assert.equal(clamped.slotCount, 2);
});

test('clampFieldDocReportForCloud preserves 12-slot team report with team_ device actor UID', () => {
  const report = {
    ...createFreshFieldDocReport({
      title: 'PM Annually CLCT',
      wmLoc: 'Area Fasilitas Utama',
      author: 'M. Salman. A & Putu',
      email: 'Bagian Supervisi',
      date: '2026-11-11',
    }),
    id: 'rep_clct_12slots',
    slots: Array.from({ length: 12 }, (_, idx) => ({
      img: `data:image/jpeg;base64,${'B'.repeat(1000)}`,
      desc: `Temuan slot #${idx + 1}`,
    })),
  };

  const clamped = clampFieldDocReportForCloud(report, 'team_abc123_xyz');
  assert.equal(clamped.id, 'rep_clct_12slots');
  assert.match(clamped.ownerUid, /^team_[a-zA-Z0-9_-]{4,}$/);
  assert.equal(clamped.visibility, 'team');
  assert.equal(clamped.slotCount, 12);
  assert.equal(clamped.filledCount, 12);
  assert.equal(clamped.slots.length, 12);
});

test('mergeLocalAndCloudReports prunes remotely deleted synced reports while preserving local-only reports', () => {
  const localOnly = {
    ...createFreshFieldDocReport({ title: 'Draft Offline Lokal', author: 'Salman' }),
    id: 'rep_local_only',
    updated: 1000,
    syncStatus: 'local-only' as const,
  };
  const syncedDeletedRemotely = {
    ...createFreshFieldDocReport({ title: 'Sudah Dihapus User Lain', author: 'Budi' }),
    id: 'rep_deleted_remotely',
    updated: 2000,
    syncStatus: 'synced' as const,
  };
  const syncedStillPresent = {
    ...createFreshFieldDocReport({ title: 'Versi Lama', author: 'Salman' }),
    id: 'rep_active',
    updated: 2000,
    syncStatus: 'synced' as const,
  };
  const cloudUpdated = {
    ...createFreshFieldDocReport({ title: 'Diedit User Lain', author: 'Budi' }),
    id: 'rep_active',
    updated: 5000,
    slots: [{ img: 'data:image/jpeg;base64,UPDATED', desc: 'Baru dari tim' }],
    syncStatus: 'synced' as const,
  };

  const merged = mergeLocalAndCloudReports(
    [localOnly, syncedDeletedRemotely, syncedStillPresent],
    [cloudUpdated],
    { pruneDeletedSynced: true }
  );

  assert.equal(merged.length, 2);
  assert.ok(merged.some((r) => r.id === 'rep_local_only'));
  assert.equal(merged.some((r) => r.id === 'rep_deleted_remotely'), false);
  const updatedRow = merged.find((r) => r.id === 'rep_active');
  assert.equal(updatedRow?.title, 'Diedit User Lain');
  assert.equal(updatedRow?.slots[0]?.desc, 'Baru dari tim');
});

test('clampFieldDocReportForCloud preserves manual multi-day dates up to 80 chars and normalizes legacy defaults', async () => {
  const { normalizeLegacyFieldDocDefaults } = await import('./fieldDocLogic');
  const {
    LEGACY_DEFAULT_FIELDDOC_ORG,
    LEGACY_DEFAULT_FIELDDOC_LOC,
    LEGACY_DEFAULT_FIELDDOC_ROLE,
    DEFAULT_FIELDDOC_ORG,
    DEFAULT_FIELDDOC_LOC,
    DEFAULT_FIELDDOC_ROLE,
  } = await import('../data/fieldDocAssets');

  const multiDay = 'November 11 - November 14, 2026 (Day 1 - Day 4 Shutdown)';
  const legacyReport = createFreshFieldDocReport({
    org: LEGACY_DEFAULT_FIELDDOC_ORG,
    wmLoc: LEGACY_DEFAULT_FIELDDOC_LOC,
    email: LEGACY_DEFAULT_FIELDDOC_ROLE,
    title: 'PM Annually CLCT',
    date: multiDay,
  });

  const normalized = normalizeLegacyFieldDocDefaults(legacyReport);
  assert.equal(normalized.org, DEFAULT_FIELDDOC_ORG);
  assert.equal(normalized.wmLoc, DEFAULT_FIELDDOC_LOC);
  assert.equal(normalized.email, DEFAULT_FIELDDOC_ROLE);

  const clamped = clampFieldDocReportForCloud(normalized, 'team_test');
  assert.equal(clamped.date, multiDay);

  const over80 = 'A'.repeat(100);
  const clampedLong = clampFieldDocReportForCloud({ ...normalized, date: over80 }, 'team_test');
  assert.equal(clampedLong.date.length, 80);

  // Custom user-entered values are never overwritten
  const custom = normalizeLegacyFieldDocDefaults(
    createFreshFieldDocReport({ org: 'PT Custom Utility', wmLoc: 'Substation B', email: 'Lead Eng' })
  );
  assert.equal(custom.org, 'PT Custom Utility');
  assert.equal(custom.wmLoc, 'Substation B');
  assert.equal(custom.email, 'Lead Eng');
});

test('Word (.docx) and Excel (.xlsx) builders output 100% English headers and preserve multi-day dates', async () => {
  const JSZip = (await import('jszip')).default;
  const { buildFieldDocDocxBlob, buildFieldDocExcelBlob } = await import('./fieldDocExport');

  const report = createFreshFieldDocReport({
    title: 'Chiller Plant Maintenance',
    site: 'BDX CGK3A',
    date: 'November 11 \u2013 13, 2026',
    author: 'M. Salman. A & Putu',
    email: 'Supervision Division',
  });
  report.slots = [{ img: '', desc: '' }];

  const docxBlob = await buildFieldDocDocxBlob(report);
  const docxZip = await JSZip.loadAsync(await docxBlob.arrayBuffer());
  const docXml = await docxZip.file('word/document.xml')?.async('string');
  assert.ok(docXml);
  assert.ok(docXml.includes('FACILITY MAINTENANCE &amp; OPERATIONAL DOCUMENTATION REPORT'));
  assert.ok(docXml.includes('November 11 \u2013 13, 2026'));
  assert.ok(docXml.includes('Location:'));
  assert.ok(docXml.includes('Prepared by:'));
  assert.ok(docXml.includes('PHOTO DOCUMENTATION #1'));
  assert.ok(docXml.includes('[ No Photo ]'));
  assert.ok(docXml.includes('No description notes.'));
  assert.equal(docXml.includes('Pelapor:'), false);
  assert.equal(docXml.includes('Tanggal:'), false);

  const xlsxBlob = await buildFieldDocExcelBlob(report);
  const xlsxZip = await JSZip.loadAsync(await xlsxBlob.arrayBuffer());
  const sheetXml = (await xlsxZip.file('xl/worksheets/sheet1.xml')?.async('string')) || '';
  const sharedStringsXml = (await xlsxZip.file('xl/sharedStrings.xml')?.async('string')) || '';
  const workbookXml = (await xlsxZip.file('xl/workbook.xml')?.async('string')) || '';
  const combinedXlsxXml = `${workbookXml}\n${sharedStringsXml}\n${sheetXml}`;
  assert.ok(combinedXlsxXml.includes('Photo Documentation'));
  assert.ok(combinedXlsxXml.includes('November 11 \u2013 13, 2026'));
  assert.ok(combinedXlsxXml.includes('PHOTO DOCUMENTATION #1'));
  assert.ok(combinedXlsxXml.includes('[ No Photo ]'));
  assert.ok(combinedXlsxXml.includes('No description notes.'));
  assert.equal(combinedXlsxXml.includes('DOKUMENTASI FOTO'), false);
});

test('extractImageFromClipboardLike extracts pasted image blobs and ignores plain text', () => {
  const fakeBlob = new Blob(['png-data'], { type: 'image/png' });
  const textOnly = extractImageFromClipboardLike(
    [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
    null
  );
  assert.equal(textOnly, null);

  const fromItems = extractImageFromClipboardLike(
    [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => fakeBlob },
    ],
    null
  );
  assert.equal(fromItems, fakeBlob);

  const fallbackBlob = new Blob(['jpeg-data'], { type: 'image/jpeg' });
  const fromFiles = extractImageFromClipboardLike(null, [fallbackBlob]);
  assert.equal(fromFiles, fallbackBlob);
});

test('resolvePasteTargetSlot prefers empty focused slot, else next empty slot, else appends up to 50', () => {
  const slots = [{ img: 'data:image/jpeg;base64,A' }, { img: '' }, { img: '' }];
  assert.deepEqual(resolvePasteTargetSlot(slots, 2), { slotIndex: 2, appendNewSlot: false });
  assert.deepEqual(resolvePasteTargetSlot(slots, 0), { slotIndex: 1, appendNewSlot: false });
  assert.deepEqual(resolvePasteTargetSlot(slots, null), { slotIndex: 1, appendNewSlot: false });

  const allFilled = [{ img: 'A' }, { img: 'B' }, { img: 'C' }];
  assert.deepEqual(resolvePasteTargetSlot(allFilled, null), { slotIndex: 3, appendNewSlot: true });

  const maxed = Array.from({ length: 50 }, () => ({ img: 'X' }));
  assert.deepEqual(resolvePasteTargetSlot(maxed, 4), { slotIndex: 4, appendNewSlot: false });
});

test('getContainZoomRatio computes exact no-crop zoom for landscape, portrait, and rotated photos', () => {
  // Exact 4:3 matches cover and contain equally -> 1
  assert.equal(getContainZoomRatio(1600, 1200, 800, 600, 0), 1);

  // Portrait 900x1600 in 800x600: coverScale = 800/900 = 0.8889, containScale = 600/1600 = 0.375 -> ~0.422
  const portraitRatio = getContainZoomRatio(900, 1600, 800, 600, 0);
  assert.ok(portraitRatio > 0.41 && portraitRatio < 0.43, `Got ${portraitRatio}`);

  // Rotated 90 deg makes portrait behave as 1600x900 landscape: cover=600/900=0.6667, contain=800/1600=0.5 -> 0.75
  assert.equal(getContainZoomRatio(900, 1600, 800, 600, 90), 0.75);
});

test('computePhotoFrameRect supports zoom in/out, multi-directional pan, and 90-degree rotation', () => {
  // Default cover transform on 1600x900 in 800x600: height fills 600, width extends to ~1066.67 centered
  const base = computePhotoFrameRect(1600, 900, 800, 600, DEFAULT_PHOTO_TRANSFORM);
  assert.equal(Math.round(base.drawH), 600);
  assert.ok(base.drawW > 1066 && base.drawW < 1068);
  assert.equal(base.centerX, 400);
  assert.equal(base.centerY, 300);

  // Zoom out 0.5 halves draw dimensions, zoom in 2.0 doubles them
  const smaller = computePhotoFrameRect(1600, 900, 800, 600, {
    ...DEFAULT_PHOTO_TRANSFORM,
    zoom: 0.5,
  });
  assert.equal(Math.round(smaller.drawH), 300);

  const bigger = computePhotoFrameRect(1600, 900, 800, 600, {
    zoom: 2,
    panX: 0.25,
    panY: -0.2,
    rotationDeg: 0,
  });
  assert.equal(Math.round(bigger.drawH), 1200);
  assert.equal(bigger.centerX, 600); // 400 + 0.25*800
  assert.equal(bigger.centerY, 180); // 300 - 0.2*600

  // Rotation by 90 deg swaps effective frame dimensions while keeping unrotatedDrawW/H for canvas transform
  const rotated = computePhotoFrameRect(900, 1600, 800, 600, {
    zoom: 1,
    panX: 0,
    panY: 0,
    rotationDeg: 90,
  });
  assert.equal(Math.round(rotated.drawH), 600);
  assert.equal(Math.round(rotated.unrotatedDrawW), 600);
  assert.ok(rotated.unrotatedDrawH > 1066);
});

test('shouldDefaultWatermarkForSource enables watermark only for web camera capture', () => {
  assert.equal(shouldDefaultWatermarkForSource('camera', true), true);
  assert.equal(shouldDefaultWatermarkForSource('camera', false), false);
  assert.equal(shouldDefaultWatermarkForSource('drop', true), false);
  assert.equal(shouldDefaultWatermarkForSource('gallery', true), false);
  assert.equal(shouldDefaultWatermarkForSource('paste', true), false);
});

test('extractImageFromClipboardLike handles dropped files with empty MIME type safely', () => {
  const nonImageDropped = Object.assign(new Blob(['pdf'], { type: '' }), { name: 'report.pdf' });
  assert.equal(extractImageFromClipboardLike(null, [nonImageDropped]), null);

  const jpgDropped = Object.assign(new Blob(['jpg'], { type: '' }), { name: 'panel.JPG' });
  assert.equal(extractImageFromClipboardLike(null, [jpgDropped]), jpgDropped);
});

test('detectConotaWatermarkCutY identifies baked Conota amber-bar + slate band and ignores clean photos', () => {
  const w = 800;
  const h = 600;

  // Clean blue photo -> returns null
  const cleanCut = detectConotaWatermarkCutY({
    width: w,
    height: h,
    getPixel: () => [20, 140, 220, 255] as const,
  });
  assert.equal(cleanCut, null);

  // Simulated Conota watermarked photo: dark gradient boxY=495..599, amber bar at x=20..24, y=505..588
  const stampedCut = detectConotaWatermarkCutY({
    width: w,
    height: h,
    getPixel: (x, y) => {
      if (x >= 20 && x <= 24 && y >= 505 && y <= 588) {
        return [245, 158, 11, 255] as const; // #f59e0b
      }
      if (y >= 490) {
        return [18, 28, 48, 255] as const; // Dark slate gradient
      }
      return [120, 160, 190, 255] as const;
    },
  });
  assert.ok(stampedCut !== null);
  // Expect cut above boxY gradient lead (~469 <= 480)
  assert.ok(stampedCut <= 475 && stampedCut >= 450, `Expected cut around 469, got ${stampedCut}`);
});

test('mergeLocalAndCloudReports keeps newer cloud text-only descriptions when local copy has older text', () => {
  const olderLocal = {
    ...createFreshFieldDocReport({ title: 'Panel Inspection', author: 'Salman' }),
    id: 'rep_text_only',
    updated: 1000,
    slots: [{ img: '', desc: 'Old cached note' }],
    syncStatus: 'synced' as const,
  };
  const newerCloud = {
    ...createFreshFieldDocReport({ title: 'Panel Inspection', author: 'Salman' }),
    id: 'rep_text_only',
    updated: 5000,
    slots: [{ img: '', desc: 'Updated inspection finding' }],
    syncStatus: 'synced' as const,
  };
  const merged = mergeLocalAndCloudReports([olderLocal], [newerCloud]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].slots[0].desc, 'Updated inspection finding');
});



