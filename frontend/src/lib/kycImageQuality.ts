// Evaluación determinística de calidad de foto KYC (DNI frente/reverso y selfie)
// en el dispositivo del usuario antes de subir al backend (ahorra ancho de banda y créditos OCR/KYC).

export type KycCaptureMode = 'dni_front' | 'dni_back' | 'selfie';

export type KycQualityCode =
  | 'OK'
  | 'TOO_DARK'
  | 'TOO_BRIGHT_GLARE'
  | 'BLURRY'
  | 'LOW_RESOLUTION';

export interface KycQualityMetrics {
  ok: boolean;
  code: KycQualityCode;
  brightness: number; // 0..255
  sharpness: number;  // varianza de bordes normalizada (mayor = más nítido)
  glareRatio: number; // 0..1 fracción de píxeles quemados por reflejo
  hint: string;
}

const MIN_WIDTH_BY_MODE: Record<KycCaptureMode, number> = {
  dni_front: 480,
  dni_back: 480,
  selfie: 320
};

/**
 * Analiza un arreglo RGBA (de un canvas reducido p. ej. 160x100) para detectar
 * oscuridad extrema, reflejos de flash/laminado del DNI o desenfoque por movimiento.
 */
export function evaluateFramePixels(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  mode: KycCaptureMode = 'dni_front'
): KycQualityMetrics {
  if (width < 16 || height < 16 || rgba.length < width * height * 4) {
    return {
      ok: false,
      code: 'LOW_RESOLUTION',
      brightness: 0,
      sharpness: 0,
      glareRatio: 0,
      hint: 'Esperando imagen de cámara…'
    };
  }

  // Recortar región central (70 % x 70 %) donde vive el DNI o el rostro
  const x0 = Math.floor(width * 0.15);
  const x1 = Math.ceil(width * 0.85);
  const y0 = Math.floor(height * 0.15);
  const y1 = Math.ceil(height * 0.85);
  const rw = Math.max(1, x1 - x0);
  const rh = Math.max(1, y1 - y0);
  const total = rw * rh;

  const gray = new Float32Array(total);
  let lumSum = 0;
  let brightPixels = 0;

  let idx = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * width + x) * 4;
      const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      gray[idx++] = lum;
      lumSum += lum;
      if (lum >= 246) brightPixels++;
    }
  }

  const brightness = lumSum / total;
  const glareRatio = brightPixels / total;

  // Varianza del operador Laplaciano 4-vecinos sobre la región central
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  for (let y = 1; y < rh - 1; y++) {
    const row = y * rw;
    for (let x = 1; x < rw - 1; x++) {
      const c = row + x;
      const lap = -4 * gray[c] + gray[c - 1] + gray[c + 1] + gray[c - rw] + gray[c + rw];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount++;
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const sharpness = lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 0;

  // Umbrales calibrados para cámaras Android de gama baja/media (Gamarra / interiores)
  if (brightness < 44) {
    return {
      ok: false,
      code: 'TOO_DARK',
      brightness: Math.round(brightness),
      sharpness: Math.round(sharpness),
      glareRatio: Number(glareRatio.toFixed(3)),
      hint: mode === 'selfie'
      ? 'Muy oscuro · busca luz frontal frente a tu rostro'
      : 'Muy oscuro · enciende la linterna o busca más luz'
    };
  }

  const maxGlare = mode === 'selfie' ? 0.34 : 0.24;
  if (brightness > 235 || glareRatio > maxGlare) {
    return {
      ok: false,
      code: 'TOO_BRIGHT_GLARE',
      brightness: Math.round(brightness),
      sharpness: Math.round(sharpness),
      glareRatio: Number(glareRatio.toFixed(3)),
      hint: mode === 'selfie'
        ? 'Demasiado brillo o contraluz · gira hacia una luz suave frontal'
        : 'Reflejo en el plástico del DNI · inclínalo levemente'
    };
  }

  const minSharpness = mode === 'selfie' ? 28 : 48;
  if (sharpness < minSharpness) {
    return {
      ok: false,
      code: 'BLURRY',
      brightness: Math.round(brightness),
      sharpness: Math.round(sharpness),
      glareRatio: Number(glareRatio.toFixed(3)),
      hint: mode === 'selfie'
        ? 'Foto borrosa · mantén el celular quieto a la altura de tu rostro'
        : 'Borroso · acércate al DNI y mantén firme el pulso'
    };
  }

  return {
    ok: true,
    code: 'OK',
    brightness: Math.round(brightness),
    sharpness: Math.round(sharpness),
    glareRatio: Number(glareRatio.toFixed(3)),
    hint: mode === 'selfie'
      ? 'Rostro claro y centrado · sin lentes oscuros ni gorro'
      : 'Enfoque nítido · listo para capturar tu DNI'
  };
}

/** Valida resolución mínima real de una foto capturada desde archivo o cámara. */
export function validateCaptureDimensions(
  width: number,
  height: number,
  mode: KycCaptureMode
): { ok: boolean; hint: string } {
  const minW = MIN_WIDTH_BY_MODE[mode];
  const longest = Math.max(width, height);
  if (longest < minW) {
    return {
      ok: false,
      hint: `Foto muy pequeña (${width}×${height}). Acércate un poco más y vuelve a tomarla.`
    };
  }
  return { ok: true, hint: 'Resolución verificada' };
}

/**
 * Comprime cualquier File/Blob de imagen a JPEG optimizado (<= maxEdge px) y evalúa su calidad.
 */
export async function compressAndCheckKycFile(
  file: Blob,
  mode: KycCaptureMode,
  maxEdge = 1280
): Promise<{ dataUrl: string; width: number; height: number; metrics: KycQualityMetrics }> {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No pudimos leer la imagen seleccionada.'));
      el.src = bitmapUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const scale = Math.min(1, maxEdge / Math.max(srcW, srcH, 1));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas no disponible.');
    ctx.drawImage(img, 0, 0, dstW, dstH);

    // Evaluar calidad sobre muestra rápida 160px
    const sampleW = 160;
    const sampleH = Math.max(80, Math.round((dstH / dstW) * sampleW));
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = sampleW;
    sampleCanvas.height = sampleH;
    const sCtx = sampleCanvas.getContext('2d');
    let metrics: KycQualityMetrics = {
      ok: true,
      code: 'OK',
      brightness: 128,
      sharpness: 120,
      glareRatio: 0,
      hint: 'Imagen lista'
    };
    if (sCtx) {
      sCtx.drawImage(canvas, 0, 0, sampleW, sampleH);
      const pixels = sCtx.getImageData(0, 0, sampleW, sampleH).data;
      metrics = evaluateFramePixels(pixels, sampleW, sampleH, mode);
    }

    const dimCheck = validateCaptureDimensions(srcW, srcH, mode);
    if (!dimCheck.ok) {
      metrics = { ...metrics, ok: false, code: 'LOW_RESOLUTION', hint: dimCheck.hint };
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
    return { dataUrl, width: dstW, height: dstH, metrics };
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}
