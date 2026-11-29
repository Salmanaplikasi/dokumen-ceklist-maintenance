import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import {
  Calendar,
  Camera,
  Check,
  ClipboardPaste,
  Cloud,
  Crop,
  FileDown,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  LocateFixed,
  MapPin,
  Plus,
  RotateCcw,
  Save,
  Search,
  Trash2,
  User,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  DEFAULT_FIELDDOC_ORG,
  FIELDDOC_PER_PAGE,
} from '../data/fieldDocAssets.ts';
import type {
  CloudConnectionState,
  FieldDocAssetItem,
  FieldDocReport,
} from '../types/fielddoc.ts';
import {
  DEFAULT_PHOTO_TRANSFORM,
  type PhotoFrameTransform,
  type PhotoInputSource,
  buildItemsList,
  createBlankSlot,
  extractImageFromClipboardLike,
  filterAssetItems,
  formatEnglishDate,
  formatEnglishDateRange,
  normalizeEnglishDateText,
  parseDateRangeToIsoPair,
  resolvePasteTargetSlot,
  shouldDefaultWatermarkForSource,
  todayIso,
} from '../utils/fieldDocLogic.ts';
import {
  blobToDataUrl,
  getLastKnownOnlinePos,
  renderFramedPhotoWithWatermark,
  stripConotaWatermarkFromDataUrl,
} from '../utils/fieldDocWatermark.ts';
import { FieldDocPhotoCropModal } from './FieldDocPhotoCropModal.tsx';

type CachedSlotSource = {
  src: string;
  transform: PhotoFrameTransform;
  watermark: boolean;
  restoreOnEnable?: boolean;
  restoreFromBaked?: boolean;
};

interface FieldDocWorkspaceProps {
  report: FieldDocReport;
  isEditingArchive: boolean;
  isOnline: boolean;
  cloudStatus: CloudConnectionState;
  busyExport: boolean;
  onUpdateReport: (updater: (prev: FieldDocReport) => FieldDocReport) => void;
  onOpenProfileModal: () => void;
  onOpenCloudModal: () => void;
  onFetchGps: () => Promise<void>;
  gpsLoading: boolean;
  onAddSlot: () => void;
  onRemoveSlot: (index: number) => void;
  onClearSlotImage: (index: number) => void;
  onResetWorkspace: () => void;
  onSaveArchive: () => Promise<void>;
  onExportDocx: () => Promise<void>;
  onExportExcel: () => Promise<void>;
  onExportPdf: () => Promise<void>;
  onToast: (msg: string, isError?: boolean) => void;
}

export function FieldDocWorkspace({
  report,
  isEditingArchive,
  isOnline,
  cloudStatus,
  busyExport,
  onUpdateReport,
  onOpenProfileModal,
  onOpenCloudModal,
  onFetchGps,
  gpsLoading,
  onAddSlot,
  onRemoveSlot,
  onClearSlotImage,
  onResetWorkspace,
  onSaveArchive,
  onExportDocx,
  onExportExcel,
  onExportPdf,
  onToast,
}: FieldDocWorkspaceProps) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [dateRangeOpen, setDateRangeOpen] = useState(false);
  const [rangeStartIso, setRangeStartIso] = useState(() => todayIso());
  const [rangeEndIso, setRangeEndIso] = useState('');
  const [targetSlotIndex, setTargetSlotIndex] = useState<number>(0);
  const [activePasteSlotIndex, setActivePasteSlotIndex] = useState<number | null>(null);
  const [dragOverSlotIndex, setDragOverSlotIndex] = useState<number | null>(null);
  const [cropEditor, setCropEditor] = useState<{
    slotIndex: number;
    sourceUrl: string;
    transform: PhotoFrameTransform;
    appendOnSave: boolean;
    defaultWatermark: boolean;
    successToast?: string;
  } | null>(null);

  const orgInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const sourceModeRef = useRef<PhotoInputSource>('gallery');
  const reportRef = useRef(report);
  reportRef.current = report;
  const rawSourcesRef = useRef<Map<number, CachedSlotSource>>(new Map());
  const cropEditorOpenRef = useRef(false);
  cropEditorOpenRef.current = Boolean(cropEditor);
  const autoCleanKeyRef = useRef('');
  const strippingRef = useRef(false);

  const allItems = useMemo(() => buildItemsList(report.site), [report.site]);
  const { matches: filteredAssets, overflowCount } = useMemo(
    () => filterAssetItems(allItems, report.title, 30),
    [allItems, report.title]
  );

  const filledCount = useMemo(
    () => report.slots.filter((s) => Boolean(s.img)).length,
    [report.slots]
  );

  const pageCount = Math.max(1, Math.ceil(report.slots.length / FIELDDOC_PER_PAGE));
  const orgDisplay = report.org.trim() || DEFAULT_FIELDDOC_ORG;
  const cachedPos = getLastKnownOnlinePos();

  const applyPhotoBlobToSlot = useCallback(
    async (
      blob: Blob,
      explicitSlotIndex: number | null,
      options?: { replaceExplicit?: boolean; source?: PhotoInputSource; successToast?: string }
    ) => {
      const currentReport = reportRef.current;
      let targetIdx: number;
      let appendOnSave = false;
      if (
        options?.replaceExplicit &&
        explicitSlotIndex !== null &&
        explicitSlotIndex >= 0 &&
        explicitSlotIndex < currentReport.slots.length
      ) {
        targetIdx = explicitSlotIndex;
      } else {
        const resolved = resolvePasteTargetSlot(currentReport.slots, explicitSlotIndex);
        targetIdx = resolved.slotIndex;
        appendOnSave = resolved.appendNewSlot;
      }

      const inputSource: PhotoInputSource = options?.source ?? 'drop';
      const defaultWatermark = shouldDefaultWatermarkForSource(inputSource, currentReport.wmOn);

      try {
        const rawDataUrl = await blobToDataUrl(blob);
        setCropEditor({
          slotIndex: targetIdx,
          sourceUrl: rawDataUrl,
          transform: DEFAULT_PHOTO_TRANSFORM,
          appendOnSave,
          defaultWatermark,
          successToast: options?.successToast,
        });
      } catch {
        onToast('Failed to read or process photo.', true);
      }
    },
    [onToast]
  );

  const handleOpenAdjustSlot = (slotIdx: number) => {
    const slot = report.slots[slotIdx];
    if (!slot?.img) return;
    const cachedRaw = rawSourcesRef.current.get(slotIdx);
    const useCached = Boolean(cachedRaw && (!cachedRaw.restoreFromBaked || report.wmOn));
    setCropEditor({
      slotIndex: slotIdx,
      sourceUrl: useCached && cachedRaw ? cachedRaw.src : slot.img,
      transform: useCached && cachedRaw ? cachedRaw.transform : DEFAULT_PHOTO_TRANSFORM,
      appendOnSave: false,
      defaultWatermark: useCached && cachedRaw ? cachedRaw.watermark : false,
      successToast: `Updated photo framing in DOC #${String(slotIdx + 1).padStart(2, '0')}.`,
    });
  };

  const handleSaveCroppedPhoto = (
    framedDataUrl: string,
    savedTransform: PhotoFrameTransform,
    watermarkStamped: boolean
  ) => {
    if (!cropEditor) return;
    const { slotIndex, sourceUrl, appendOnSave, successToast } = cropEditor;

    let finalSlotIdx = slotIndex;
    onUpdateReport((prev) => {
      const nextSlots = [...prev.slots];
      if (appendOnSave) {
        finalSlotIdx = nextSlots.length;
        nextSlots.push({ ...createBlankSlot(), img: framedDataUrl });
      } else if (nextSlots[slotIndex]) {
        nextSlots[slotIndex] = {
          ...nextSlots[slotIndex],
          img: framedDataUrl,
        };
      }
      return { ...prev, slots: nextSlots };
    });

    rawSourcesRef.current.set(finalSlotIdx, {
      src: sourceUrl,
      transform: savedTransform,
      watermark: watermarkStamped,
    });
    setCropEditor(null);
    onToast(
      successToast ||
        `Photo framed and saved to DOC #${String(finalSlotIdx + 1).padStart(2, '0')}.`
    );
  };

  const stripWatermarksFromCurrentReport = useCallback(
    async (silentIfNone: boolean) => {
      if (strippingRef.current) return;
      strippingRef.current = true;
      try {
        const snapshot = reportRef.current;
        const updates: Array<{ index: number; prevImg: string; nextImg: string }> = [];

        for (let i = 0; i < snapshot.slots.length; i += 1) {
          const slot = snapshot.slots[i];
          if (!slot?.img) continue;

          const cached = rawSourcesRef.current.get(i);
          if (cached) {
            if (cached.watermark && !cached.restoreFromBaked) {
              const cleanImg = await renderFramedPhotoWithWatermark(
                cached.src,
                { ...snapshot, wmOn: false },
                cached.transform
              );
              rawSourcesRef.current.set(i, {
                ...cached,
                watermark: false,
                restoreOnEnable: true,
              });
              if (cleanImg !== slot.img) {
                updates.push({ index: i, prevImg: slot.img, nextImg: cleanImg });
              }
            }
            continue;
          }

          const stripped = await stripConotaWatermarkFromDataUrl(slot.img);
          if (stripped.changed) {
            rawSourcesRef.current.set(i, {
              src: slot.img,
              transform: DEFAULT_PHOTO_TRANSFORM,
              watermark: true,
              restoreFromBaked: true,
            });
            updates.push({ index: i, prevImg: slot.img, nextImg: stripped.dataUrl });
          }
        }

        if (updates.length > 0) {
          onUpdateReport((prev) => {
            const nextSlots = [...prev.slots];
            let applied = false;
            updates.forEach(({ index, prevImg, nextImg }) => {
              if (nextSlots[index] && nextSlots[index].img === prevImg) {
                nextSlots[index] = { ...nextSlots[index], img: nextImg };
                applied = true;
              }
            });
            return applied ? { ...prev, wmOn: false, slots: nextSlots } : prev;
          });
          onToast(`Removed Conota watermark from ${updates.length} photo(s).`);
        } else if (!silentIfNone) {
          onToast('Location watermark disabled.');
        }
      } finally {
        strippingRef.current = false;
      }
    },
    [onToast, onUpdateReport]
  );

  const handleToggleReportWatermark = useCallback(
    async (nextWmOn: boolean) => {
      onUpdateReport((prev) => ({ ...prev, wmOn: nextWmOn }));

      if (!nextWmOn) {
        await stripWatermarksFromCurrentReport(false);
        return;
      }

      const snapshot = reportRef.current;
      const updates: Array<{ index: number; prevImg: string; nextImg: string }> = [];
      for (let i = 0; i < snapshot.slots.length; i += 1) {
        const slot = snapshot.slots[i];
        const cached = rawSourcesRef.current.get(i);
        if (!slot?.img || !cached) continue;

        if (cached.restoreFromBaked) {
          rawSourcesRef.current.set(i, {
            ...cached,
            watermark: true,
            restoreFromBaked: false,
          });
          updates.push({ index: i, prevImg: slot.img, nextImg: cached.src });
        } else if (cached.restoreOnEnable) {
          const stampedImg = await renderFramedPhotoWithWatermark(
            cached.src,
            { ...snapshot, wmOn: true },
            cached.transform
          );
          rawSourcesRef.current.set(i, {
            ...cached,
            watermark: true,
            restoreOnEnable: false,
          });
          updates.push({ index: i, prevImg: slot.img, nextImg: stampedImg });
        }
      }

      if (updates.length > 0) {
        onUpdateReport((prev) => {
          const nextSlots = [...prev.slots];
          updates.forEach(({ index, prevImg, nextImg }) => {
            if (nextSlots[index] && nextSlots[index].img === prevImg) {
              nextSlots[index] = { ...nextSlots[index], img: nextImg };
            }
          });
          return { ...prev, wmOn: true, slots: nextSlots };
        });
      }
    },
    [onUpdateReport, stripWatermarksFromCurrentReport]
  );

  useEffect(() => {
    if (report.wmOn) {
      autoCleanKeyRef.current = '';
      return;
    }
    const filledSig = report.slots
      .map((s) => (s.img ? `${s.img.length}:${s.img.slice(0, 32)}` : ''))
      .join('|');
    const key = `${report.id || 'draft'}::${filledSig}`;
    if (autoCleanKeyRef.current === key) return;
    autoCleanKeyRef.current = key;
    void stripWatermarksFromCurrentReport(true);
  }, [report.id, report.wmOn, report.slots, stripWatermarksFromCurrentReport]);

  const handleRemoveSlotWithCache = (globalIdx: number) => {
    const nextMap = new Map<number, CachedSlotSource>();
    rawSourcesRef.current.forEach((val, key) => {
      if (key < globalIdx) nextMap.set(key, val);
      else if (key > globalIdx) nextMap.set(key - 1, val);
    });
    rawSourcesRef.current = nextMap;
    onRemoveSlot(globalIdx);
  };

  const handleClearSlotWithCache = (globalIdx: number) => {
    rawSourcesRef.current.delete(globalIdx);
    onClearSlotImage(globalIdx);
  };

  const handleResetWithCache = () => {
    rawSourcesRef.current.clear();
    autoCleanKeyRef.current = '';
    setCropEditor(null);
    onResetWorkspace();
  };

  const triggerPhotoInput = (slotIdx: number, mode: 'camera' | 'gallery') => {
    sourceModeRef.current = mode;
    setTargetSlotIndex(slotIdx);
    setActivePasteSlotIndex(slotIdx);
    if (mode === 'camera') {
      cameraInputRef.current?.click();
    } else {
      galleryInputRef.current?.click();
    }
  };

  const handleFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await applyPhotoBlobToSlot(file, targetSlotIndex, {
      replaceExplicit: true,
      source: sourceModeRef.current,
    });
  };

  const handleSlotButtonPaste = async (slotIdx: number) => {
    setActivePasteSlotIndex(slotIdx);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.read) {
      onToast('Press Ctrl+V (or Cmd+V on Mac) to paste your copied image into this slot.');
      return;
    }

    try {
      const clipboardItems = await navigator.clipboard.read();
      for (const item of clipboardItems) {
        const imageType = item.types.find((t) => t.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          await applyPhotoBlobToSlot(blob, slotIdx, {
            replaceExplicit: true,
            source: 'paste',
            successToast: `Pasted photo saved to DOC #${String(slotIdx + 1).padStart(2, '0')}!`,
          });
          return;
        }
        if (item.types.includes('text/plain')) {
          const textBlob = await item.getType('text/plain');
          const txt = (await textBlob.text()).trim();
          if (/^data:image\/[a-zA-Z0-9+.-]+;base64,/.test(txt)) {
            const res = await fetch(txt);
            const imgBlob = await res.blob();
            await applyPhotoBlobToSlot(imgBlob, slotIdx, {
              replaceExplicit: true,
              source: 'paste',
              successToast: `Pasted photo saved to DOC #${String(slotIdx + 1).padStart(2, '0')}!`,
            });
            return;
          }
        }
      }
      onToast('No image found in clipboard. Copy an image first, then click Paste or press Ctrl+V.', true);
    } catch {
      onToast('Press Ctrl+V (or Cmd+V) directly on this slot card to paste your copied photo.');
    }
  };

  const handleSlotCardPaste = (e: ClipboardEvent<HTMLDivElement>, slotIdx: number) => {
    if (cropEditorOpenRef.current) return;
    const imgBlob = extractImageFromClipboardLike(e.clipboardData?.items, e.clipboardData?.files);
    if (!imgBlob) return;
    e.preventDefault();
    e.stopPropagation();
    setActivePasteSlotIndex(slotIdx);
    void applyPhotoBlobToSlot(imgBlob, slotIdx, {
      replaceExplicit: true,
      source: 'paste',
      successToast: `Pasted photo saved to DOC #${String(slotIdx + 1).padStart(2, '0')}!`,
    });
  };

  const handleSlotDragOver = (e: DragEvent<HTMLDivElement>, slotIdx: number) => {
    if (cropEditorOpenRef.current) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (dragOverSlotIndex !== slotIdx) {
      setDragOverSlotIndex(slotIdx);
    }
  };

  const handleSlotDragLeave = (e: DragEvent<HTMLDivElement>, slotIdx: number) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (dragOverSlotIndex === slotIdx) {
      setDragOverSlotIndex(null);
    }
  };

  const handleSlotDrop = (e: DragEvent<HTMLDivElement>, slotIdx: number) => {
    setDragOverSlotIndex(null);
    if (cropEditorOpenRef.current) return;
    const imgBlob = extractImageFromClipboardLike(e.dataTransfer?.items, e.dataTransfer?.files);
    if (!imgBlob) return;
    e.preventDefault();
    e.stopPropagation();
    setActivePasteSlotIndex(slotIdx);
    void applyPhotoBlobToSlot(imgBlob, slotIdx, {
      replaceExplicit: true,
      source: 'drop',
      successToast: `Dropped clean photo saved to DOC #${String(slotIdx + 1).padStart(2, '0')}!`,
    });
  };

  // Global Ctrl+V / Cmd+V & Drag-and-Drop listeners while FieldDoc Photo workspace is mounted
  useEffect(() => {
    const handleWindowPaste = (e: globalThis.ClipboardEvent) => {
      if (e.defaultPrevented || cropEditorOpenRef.current) return;
      const imgBlob = extractImageFromClipboardLike(
        e.clipboardData?.items,
        e.clipboardData?.files
      );
      if (!imgBlob) return;
      e.preventDefault();
      void applyPhotoBlobToSlot(imgBlob, activePasteSlotIndex, {
        replaceExplicit: false,
        source: 'paste',
      });
    };

    const handleWindowDragOver = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    };

    const handleWindowDrop = (e: globalThis.DragEvent) => {
      setDragOverSlotIndex(null);
      if (e.defaultPrevented || cropEditorOpenRef.current) return;
      const imgBlob = extractImageFromClipboardLike(
        e.dataTransfer?.items,
        e.dataTransfer?.files
      );
      if (!imgBlob) return;
      e.preventDefault();
      void applyPhotoBlobToSlot(imgBlob, activePasteSlotIndex, {
        replaceExplicit: false,
        source: 'drop',
      });
    };

    window.addEventListener('paste', handleWindowPaste);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    return () => {
      window.removeEventListener('paste', handleWindowPaste);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, [activePasteSlotIndex, applyPhotoBlobToSlot]);

  const handleSelectAsset = (item: FieldDocAssetItem) => {
    const prefix = report.site.trim();
    const nextWmLoc = item.r
      ? `${prefix ? `${prefix} - ` : ''}${item.r}`
      : report.wmLoc;
    onUpdateReport((prev) => ({
      ...prev,
      title: item.t,
      wmLoc: nextWmLoc,
    }));
    setDropdownOpen(false);
  };

  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <div className="space-y-4">
      {/* Hidden Camera & Gallery File Inputs */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => void handleFileSelected(e)}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleFileSelected(e)}
      />

      {/* Compact Control & Identity Strip */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-bold text-slate-900">FieldDoc Utility</span>
            <span aria-hidden="true">·</span>
            <span>Local Auto-Sync &amp; Online Team Archive</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={onOpenCloudModal}
              className={`font-semibold inline-flex items-center gap-1 hover:underline cursor-pointer ${
                cloudStatus.mode === 'connected'
                  ? 'text-emerald-700'
                  : 'text-amber-700'
              }`}
            >
              <Cloud className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{cloudStatus.label}</span>
            </button>
          </div>
          <p className="text-xs sm:text-sm text-slate-600">
            Add field photos via camera (auto-watermark), or drag &amp; drop, gallery, and copy-paste (Ctrl+V) for clean watermark-free images, synced online to Team Archive.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onOpenProfileModal}
            className="min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs sm:text-sm font-bold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap"
          >
            <User className="w-4 h-4 text-blue-700 shrink-0" aria-hidden="true" />
            <span>{report.author}</span>
          </button>

          <button
            type="button"
            onClick={onOpenCloudModal}
            className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs sm:text-sm font-bold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap ${
              cloudStatus.mode === 'connected'
                ? 'border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800'
                : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-800'
            }`}
          >
            <Cloud className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>Sync Status</span>
          </button>
        </div>
      </section>

      {/* Quick Jump & Photo Counter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => scrollToSection('fdoc-kop')}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:border-blue-600 text-slate-700 text-xs sm:text-sm font-semibold cursor-pointer"
          >
            1. Header &amp; Location
          </button>
          <button
            type="button"
            onClick={() => scrollToSection('fdoc-sheets')}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:border-blue-600 text-slate-700 text-xs sm:text-sm font-semibold cursor-pointer"
          >
            2. Photo Documentation
          </button>
          <button
            type="button"
            onClick={() => scrollToSection('fdoc-export')}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:border-blue-600 text-slate-700 text-xs sm:text-sm font-semibold cursor-pointer"
          >
            3. Export Panel
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="text-xs sm:text-sm font-semibold text-slate-700 tabular-nums">
            Photos Filled:{' '}
            <strong className="text-blue-700 font-mono-num">
              {filledCount}/{report.slots.length}
            </strong>
          </span>
          <button
            type="button"
            onClick={handleResetWithCache}
            className="min-h-[40px] px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>New / Reset</span>
          </button>
        </div>
      </div>

      {isEditingArchive && (
        <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 text-xs sm:text-sm text-amber-900 font-medium">
          <strong>Archive Edit Mode:</strong> Changes can be saved directly back to Team Archive.
        </div>
      )}

      {/* Paginated Photo Documentation Sheets */}
      <div id="fdoc-sheets" className="space-y-5">
        {Array.from({ length: pageCount }).map((_, pageIdx) => {
          const start = pageIdx * FIELDDOC_PER_PAGE;
          const end = Math.min(start + FIELDDOC_PER_PAGE, report.slots.length);
          const pageSlots = report.slots.slice(start, end);

          return (
            <section
              key={pageIdx}
              className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-6 space-y-5"
            >
              {pageIdx === 0 ? (
                <div id="fdoc-kop" className="space-y-4">
                  {/* Sheet Corporate Kop Preview */}
                  <div className="border-b-2 border-blue-800 pb-3 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[11px] font-extrabold tracking-wider uppercase text-blue-800">
                        {orgDisplay}
                      </p>
                      <h2
                        className={`text-lg sm:text-xl font-extrabold mt-1 break-words ${
                          report.title ? 'text-slate-900' : 'text-slate-400 font-semibold'
                        }`}
                      >
                        {report.title || 'Job Title'}
                      </h2>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        orgInputRef.current?.focus();
                        orgInputRef.current?.select();
                      }}
                      className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-bold shrink-0 cursor-pointer"
                    >
                      Edit Header
                    </button>
                  </div>

                  {/* Master Metadata Inputs */}
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
                    <label className="md:col-span-5 block space-y-1">
                      <span className="text-xs font-bold text-slate-700">
                        Corporate Report Header / Letterhead
                      </span>
                      <input
                        ref={orgInputRef}
                        type="text"
                        value={report.org}
                        onChange={(e) =>
                          onUpdateReport((prev) => ({ ...prev, org: e.target.value }))
                        }
                        placeholder="Enter your report header here..."
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </label>

                    <label className="md:col-span-3 block space-y-1">
                      <span className="text-xs font-bold text-slate-700">
                        Location / Site Code (Optional)
                      </span>
                      <input
                        type="text"
                        value={report.site}
                        onChange={(e) =>
                          onUpdateReport((prev) => ({
                            ...prev,
                            site: e.target.value,
                          }))
                        }
                        placeholder="e.g. BDX-CGK3A"
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </label>

                    <div className="md:col-span-4 space-y-1 relative">
                      <label
                        htmlFor="fdoc-execution-date"
                        className="block text-xs font-bold text-slate-700"
                      >
                        Execution Date (Editable for Multi-Day)
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          id="fdoc-execution-date"
                          type="text"
                          maxLength={80}
                          value={report.date}
                          onChange={(e) =>
                            onUpdateReport((prev) => ({
                              ...prev,
                              date: e.target.value.slice(0, 80),
                            }))
                          }
                          onBlur={(e) => {
                            const normalized = normalizeEnglishDateText(e.target.value).slice(0, 80);
                            if (normalized !== e.target.value) {
                              onUpdateReport((prev) => ({ ...prev, date: normalized }));
                            }
                          }}
                          placeholder="e.g. November 11 – 13, 2026"
                          className="flex-1 min-w-0 min-h-[44px] px-3 py-2 rounded-xl border border-slate-300 text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                        <button
                          type="button"
                          title="Pick single or multi-day date range"
                          aria-label="Pick execution date range from calendar"
                          aria-expanded={dateRangeOpen}
                          onClick={() => {
                            if (!dateRangeOpen) {
                              const pair = parseDateRangeToIsoPair(report.date);
                              setRangeStartIso(pair.start || todayIso());
                              setRangeEndIso(pair.end || '');
                            }
                            setDateRangeOpen((v) => !v);
                          }}
                          className={`min-h-[44px] min-w-[44px] px-2.5 rounded-xl border flex items-center justify-center cursor-pointer transition-colors ${
                            dateRangeOpen
                              ? 'border-blue-600 bg-blue-50 text-blue-700'
                              : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700'
                          }`}
                        >
                          <Calendar className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </div>

                      {dateRangeOpen && (
                        <div className="absolute right-0 top-[72px] z-30 w-full sm:w-80 bg-white border border-slate-200 rounded-xl shadow-lg p-3.5 space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-extrabold text-slate-800">
                              Select Single Date or Multi-Day Range
                            </span>
                            <button
                              type="button"
                              aria-label="Close date range picker"
                              onClick={() => setDateRangeOpen(false)}
                              className="p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <label className="block space-y-1">
                              <span className="text-[11px] font-bold text-slate-600">
                                Start Date
                              </span>
                              <input
                                type="date"
                                aria-label="Start execution date"
                                value={rangeStartIso}
                                onChange={(e) => setRangeStartIso(e.target.value)}
                                className="w-full min-h-[38px] px-2 py-1 rounded-lg border border-slate-300 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            </label>
                            <label className="block space-y-1">
                              <span className="text-[11px] font-bold text-slate-600">
                                End Date (Optional)
                              </span>
                              <input
                                type="date"
                                aria-label="End execution date"
                                value={rangeEndIso}
                                onChange={(e) => setRangeEndIso(e.target.value)}
                                className="w-full min-h-[38px] px-2 py-1 rounded-lg border border-slate-300 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            </label>
                          </div>

                          <div className="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-xs font-semibold text-blue-800">
                            {formatEnglishDateRange(rangeStartIso, rangeEndIso) ||
                              'Choose a start date'}
                          </div>

                          <div className="flex items-center justify-end gap-2">
                            {rangeEndIso && (
                              <button
                                type="button"
                                onClick={() => setRangeEndIso('')}
                                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
                              >
                                Single Day
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                const formatted = formatEnglishDateRange(
                                  rangeStartIso,
                                  rangeEndIso
                                );
                                if (!formatted) return;
                                onUpdateReport((prev) => ({
                                  ...prev,
                                  date: formatted,
                                }));
                                setDateRangeOpen(false);
                              }}
                              className="px-3 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold cursor-pointer"
                            >
                              Apply Date
                            </button>
                          </div>
                        </div>
                      )}

                      <p className="text-[11px] font-semibold text-blue-700 truncate">
                        {formatEnglishDate(report.date) || 'e.g. November 11 – 13, 2026'}
                      </p>
                    </div>
                  </div>

                  {/* Equipment / Job Title Autocomplete + Manual Entry */}
                  <div className="relative space-y-1">
                    <label
                      htmlFor="fdoc-job-title"
                      className="block text-xs font-bold text-slate-700"
                    >
                      Job Title / Equipment Tag (Select from List or Type Manually)
                    </label>
                    <div className="relative">
                      <Search
                        className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        id="fdoc-job-title"
                        ref={titleInputRef}
                        type="text"
                        value={report.title}
                        onFocus={() => setDropdownOpen(true)}
                        onBlur={() => {
                          window.setTimeout(() => setDropdownOpen(false), 180);
                        }}
                        onChange={(e) => {
                          onUpdateReport((prev) => ({ ...prev, title: e.target.value }));
                          setDropdownOpen(true);
                        }}
                        placeholder="Type system name or unit tag (e.g. FCU-11.1, PAU-1, CHWP) or custom title..."
                        className="w-full min-h-[46px] pl-10 pr-10 py-2.5 rounded-xl border border-slate-300 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                      {report.title && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateReport((prev) => ({ ...prev, title: '' }))
                          }
                          aria-label="Clear job title"
                          className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 cursor-pointer"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </div>

                    {dropdownOpen && (
                      <ul
                        role="listbox"
                        className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border-2 border-blue-700 rounded-xl max-h-64 overflow-y-auto shadow-xl p-1.5 space-y-0.5"
                      >
                        {filteredAssets.length > 0 ? (
                          <>
                            {filteredAssets.map((item, idx) => (
                              <li key={`${item.t}-${idx}`}>
                                <button
                                  type="button"
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    handleSelectAsset(item);
                                  }}
                                  className="w-full text-left px-3 py-2 rounded-lg hover:bg-blue-50 flex flex-col cursor-pointer"
                                >
                                  <span className="text-sm font-bold text-slate-900">
                                    {item.n}
                                  </span>
                                  <span className="text-xs text-slate-500">{item.k}</span>
                                </button>
                              </li>
                            ))}
                            {overflowCount > 0 && (
                              <li className="px-3 py-1.5 text-xs text-slate-500">
                                +{overflowCount} more units — keep typing to narrow results
                              </li>
                            )}
                          </>
                        ) : (
                          <li className="px-3 py-2 text-xs text-slate-600">
                            Type a custom title if this job is not listed in the equipment catalog.
                          </li>
                        )}
                      </ul>
                    )}
                  </div>

                  {/* Conota Live Watermark & GPS Panel */}
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={report.wmOn}
                          onChange={(e) => void handleToggleReportWatermark(e.target.checked)}
                          className="w-4 h-4 accent-blue-700 rounded"
                        />
                        <span className="text-sm font-bold text-blue-900 inline-flex items-center gap-1.5">
                          <MapPin className="w-4 h-4 text-blue-700" aria-hidden="true" />
                          <span>Conota Live Timestamp &amp; Location Watermark</span>
                        </span>
                      </label>

                      <span
                        className={`text-xs font-bold inline-flex items-center gap-1.5 ${
                          isOnline ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {isOnline ? (
                          <Wifi className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <WifiOff className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {isOnline
                            ? 'Online (GPS Ready)'
                            : 'Offline (Last Location Locked)'}
                        </span>
                      </span>
                    </div>

                    <div
                      className={`grid grid-cols-1 md:grid-cols-2 gap-3 transition-opacity ${
                        report.wmOn ? 'opacity-100' : 'opacity-45'
                      }`}
                    >
                      <label className="block space-y-1">
                        <span className="text-xs font-bold text-slate-700">
                          Location / Room Name (Shown on Photo)
                        </span>
                        <input
                          type="text"
                          value={report.wmLoc}
                          onChange={(e) =>
                            onUpdateReport((prev) => ({ ...prev, wmLoc: e.target.value }))
                          }
                          placeholder="e.g. Trafo Room A / Floor 1"
                          className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </label>

                      <div className="space-y-1">
                        <label
                          htmlFor="fdoc-gps-in"
                          className="block text-xs font-bold text-slate-700"
                        >
                          GPS Coordinates (Auto-Lock Last Known When Offline)
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="fdoc-gps-in"
                            type="text"
                            value={report.wmGps}
                            onChange={(e) =>
                              onUpdateReport((prev) => ({ ...prev, wmGps: e.target.value }))
                            }
                            placeholder="Click Get GPS or type coordinates manually..."
                            className="flex-1 min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                          <button
                            type="button"
                            disabled={gpsLoading}
                            onClick={() => void onFetchGps()}
                            className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <LocateFixed className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>{gpsLoading ? 'Locating...' : 'Get GPS'}</span>
                          </button>
                        </div>
                        <p className="text-[11px] font-mono-num text-slate-500">
                          {cachedPos
                            ? `Last saved (${cachedPos.savedAt}): ${cachedPos.formatted}`
                            : 'Click "Get GPS" to automatically lock location coordinates.'}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="border-b-2 border-blue-800 pb-3 space-y-1">
                  <p className="text-[11px] font-extrabold tracking-wider uppercase text-blue-800">
                    {orgDisplay}
                  </p>
                  <h2 className="text-lg font-extrabold text-slate-900">
                    {report.title || 'Job Title'}
                  </h2>
                  <p className="text-xs font-semibold text-blue-700">
                    {formatEnglishDate(report.date)}
                  </p>
                </div>
              )}

              {/* Photo Documentation 3-Column Responsive Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {pageSlots.map((slot, localIdx) => {
                  const globalIdx = start + localIdx;
                  const numStr = String(globalIdx + 1).padStart(2, '0');
                  return (
                    <div
                      key={globalIdx}
                      tabIndex={0}
                      onFocus={() => setActivePasteSlotIndex(globalIdx)}
                      onMouseEnter={() => setActivePasteSlotIndex(globalIdx)}
                      onPaste={(e) => handleSlotCardPaste(e, globalIdx)}
                      onDragOver={(e) => handleSlotDragOver(e, globalIdx)}
                      onDragLeave={(e) => handleSlotDragLeave(e, globalIdx)}
                      onDrop={(e) => handleSlotDrop(e, globalIdx)}
                      aria-label={`Documentation Slot ${numStr}`}
                      className={`border rounded-xl p-3 bg-white flex flex-col gap-2.5 transition-colors focus:outline-none focus:ring-2 focus:ring-blue-600/30 ${
                        dragOverSlotIndex === globalIdx
                          ? 'border-2 border-dashed border-blue-600 bg-blue-50/40'
                          : activePasteSlotIndex === globalIdx
                            ? 'border-blue-400'
                            : 'border-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-num text-xs font-extrabold text-blue-800">
                          DOC #{numStr}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {slot.img && (
                            <button
                              type="button"
                              onClick={() => handleOpenAdjustSlot(globalIdx)}
                              aria-label={`Adjust photo framing for DOC #${numStr}`}
                              className="min-h-[34px] px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Crop className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Adjust</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveSlotWithCache(globalIdx)}
                            className="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-200 hover:border-red-300 hover:bg-red-50 text-red-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Delete Slot</span>
                          </button>
                        </div>
                      </div>

                      <div className="aspect-[4/3] rounded-lg overflow-hidden relative bg-slate-950 border border-slate-200">
                        {slot.img ? (
                          <img
                            src={slot.img}
                            alt={`Documentation Photo #${numStr}`}
                            className="w-full h-full object-contain bg-slate-950 block"
                          />
                        ) : (
                          <div className="w-full h-full bg-slate-50 p-2 grid grid-cols-2 grid-rows-[1fr_auto] gap-2">
                            <button
                              type="button"
                              onClick={() => triggerPhotoInput(globalIdx, 'camera')}
                              className="rounded-lg border-2 border-dashed border-slate-300 hover:border-blue-600 hover:bg-blue-50 bg-white text-slate-800 flex flex-col items-center justify-center gap-1 text-xs font-bold cursor-pointer transition-colors"
                            >
                              <Camera className="w-5 h-5 text-blue-700" aria-hidden="true" />
                              <span>Take Photo</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => triggerPhotoInput(globalIdx, 'gallery')}
                              className="rounded-lg border-2 border-dashed border-slate-300 hover:border-blue-600 hover:bg-blue-50 bg-white text-slate-800 flex flex-col items-center justify-center gap-1 text-xs font-bold cursor-pointer transition-colors"
                            >
                              <FolderOpen className="w-5 h-5 text-slate-600" aria-hidden="true" />
                              <span>Choose Gallery</span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Paste Photo for DOC #${numStr}`}
                              onClick={() => void handleSlotButtonPaste(globalIdx)}
                              className="col-span-2 min-h-[42px] px-3 rounded-lg border-2 border-dashed border-blue-300 hover:border-blue-600 hover:bg-blue-50 bg-white text-blue-800 flex items-center justify-center gap-1.5 text-xs font-bold cursor-pointer transition-colors"
                            >
                              <ClipboardPaste className="w-4 h-4 shrink-0" aria-hidden="true" />
                              <span>Paste Photo (Ctrl+V)</span>
                            </button>
                          </div>
                        )}
                      </div>

                      {slot.img && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => triggerPhotoInput(globalIdx, 'camera')}
                            className="flex-1 min-h-[36px] px-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <Camera className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Camera</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => triggerPhotoInput(globalIdx, 'gallery')}
                            className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <FolderOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Gallery</span>
                          </button>
                          <button
                            type="button"
                            title="Paste photo from clipboard"
                            aria-label={`Paste photo to DOC #${numStr}`}
                            onClick={() => void handleSlotButtonPaste(globalIdx)}
                            className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <ClipboardPaste className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Paste</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleClearSlotWithCache(globalIdx)}
                            aria-label={`Delete photo ${numStr}`}
                            className="min-h-[36px] min-w-[36px] rounded-lg bg-red-600 hover:bg-red-700 text-white flex items-center justify-center cursor-pointer shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      )}

                      <textarea
                        rows={2}
                        data-slot-index={globalIdx}
                        value={slot.desc}
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateReport((prev) => {
                            const nextSlots = [...prev.slots];
                            if (nextSlots[globalIdx]) {
                              nextSlots[globalIdx] = {
                                ...nextSlots[globalIdx],
                                desc: val,
                              };
                            }
                            return { ...prev, slots: nextSlots };
                          });
                        }}
                        placeholder={`Write work description / technical findings for photo #${numStr}...`}
                        aria-label={`Photo description ${numStr}`}
                        className="w-full min-h-[68px] px-3 py-2 rounded-xl border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 resize-y"
                      />
                    </div>
                  );
                })}
              </div>

              <div className="text-right text-xs font-semibold text-slate-500 tabular-nums pt-1">
                Page {pageIdx + 1} of {pageCount}
              </div>
            </section>
          );
        })}
      </div>

      {/* Add Photo Slot Action */}
      <div className="flex justify-center">
        <button
          type="button"
          onClick={onAddSlot}
          className="w-full max-w-md min-h-[48px] px-6 py-3 rounded-xl border-2 border-dashed border-blue-700 bg-white hover:bg-blue-50 text-blue-800 font-bold text-sm inline-flex items-center justify-center gap-2 cursor-pointer transition-colors"
        >
          <Plus className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Add Photo Documentation Slot</span>
        </button>
      </div>

      {/* Bottom Export & Save Dock */}
      <section
        id="fdoc-export"
        className="bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 flex flex-col xl:flex-row xl:items-center justify-between gap-4"
      >
        <div className="space-y-0.5">
          <h3 className="text-base sm:text-lg font-extrabold text-slate-900">
            Export Documentation &amp; Save Archive
          </h3>
          <p className="text-xs sm:text-sm text-slate-600">
            Download cleanly formatted photos &amp; descriptions in Excel (.xlsx), Word (.docx), or PDF, and save to the online Team Archive (remains safe locally when offline).
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 shrink-0">
          <button
            type="button"
            disabled={busyExport}
            onClick={() => void onExportExcel()}
            className="min-h-[48px] px-4 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-60 text-white font-bold text-sm inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{busyExport ? 'Exporting...' : 'Export Excel (.xlsx)'}</span>
          </button>

          <button
            type="button"
            disabled={busyExport}
            onClick={() => void onExportDocx()}
            className="min-h-[48px] px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white font-bold text-sm inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
          >
            <FileText className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{busyExport ? 'Exporting...' : 'Export Word (.docx)'}</span>
          </button>

          <button
            type="button"
            disabled={busyExport}
            onClick={() => void onExportPdf()}
            className="min-h-[48px] px-4 py-2.5 rounded-xl bg-[#0F2942] hover:bg-slate-800 disabled:opacity-60 text-white font-bold text-sm inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
          >
            <FileDown className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{busyExport ? 'Exporting...' : 'Export PDF'}</span>
          </button>

          <button
            type="button"
            disabled={busyExport}
            onClick={() => void onSaveArchive()}
            className="min-h-[48px] px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white font-bold text-sm inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
          >
            {busyExport ? (
              <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
            ) : (
              <Save className="w-4 h-4 shrink-0" aria-hidden="true" />
            )}
            <span>Save to Archive</span>
          </button>
        </div>
      </section>
      <FieldDocPhotoCropModal
        isOpen={Boolean(cropEditor)}
        slotNumber={(cropEditor?.slotIndex ?? 0) + 1}
        sourceUrl={cropEditor?.sourceUrl || ''}
        reportState={{
          ...report,
          wmOn: cropEditor?.defaultWatermark ?? report.wmOn,
        }}
        initialTransform={cropEditor?.transform}
        onCancel={() => setCropEditor(null)}
        onSave={handleSaveCroppedPhoto}
      />
    </div>
  );
}
