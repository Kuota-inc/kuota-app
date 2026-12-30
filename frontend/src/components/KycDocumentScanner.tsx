// Escáner biométrico en vivo estilo Apple Liquid Glass para KYC peruano:
// - DNI Frente / Reverso (marco ISO-7810 ID-1 1.586:1, linterna, evaluación nítida en tiempo real)
// - Selfie / Prueba de vida (cámara frontal espejo con guía ovalada y chequeo de iluminación)
// Incluye fallback transparente a cámara nativa / galería si WebRTC no está disponible.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Flashlight,
  FlashlightOff,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import {
  compressAndCheckKycFile,
  evaluateFramePixels,
  type KycCaptureMode,
  type KycQualityMetrics
} from '../lib/kycImageQuality';
import { hapticLight, hapticMedium, hapticSuccess } from '../lib/haptics';
import { useDialog } from '../hooks/useDialog';

export interface KycScannerCapture {
  mode: KycCaptureMode;
  dataUrl: string;
  metrics: KycQualityMetrics;
}

interface KycDocumentScannerProps {
  open: boolean;
  mode: KycCaptureMode;
  /** Título personalizado opcional */
  title?: string;
  onCapture: (result: KycScannerCapture) => void;
  onClose: () => void;
}

const MODE_META: Record<
  KycCaptureMode,
  { title: string; subtitle: string; tip: string; defaultFacing: 'environment' | 'user' }
> = {
  dni_front: {
    title: 'Escanea tu DNI (frente)',
    subtitle: 'Encuadra tu DNI azul o electrónico dentro del marco',
    tip: 'Foto, nombres y los 8 dígitos deben verse nítidos y sin reflejo',
    defaultFacing: 'environment'
  },
  dni_back: {
    title: 'Escanea tu DNI (reverso)',
    subtitle: 'Coloca la parte trasera de tu DNI dentro del marco',
    tip: 'Código de barras, dirección y huella visibles sin recortar bordes',
    defaultFacing: 'environment'
  },
  selfie: {
    title: 'Selfie de verificación',
    subtitle: 'Centra tu rostro completo dentro del óvalo con luz frontal',
    tip: 'Mira de frente con buena luz · sin lentes oscuros, gorro ni mascarilla',
    defaultFacing: 'user'
  }
};

export const KycDocumentScanner: React.FC<KycDocumentScannerProps> = ({
  open,
  mode,
  title,
  onCapture,
  onClose
}) => (
  <AnimatePresence>
    {open && (
      <KycDocumentScannerDialog
        key={mode}
        mode={mode}
        title={title}
        onCapture={onCapture}
        onClose={onClose}
      />
    )}
  </AnimatePresence>
);

const KycDocumentScannerDialog: React.FC<Omit<KycDocumentScannerProps, 'open'>> = ({
  mode,
  title,
  onCapture,
  onClose
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const meta = MODE_META[mode];
  const [facing, setFacing] = useState<'environment' | 'user'>(meta.defaultFacing);
  const [cameraState, setCameraState] = useState<'starting' | 'ready' | 'fallback'>('starting');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const [liveQuality, setLiveQuality] = useState<KycQualityMetrics | null>(null);
  const [captured, setCaptured] = useState<{ dataUrl: string; metrics: KycQualityMetrics } | null>(null);
  const [busyFile, setBusyFile] = useState(false);

  const stopTracksOnly = useCallback(() => {
    const s = streamRef.current;
    if (s) {
      s.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          /* ignorar */
        }
      });
      streamRef.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    stopTracksOnly();
    onClose();
  }, [stopTracksOnly, onClose]);

  useDialog(modalRef, handleClose, { enabled: true });

  // Iniciar stream WebRTC de cámara en vivo cuando no hay foto capturada
  useEffect(() => {
    if (captured) {
      stopTracksOnly();
      return;
    }

    let cancelled = false;
    const startCamera = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) {
          setCameraState('fallback');
          setCameraError('Tu navegador no soporta cámara en vivo. Usa el botón de cámara nativa abajo.');
        }
        return;
      }

      try {
        const constraints: MediaStreamConstraints = {
          audio: false,
          video: {
            facingMode: { ideal: facing },
            width: { ideal: mode === 'selfie' ? 960 : 1440 },
            height: { ideal: mode === 'selfie' ? 1280 : 1080 }
          }
        };
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => {});
        }

        const track = stream.getVideoTracks()[0];
        const caps = typeof track?.getCapabilities === 'function' ? (track.getCapabilities() as Record<string, any>) : null;
        setTorchSupported(Boolean(caps?.torch));
        setTorchOn(false);
        setCameraError(null);
        setCameraState('ready');
      } catch (err: any) {
        if (cancelled) return;
        setTorchSupported(false);
        setTorchOn(false);
        setCameraState('fallback');
        const msg =
          err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError'
            ? 'Permiso de cámara denegado. Puedes otorgarlo en Ajustes o tomar la foto con la cámara del sistema.'
            : 'No pudimos abrir el visor en vivo. Toma la foto directamente con tu cámara nativa.';
        setCameraError(msg);
      }
    };

    void startCamera();
    return () => {
      cancelled = true;
      stopTracksOnly();
    };
  }, [facing, mode, captured, stopTracksOnly]);

  // Análisis ligero de enfoque/luz en vivo cada 650 ms
  useEffect(() => {
    if (cameraState !== 'ready' || captured) return;
    if (!sampleCanvasRef.current) {
      sampleCanvasRef.current = document.createElement('canvas');
    }
    const timer = window.setInterval(() => {
      const video = videoRef.current;
      const canvas = sampleCanvasRef.current;
      if (!video || !canvas || video.readyState < 2 || video.videoWidth < 64) return;
      const sw = 160;
      const sh = Math.max(90, Math.round((video.videoHeight / video.videoWidth) * sw));
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, sw, sh);
      const data = ctx.getImageData(0, 0, sw, sh).data;
      setLiveQuality(evaluateFramePixels(data, sw, sh, mode));
    }, 650);
    return () => window.clearInterval(timer);
  }, [cameraState, captured, mode]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()?.[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as any] });
      setTorchOn(next);
      hapticLight();
    } catch {
      setTorchSupported(false);
    }
  };

  const captureLiveFrame = () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth < 64) return;
    hapticMedium();

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;
    if (mode !== 'selfie') {
      const targetRatio = 1.586; // ISO/IEC 7810 ID-1 (DNI peruano)
      const currentRatio = vw / vh;
      if (currentRatio < targetRatio) {
        sw = Math.round(vw * 0.94);
        sh = Math.min(vh, Math.round((sw / targetRatio) * 1.12));
        sx = Math.round((vw - sw) / 2);
        sy = Math.round((vh - sh) / 2);
      }
    }

    const maxEdge = 1280;
    const scale = Math.min(1, maxEdge / Math.max(sw, sh, 1));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    const out = document.createElement('canvas');
    out.width = dw;
    out.height = dh;
    const ctx = out.getContext('2d');
    if (!ctx) return;

    // El visor <video> se muestra en espejo por comodidad del usuario, pero el archivo enviado
    // al servidor NO debe ir invertido horizontalmente (requisito de verificación facial KYC).
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);

    const sampleW = 160;
    const sampleH = Math.max(80, Math.round((dh / dw) * sampleW));
    const sc = document.createElement('canvas');
    sc.width = sampleW;
    sc.height = sampleH;
    const sCtx = sc.getContext('2d');
    let metrics: KycQualityMetrics =
      liveQuality ?? { ok: true, code: 'OK', brightness: 128, sharpness: 110, glareRatio: 0, hint: 'Captura lista' };
    if (sCtx) {
      sCtx.drawImage(out, 0, 0, sampleW, sampleH);
      metrics = evaluateFramePixels(sCtx.getImageData(0, 0, sampleW, sampleH).data, sampleW, sampleH, mode);
    }

    const dataUrl = out.toDataURL('image/jpeg', 0.87);
    stopTracksOnly();
    setTorchOn(false);
    setCaptured({ dataUrl, metrics });
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusyFile(true);
    try {
      const processed = await compressAndCheckKycFile(file, mode, 1280);
      stopTracksOnly();
      setTorchOn(false);
      setCaptured({ dataUrl: processed.dataUrl, metrics: processed.metrics });
    } catch (err: any) {
      setCameraError(err?.message || 'No pudimos procesar la foto.');
    } finally {
      setBusyFile(false);
    }
  };

  const confirmCapture = () => {
    if (!captured) return;
    hapticSuccess();
    onCapture({ mode, dataUrl: captured.dataUrl, metrics: captured.metrics });
    handleClose();
  };

  const qualityOk = liveQuality?.ok !== false;

  return (
    <m.div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-label={title || meta.title}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[85] bg-[#040a18] text-white flex flex-col justify-between select-none"
      style={{
        paddingTop: 'calc(12px + env(safe-area-inset-top, 0px))',
        paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))'
      }}
    >
      {/* Barra superior Liquid Glass oscura */}
      <div className="px-4 flex items-center justify-between gap-2 z-20">
        <button
          type="button"
          onClick={() => {
            hapticLight();
            handleClose();
          }}
          aria-label="Cerrar escáner"
          className="w-10 h-10 rounded-full bg-white/12 backdrop-blur-xl border border-white/20 flex items-center justify-center cursor-pointer shrink-0"
        >
          <X size={19} />
        </button>

        <div className="min-w-0 text-center flex-1">
          <div className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-400/18 border border-emerald-300/35 text-[10px] font-black text-emerald-200">
            <ShieldCheck size={11} /> KYC Seguro · Ley 29733
          </div>
          <h2 className="text-sm font-black tracking-tight truncate mt-0.5">{title || meta.title}</h2>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {torchSupported && !captured && (
            <button
              type="button"
              onClick={() => void toggleTorch()}
              aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              className={`w-10 h-10 rounded-full backdrop-blur-xl border flex items-center justify-center cursor-pointer ${
                torchOn ? 'bg-amber-400 text-[#0b2545] border-amber-200' : 'bg-white/12 border-white/20 text-white'
              }`}
            >
              {torchOn ? <Flashlight size={18} /> : <FlashlightOff size={18} />}
            </button>
          )}
          {!captured && cameraState === 'ready' && (
            <button
              type="button"
              onClick={() => {
                hapticLight();
                setCameraState('starting');
                setFacing((f) => (f === 'environment' ? 'user' : 'environment'));
              }}
              aria-label="Cambiar cámara"
              className="w-10 h-10 rounded-full bg-white/12 backdrop-blur-xl border border-white/20 flex items-center justify-center cursor-pointer"
            >
              <RefreshCw size={17} />
            </button>
          )}
        </div>
      </div>

      {/* Zona central del visor / vista previa */}
      <div className="relative flex-1 min-h-0 mx-3 my-3 rounded-[28px] overflow-hidden bg-[#081226] border border-white/15 flex items-center justify-center">
        {captured ? (
          <div className="relative w-full h-full flex flex-col items-center justify-center p-3">
            <img
              src={captured.dataUrl}
              alt="Vista previa capturada"
              className={`max-w-full max-h-full object-contain rounded-2xl shadow-2xl border-2 ${
                captured.metrics.ok ? 'border-emerald-400/80' : 'border-amber-400/80'
              }`}
            />
            <div
              className={`mt-3 px-3.5 py-2 rounded-2xl text-xs font-bold flex items-center gap-2 backdrop-blur-xl border ${
                captured.metrics.ok
                  ? 'bg-emerald-500/20 border-emerald-300/40 text-emerald-100'
                  : 'bg-amber-500/20 border-amber-300/40 text-amber-100'
              }`}
            >
              {captured.metrics.ok ? (
                <CheckCircle2 size={15} className="text-emerald-300 shrink-0" />
              ) : (
                <AlertTriangle size={15} className="text-amber-300 shrink-0" />
              )}
              <span>{captured.metrics.hint}</span>
            </div>
          </div>
        ) : cameraState === 'fallback' ? (
          <div className="p-6 text-center space-y-4 max-w-xs">
            <div className="w-16 h-16 mx-auto rounded-3xl bg-white/10 border border-white/20 flex items-center justify-center text-blue-300">
              <Camera size={30} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-black text-white">{meta.subtitle}</p>
              <p className="text-xs text-blue-100/80 leading-relaxed">{cameraError || meta.tip}</p>
            </div>
            <button
              type="button"
              disabled={busyFile}
              onClick={() => fileInputRef.current?.click()}
              className="w-full py-3.5 px-5 rounded-full lg-btn-primary text-white text-sm font-black flex items-center justify-center gap-2 cursor-pointer"
            >
              <Camera size={17} />
              <span>{busyFile ? 'Procesando foto…' : 'Abrir cámara del teléfono'}</span>
            </button>
          </div>
        ) : (
          <>
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className={`w-full h-full object-cover ${facing === 'user' ? 'scale-x-[-1]' : ''}`}
            />

            {/* Overlay biométrico guía (ID-1 DNI o Óvalo Selfie) */}
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-5">
              {mode === 'selfie' ? (
                <div
                  className={`relative w-[68%] max-w-[260px] aspect-[3/4] rounded-[999px] border-2 transition-colors duration-200 ${
                    qualityOk
                      ? 'border-emerald-400 shadow-[0_0_0_9999px_rgba(4,10,24,0.56),0_0_26px_rgba(52,211,153,0.45)]'
                      : 'border-amber-300 shadow-[0_0_0_9999px_rgba(4,10,24,0.56),0_0_22px_rgba(251,191,36,0.38)]'
                  }`}
                />
              ) : (
                <div
                  className={`relative w-[92%] max-w-[360px] aspect-[1.586/1] rounded-[20px] border-2 transition-colors duration-200 overflow-hidden ${
                    qualityOk
                      ? 'border-emerald-400/90 shadow-[0_0_0_9999px_rgba(4,10,24,0.58),0_0_28px_rgba(52,211,153,0.42)]'
                      : 'border-amber-300/90 shadow-[0_0_0_9999px_rgba(4,10,24,0.58)]'
                  }`}
                >
                  <span className="absolute top-2 left-2 w-6 h-6 border-t-[3px] border-l-[3px] border-white rounded-tl-lg" />
                  <span className="absolute top-2 right-2 w-6 h-6 border-t-[3px] border-r-[3px] border-white rounded-tr-lg" />
                  <span className="absolute bottom-2 left-2 w-6 h-6 border-b-[3px] border-l-[3px] border-white rounded-bl-lg" />
                  <span className="absolute bottom-2 right-2 w-6 h-6 border-b-[3px] border-r-[3px] border-white rounded-br-lg" />
                  <div className="kuota-kyc-beam" />
                  {mode === 'dni_front' && (
                    <>
                      <div className="absolute top-[16%] right-[6%] w-[24%] h-[58%] rounded-lg border border-dashed border-white/55 bg-white/5 flex items-end justify-center pb-1">
                        <span className="text-[8px] font-black uppercase text-white/70">Foto</span>
                      </div>
                      <div className="absolute top-[16%] left-[7%] text-[9px] font-black tracking-wider text-white/75 uppercase">
                        REPÚBLICA DEL PERÚ · DNI
                      </div>
                    </>
                  )}
                </div>
              )}

              <div
                className={`mt-5 px-3.5 py-1.5 rounded-full backdrop-blur-xl border text-[11px] font-extrabold flex items-center gap-1.5 shadow-lg ${
                  liveQuality
                    ? liveQuality.ok
                      ? 'bg-emerald-500/25 border-emerald-300/45 text-emerald-100'
                      : 'bg-amber-500/25 border-amber-300/45 text-amber-100'
                    : 'bg-white/14 border-white/20 text-white'
                }`}
              >
                <Sparkles size={13} className="shrink-0" />
                <span>{liveQuality ? liveQuality.hint : meta.subtitle}</span>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Controles inferiores */}
      <div className="px-4 space-y-2.5 z-20 max-w-[480px] w-full mx-auto">
        {captured ? (
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                hapticLight();
                setCameraState('starting');
                setCaptured(null);
              }}
              className="flex-1 h-12 rounded-full bg-white/14 border border-white/25 text-white text-xs font-extrabold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <RotateCcw size={15} />
              <span>Repetir foto</span>
            </button>
            <button
              type="button"
              onClick={confirmCapture}
              className="flex-1 h-12 rounded-full bg-emerald-500 hover:bg-emerald-400 text-[#04140d] text-xs font-black flex items-center justify-center gap-1.5 shadow-lg shadow-emerald-500/30 cursor-pointer"
            >
              <CheckCircle2 size={16} />
              <span>Usar esta foto</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-[11px] text-center text-blue-100/80 leading-snug px-2">{meta.tip}</p>
            <div className="flex items-center justify-between gap-3 pt-1">
              <button
                type="button"
                disabled={busyFile}
                onClick={() => fileInputRef.current?.click()}
                className="h-11 px-3.5 rounded-full bg-white/12 border border-white/20 text-[11px] font-bold text-white flex items-center gap-1.5 cursor-pointer"
              >
                <ImageIcon size={15} />
                <span>{busyFile ? 'Cargando…' : 'Cámara / Galería'}</span>
              </button>

              {cameraState === 'ready' && (
                <button
                  type="button"
                  onClick={captureLiveFrame}
                  aria-label="Capturar foto ahora"
                  className="w-16 h-16 rounded-full bg-white p-1.5 shadow-[0_0_0_4px_rgba(255,255,255,0.28)] active:scale-92 transition cursor-pointer flex items-center justify-center"
                >
                  <span
                    className={`w-full h-full rounded-full border-2 border-[#0b2545] transition-colors ${
                      qualityOk ? 'bg-emerald-400' : 'bg-white'
                    }`}
                  />
                </button>
              )}

              <div className="w-[104px] text-right text-[10px] text-blue-200/75 font-semibold">
                Cifrado TLS 1.3
              </div>
            </div>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          capture={meta.defaultFacing}
          className="hidden"
          onChange={(e) => void handleFileSelected(e)}
        />
      </div>
    </m.div>
  );
};
