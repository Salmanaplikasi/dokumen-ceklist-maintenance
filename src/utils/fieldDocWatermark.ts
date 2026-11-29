import type { CachedGpsPosition, FieldDocReport } from '../types/fielddoc.ts';
import {
  DEFAULT_PHOTO_TRANSFORM,
  FDOC_KEYS,
  type PhotoFrameTransform,
  computePhotoFrameRect,
  detectConotaWatermarkCutY,
  formatEnglishDate,
  nowTimeStr,
  todayEnglishDate,
  wrapCanvasLines,
} from './fieldDocLogic.ts';

const WATERMARK_FONT =
  '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export function getLastKnownOnlinePos(): CachedGpsPosition | null {
  try {
    const raw = window.localStorage.getItem(FDOC_KEYS.lastOnlinePos);
    if (raw) return JSON.parse(raw) as CachedGpsPosition;
  } catch {
    // Ignore storage read error
  }
  return null;
}

export function saveLastKnownOnlinePos(
  lat: string,
  lon: string,
  acc: number,
  addr: string,
  formatted: string
): CachedGpsPosition {
  const payload: CachedGpsPosition = {
    lat,
    lon,
    acc,
    addr: addr || '',
    formatted,
    savedAt: `${nowTimeStr()} (${todayEnglishDate()})`,
  };
  try {
    window.localStorage.setItem(FDOC_KEYS.lastOnlinePos, JSON.stringify(payload));
    window.localStorage.setItem(FDOC_KEYS.wmGps, formatted);
  } catch {
    // Ignore storage quota error
  }
  return payload;
}

export function getInitialGpsString(): string {
  try {
    const manual = window.localStorage.getItem(FDOC_KEYS.wmGps);
    if (manual) return manual;
  } catch {
    // Ignore
  }
  const cached = getLastKnownOnlinePos();
  return cached ? cached.formatted : '';
}

export function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image.'));
    img.src = src;
  });
}

export function drawConotaWatermark(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  state: Pick<FieldDocReport, 'wmOn' | 'wmLoc' | 'title' | 'date' | 'wmGps' | 'author' | 'email'>
): void {
  if (!state.wmOn) return;

  const pad = Math.round(w * 0.025);
  const fTitle = Math.max(14, Math.round(w * 0.024));
  const fSub = Math.max(11, Math.round(w * 0.019));
  const lineH = Math.round(fSub * 1.38);

  const locName = (state.wmLoc || state.title || 'Documentation Location').trim();
  const dateStr = `${formatEnglishDate(state.date || todayEnglishDate())}  •  ${nowTimeStr()}`;

  let gpsStr = (state.wmGps || '').trim();
  if (!gpsStr) {
    const cachedPos = getLastKnownOnlinePos();
    if (cachedPos?.formatted) gpsStr = cachedPos.formatted;
  }

  const engStr =
    (state.author || 'M. Salman. A') + (state.email ? ` (${state.email})` : '');

  ctx.save();
  ctx.font = `bold ${fTitle}px ${WATERMARK_FONT}`;
  const maxTextW = w - pad * 4;
  const locLines = wrapCanvasLines(
    (txt) => ctx.measureText(txt).width,
    `📍 ${locName}`,
    maxTextW
  ).slice(0, 2);

  const infoLines: string[] = [`📅 ${dateStr}`];
  if (gpsStr) {
    ctx.font = `${fSub}px ${WATERMARK_FONT}`;
    const gLines = wrapCanvasLines(
      (txt) => ctx.measureText(txt).width,
      `🌐 ${gpsStr}`,
      maxTextW
    ).slice(0, 2);
    infoLines.push(...gLines);
  }
  infoLines.push(`👤 ${engStr}`);

  const boxH =
    pad * 1.6 +
    locLines.length * Math.round(fTitle * 1.3) +
    infoLines.length * lineH +
    6;
  const boxY = h - boxH;

  const grad = ctx.createLinearGradient(0, boxY - 24, 0, h);
  grad.addColorStop(0, 'rgba(15, 23, 42, 0)');
  grad.addColorStop(0.22, 'rgba(15, 23, 42, 0.72)');
  grad.addColorStop(1, 'rgba(15, 23, 42, 0.88)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, boxY - 24, w, boxH + 24);

  const barX = pad;
  const barTop = boxY + pad * 0.5;
  const barHeight = boxH - pad * 1.2;
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(barX, barTop, Math.max(4, Math.round(w * 0.006)), barHeight);

  const textX = barX + Math.max(12, Math.round(w * 0.018));
  let curY = barTop + fTitle - 2;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
  ctx.shadowBlur = 4;
  ctx.shadowOffsetX = 1;
  ctx.shadowOffsetY = 1;

  ctx.fillStyle = '#fbbf24';
  ctx.font = `bold ${fTitle}px ${WATERMARK_FONT}`;
  locLines.forEach((line) => {
    ctx.fillText(line, textX, curY);
    curY += Math.round(fTitle * 1.3);
  });

  ctx.fillStyle = '#f8fafc';
  ctx.font = `600 ${fSub}px ${WATERMARK_FONT}`;
  curY += 2;
  infoLines.forEach((line) => {
    ctx.fillText(line, textX, curY);
    curY += lineH;
  });

  ctx.restore();
}

export function renderFramedPhotoOnCanvas(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  width: number,
  height: number,
  state: Pick<FieldDocReport, 'wmOn' | 'wmLoc' | 'title' | 'date' | 'wmGps' | 'author' | 'email'>,
  transform: PhotoFrameTransform = DEFAULT_PHOTO_TRANSFORM
): void {
  const natW = img.naturalWidth || 800;
  const natH = img.naturalHeight || 600;
  const rect = computePhotoFrameRect(natW, natH, width, height, transform);

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(rect.centerX, rect.centerY);
  if (transform.rotationDeg) {
    ctx.rotate((transform.rotationDeg * Math.PI) / 180);
  }
  ctx.drawImage(
    img,
    -rect.unrotatedDrawW / 2,
    -rect.unrotatedDrawH / 2,
    rect.unrotatedDrawW,
    rect.unrotatedDrawH
  );
  ctx.restore();

  drawConotaWatermark(ctx, width, height, state);
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image data URL.'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(blob);
  });
}

export async function renderFramedPhotoWithWatermark(
  source: Blob | string,
  state: Pick<FieldDocReport, 'wmOn' | 'wmLoc' | 'title' | 'date' | 'wmGps' | 'author' | 'email'>,
  transform: PhotoFrameTransform = DEFAULT_PHOTO_TRANSFORM
): Promise<string> {
  const objectUrl = typeof source === 'string' ? source : URL.createObjectURL(source);
  try {
    const img = await loadImg(objectUrl);
    const W = 800;
    const H = 600;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is unavailable.');

    renderFramedPhotoOnCanvas(ctx, img, W, H, state, transform);
    let dataUrl = canvas.toDataURL('image/jpeg', 0.78);
    let quality = 0.68;
    while (dataUrl.length > 430000 && quality >= 0.35) {
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      quality -= 0.1;
    }
    return dataUrl;
  } finally {
    if (typeof source !== 'string') {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export async function shrinkPhotoWithWatermark(
  file: Blob,
  state: Pick<FieldDocReport, 'wmOn' | 'wmLoc' | 'title' | 'date' | 'wmGps' | 'author' | 'email'>
): Promise<string> {
  return renderFramedPhotoWithWatermark(file, state, DEFAULT_PHOTO_TRANSFORM);
}

/**
 * Strips a previously baked Conota watermark strip from an existing data URL
 * using top-anchored 4:3 framing above the detected gradient boundary.
 */
export async function stripConotaWatermarkFromDataUrl(src: string): Promise<{
  changed: boolean;
  dataUrl: string;
}> {
  if (!src || typeof document === 'undefined') {
    return { changed: false, dataUrl: src };
  }
  try {
    const img = await loadImg(src);
    const w = img.naturalWidth || 800;
    const h = img.naturalHeight || 600;
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = w;
    probeCanvas.height = h;
    const probeCtx = probeCanvas.getContext('2d');
    if (!probeCtx) return { changed: false, dataUrl: src };

    probeCtx.drawImage(img, 0, 0, w, h);
    const rgba = probeCtx.getImageData(0, 0, w, h).data;
    const cutY = detectConotaWatermarkCutY({
      width: w,
      height: h,
      getPixel: (x, y) => {
        const idx = (y * w + x) * 4;
        return [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]] as const;
      },
    });
    if (cutY === null) {
      return { changed: false, dataUrl: src };
    }

    const outW = 800;
    const outH = 600;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) return { changed: false, dataUrl: src };

    const cropH = Math.max(120, Math.min(h, cutY));
    const cropW = Math.min(w, Math.round(cropH * (outW / outH)));
    const cropX = Math.max(0, Math.round((w - cropW) / 2));

    outCtx.fillStyle = '#0f172a';
    outCtx.fillRect(0, 0, outW, outH);
    outCtx.drawImage(probeCanvas, cropX, 0, cropW, cropH, 0, 0, outW, outH);

    let dataUrl = outCanvas.toDataURL('image/jpeg', 0.8);
    let quality = 0.7;
    while (dataUrl.length > 430000 && quality >= 0.35) {
      dataUrl = outCanvas.toDataURL('image/jpeg', quality);
      quality -= 0.1;
    }
    return { changed: true, dataUrl };
  } catch {
    return { changed: false, dataUrl: src };
  }
}

export async function compressDataUrlForCloud(
  src: string,
  maxLength = 420000
): Promise<string> {
  if (!src || src.length <= maxLength) return src;
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return src.length <= 450000 ? src : '';
  }

  try {
    const img = await loadImg(src);
    const natW = img.naturalWidth || 800;
    const natH = img.naturalHeight || 600;
    const dimensionTargets = [800, 640, 480];
    const qualitySteps = [0.72, 0.56, 0.44, 0.34];

    let best = '';
    for (const maxDim of dimensionTargets) {
      const ratio = Math.min(1, maxDim / Math.max(natW, natH));
      const targetW = Math.max(160, Math.round(natW * ratio));
      const targetH = Math.max(120, Math.round(natH * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      for (const q of qualitySteps) {
        const candidate = canvas.toDataURL('image/jpeg', q);
        if (!best || candidate.length < best.length) {
          best = candidate;
        }
        if (candidate.length <= maxLength) {
          return candidate;
        }
      }
    }

    return best && best.length <= 450000 ? best : '';
  } catch {
    return src.length <= 450000 ? src : '';
  }
}

export async function coverImageCanvas(
  src: string,
  w: number,
  h: number
): Promise<HTMLCanvasElement> {
  const img = await loadImg(src);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable.');

  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  return canvas;
}

export interface GpsFetchResult {
  ok: boolean;
  coordText: string;
  source: 'gps' | 'ip' | 'cache' | 'none';
  message: string;
}

export async function fetchLiveGpsCoords(): Promise<GpsFetchResult> {
  const cached = getLastKnownOnlinePos();

  if (!navigator.onLine) {
    if (cached?.formatted) {
      try {
        window.localStorage.setItem(FDOC_KEYS.wmGps, cached.formatted);
      } catch {
        // Ignore
      }
      return {
        ok: true,
        coordText: cached.formatted,
        source: 'cache',
        message: 'Offline Mode: Using the last saved location coordinates.',
      };
    }
    return {
      ok: false,
      coordText: '',
      source: 'none',
      message: 'Device is offline. Please type the location manually.',
    };
  }

  const getBrowserPos = (highAccuracy: boolean, timeout: number) =>
    new Promise<GeolocationPosition>((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('no_gps'));
        return;
      }
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: highAccuracy,
        timeout,
        maximumAge: 120000,
      });
    });

  const getAddressName = async (lat: string, lon: string): Promise<string> => {
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1`
      );
      if (res.ok) {
        const data = (await res.json()) as {
          address?: Record<string, string | undefined>;
        };
        const a = data.address || {};
        return [
          a.road || a.suburb || a.village || a.neighbourhood,
          a.city || a.town || a.county || a.state,
        ]
          .filter(Boolean)
          .join(', ');
      }
    } catch {
      // Ignore reverse geocode failure
    }
    return '';
  };

  try {
    let pos: GeolocationPosition;
    try {
      pos = await getBrowserPos(true, 5000);
    } catch {
      pos = await getBrowserPos(false, 6000);
    }

    const lat = pos.coords.latitude.toFixed(6);
    const lon = pos.coords.longitude.toFixed(6);
    const acc = Math.round(pos.coords.accuracy);
    const addr = await getAddressName(lat, lon);
    const coordText = `${lat}, ${lon} (±${acc}m)${addr ? ` • ${addr}` : ''}`;

    saveLastKnownOnlinePos(lat, lon, acc, addr, coordText);
    return {
      ok: true,
      coordText,
      source: 'gps',
      message: 'GPS coordinates locked and saved!',
    };
  } catch {
    try {
      const resIp = await fetch('https://get.geojs.io/v1/ip/geo.json');
      if (resIp.ok) {
        const ipData = (await resIp.json()) as {
          latitude?: string;
          longitude?: string;
          city?: string;
          region?: string;
        };
        const lat = parseFloat(ipData.latitude || '0').toFixed(6);
        const lon = parseFloat(ipData.longitude || '0').toFixed(6);
        const area = [ipData.city, ipData.region].filter(Boolean).join(', ');
        const coordText = `${lat}, ${lon}${area ? ` • ${area}` : ''}`;

        saveLastKnownOnlinePos(lat, lon, 50, area, coordText);
        return {
          ok: true,
          coordText,
          source: 'ip',
          message: 'Location retrieved via network (Indoor/PC Mode)!',
        };
      }
    } catch {
      // Ignore IP geo failure
    }

    if (cached?.formatted) {
      try {
        window.localStorage.setItem(FDOC_KEYS.wmGps, cached.formatted);
      } catch {
        // Ignore
      }
      return {
        ok: true,
        coordText: cached.formatted,
        source: 'cache',
        message: 'Indoor Mode: Using the last saved location coordinates.',
      };
    }

    return {
      ok: false,
      coordText: '',
      source: 'none',
      message: 'GPS signal blocked indoors. You can type the location manually.',
    };
  }
}
