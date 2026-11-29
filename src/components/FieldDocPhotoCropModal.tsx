import { useCallback, useEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  Maximize2,
  Minimize2,
  Move,
  RotateCcw,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { FieldDocReport } from '../types/fielddoc.ts';
import {
  DEFAULT_PHOTO_TRANSFORM,
  type PhotoFrameTransform,
  getContainZoomRatio,
} from '../utils/fieldDocLogic.ts';
import { loadImg, renderFramedPhotoOnCanvas } from '../utils/fieldDocWatermark.ts';

interface FieldDocPhotoCropModalProps {
  isOpen: boolean;
  slotNumber: number;
  sourceUrl: string;
  reportState: Pick<FieldDocReport, 'wmOn' | 'wmLoc' | 'title' | 'date' | 'wmGps' | 'author' | 'email'>;
  initialTransform?: PhotoFrameTransform;
  onCancel: () => void;
  onSave: (dataUrl: string, transform: PhotoFrameTransform, watermarkStamped: boolean) => void;
}

export function FieldDocPhotoCropModal({
  isOpen,
  slotNumber,
  sourceUrl,
  reportState,
  initialTransform,
  onCancel,
  onSave,
}: FieldDocPhotoCropModalProps) {
  const [transform, setTransform] = useState<PhotoFrameTransform>(
    initialTransform || DEFAULT_PHOTO_TRANSFORM
  );
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null);
  const [includeWatermark, setIncludeWatermark] = useState<boolean>(reportState.wmOn);
  const [saving, setSaving] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  }>({ active: false, startX: 0, startY: 0, origPanX: 0, origPanY: 0 });

  useEffect(() => {
    if (!isOpen) return;
    setTransform(initialTransform || DEFAULT_PHOTO_TRANSFORM);
    setIncludeWatermark(reportState.wmOn);
    setSaving(false);
  }, [isOpen, sourceUrl, initialTransform, reportState.wmOn]);

  useEffect(() => {
    if (!isOpen || !sourceUrl) {
      setLoadedImg(null);
      return;
    }
    let cancelled = false;
    loadImg(sourceUrl)
      .then((img) => {
        if (!cancelled) setLoadedImg(img);
      })
      .catch(() => {
        if (!cancelled) setLoadedImg(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, sourceUrl]);

  useEffect(() => {
    if (!isOpen || !loadedImg || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderFramedPhotoOnCanvas(
      ctx,
      loadedImg,
      800,
      600,
      { ...reportState, wmOn: includeWatermark },
      transform
    );
  }, [isOpen, loadedImg, transform, reportState, includeWatermark]);

  const nudgePan = useCallback((dx: number, dy: number) => {
    setTransform((prev) => ({
      ...prev,
      panX: Math.max(-1.5, Math.min(1.5, Number((prev.panX + dx).toFixed(3)))),
      panY: Math.max(-1.5, Math.min(1.5, Number((prev.panY + dy).toFixed(3)))),
    }));
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    setTransform((prev) => ({
      ...prev,
      zoom: Math.max(0.35, Math.min(3.5, Number((prev.zoom + delta).toFixed(2)))),
    }));
  }, []);

  if (!isOpen) return null;

  const containZoom = loadedImg
    ? getContainZoomRatio(
        loadedImg.naturalWidth || 800,
        loadedImg.naturalHeight || 600,
        800,
        600,
        transform.rotationDeg
      )
    : 1;

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: transform.panX,
      origPanY: transform.panY,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dxFrac = (e.clientX - dragRef.current.startX) / rect.width;
    const dyFrac = (e.clientY - dragRef.current.startY) / rect.height;
    setTransform((prev) => ({
      ...prev,
      panX: Math.max(-1.5, Math.min(1.5, dragRef.current.origPanX + dxFrac)),
      panY: Math.max(-1.5, Math.min(1.5, dragRef.current.origPanY + dyFrac)),
    }));
  };

  const handlePointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current.active) {
      dragRef.current.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture already released
      }
    }
  };

  const handleWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 0.1 : -0.1);
  };

  const handleApply = () => {
    if (!loadedImg || !canvasRef.current || saving) return;
    setSaving(true);
    try {
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        renderFramedPhotoOnCanvas(
          ctx,
          loadedImg,
          800,
          600,
          { ...reportState, wmOn: includeWatermark },
          transform
        );
      }
      let dataUrl = canvas.toDataURL('image/jpeg', 0.78);
      let quality = 0.68;
      while (dataUrl.length > 430000 && quality >= 0.35) {
        dataUrl = canvas.toDataURL('image/jpeg', quality);
        quality -= 0.1;
      }
      onSave(dataUrl, transform, includeWatermark);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="fdoc-crop-title"
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-4"
    >
      <div className="bg-white rounded-2xl border border-slate-200 max-w-2xl w-full max-h-[95vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 pt-4 pb-2.5 border-b border-slate-100 shrink-0">
          <div>
            <h3 id="fdoc-crop-title" className="text-base sm:text-lg font-extrabold text-slate-900">
              Adjust Photo Framing — DOC #{String(slotNumber).padStart(2, '0')}
            </h3>
            <p className="text-xs text-slate-600">
              Drag the photo in any direction to reposition, or zoom in/out until everything you want to show fits inside the 4:3 frame.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close photo framing editor"
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-3 space-y-3">
          {/* Interactive 4:3 Canvas Stage */}
          <div className="relative rounded-xl overflow-hidden border-2 border-blue-600/40 bg-slate-950 w-full max-w-[460px] mx-auto">
            <canvas
              ref={canvasRef}
              width={800}
              height={600}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onWheel={handleWheel}
              className="w-full aspect-[4/3] block cursor-grab active:cursor-grabbing touch-none select-none"
            />
            <div className="pointer-events-none absolute top-2 left-2 px-2 py-0.5 rounded-lg bg-slate-950/75 text-white text-[11px] font-semibold inline-flex items-center gap-1.5">
              <Move className="w-3 h-3 text-amber-400" aria-hidden="true" />
              <span>Drag to move · Scroll to zoom</span>
            </div>
            <div className="pointer-events-none absolute top-2 right-2 px-2 py-0.5 rounded-lg bg-slate-950/75 text-white text-[11px] font-mono-num font-bold">
              {Math.round(transform.zoom * 100)}%
            </div>
          </div>

          {/* Controls Grid: Zoom Slider + Quick Fit + Directional Pan Pad */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
            {/* Zoom & Quick Presets */}
            <div className="md:col-span-7 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="fdoc-crop-zoom" className="text-xs font-bold text-slate-700">
                  Zoom Size ({Math.round(transform.zoom * 100)}%)
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => adjustZoom(-0.1)}
                    aria-label="Zoom out"
                    className="min-h-[30px] min-w-[30px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                  >
                    <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => adjustZoom(0.1)}
                    aria-label="Zoom in"
                    className="min-h-[30px] min-w-[30px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                  >
                    <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <input
                id="fdoc-crop-zoom"
                type="range"
                min={0.35}
                max={3.5}
                step={0.05}
                value={transform.zoom}
                onChange={(e) =>
                  setTransform((prev) => ({
                    ...prev,
                    zoom: parseFloat(e.target.value),
                  }))
                }
                className="w-full accent-blue-700 cursor-pointer"
              />

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setTransform((prev) => ({
                      ...prev,
                      zoom: containZoom,
                      panX: 0,
                      panY: 0,
                    }))
                  }
                  className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-blue-50 hover:border-blue-600 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Fit All (No Crop)</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setTransform((prev) => ({
                      ...prev,
                      zoom: 1,
                      panX: 0,
                      panY: 0,
                    }))
                  }
                  className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-blue-50 hover:border-blue-600 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Fill 4:3 Frame</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setTransform((prev) => ({
                      ...prev,
                      rotationDeg: ((prev.rotationDeg + 90) % 360) as 0 | 90 | 180 | 270,
                      panX: 0,
                      panY: 0,
                    }))
                  }
                  className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Rotate 90°</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTransform(DEFAULT_PHOTO_TRANSFORM)}
                  className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Reset</span>
                </button>
              </div>
            </div>

            {/* Fine Directional Pan Controls */}
            <div className="md:col-span-5 flex flex-col items-center justify-center gap-1">
              <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">
                Fine Move Position
              </span>
              <div className="grid grid-cols-3 gap-1">
                <div />
                <button
                  type="button"
                  aria-label="Move photo up"
                  onClick={() => nudgePan(0, -0.06)}
                  className="min-h-[32px] min-w-[38px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
                <div />
                <button
                  type="button"
                  aria-label="Move photo left"
                  onClick={() => nudgePan(-0.06, 0)}
                  className="min-h-[32px] min-w-[38px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label="Center photo position"
                  onClick={() => setTransform((prev) => ({ ...prev, panX: 0, panY: 0 }))}
                  className="min-h-[32px] min-w-[38px] rounded-lg border border-slate-300 bg-white hover:bg-blue-50 text-blue-700 text-[10px] font-extrabold flex items-center justify-center cursor-pointer"
                >
                  Center
                </button>
                <button
                  type="button"
                  aria-label="Move photo right"
                  onClick={() => nudgePan(0.06, 0)}
                  className="min-h-[32px] min-w-[38px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  <ArrowRight className="w-4 h-4" />
                </button>
                <div />
                <button
                  type="button"
                  aria-label="Move photo down"
                  onClick={() => nudgePan(0, 0.06)}
                  className="min-h-[32px] min-w-[38px] rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center cursor-pointer"
                >
                  <ArrowDown className="w-4 h-4" />
                </button>
                <div />
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 sm:px-5 py-3 border-t border-slate-100 bg-white shrink-0">
          <label className="inline-flex items-center gap-2 cursor-pointer text-xs sm:text-sm font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={includeWatermark}
              onChange={(e) => setIncludeWatermark(e.target.checked)}
              className="w-4 h-4 rounded text-blue-700"
            />
            <span>Stamp Conota Location Watermark</span>
          </label>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!loadedImg || saving}
              onClick={handleApply}
              className="min-h-[40px] px-5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Check className="w-4 h-4" aria-hidden="true" />
              <span>{saving ? 'Saving...' : 'Save Photo Frame'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
