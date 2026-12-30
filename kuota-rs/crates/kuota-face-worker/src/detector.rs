//! Detector facial YuNet (`face_detection_yunet_2023mar.onnx`, licencia MIT · OpenCV Zoo):
//! - Entrada `[1, 3, 640, 640]` float32 NCHW en orden BGR `0..255` sin normalizar.
//! - 12 tensores de salida sobre strides `{8, 16, 32}` (`cls_*`, `obj_*`, `bbox_*`, `kps_*`).
//! - Decodificación de 5 landmarks faciales + Supresión de No Máximos (NMS IoU 0.30).

use image::{imageops::FilterType, RgbImage};
use ort::{environment::Environment, session::Session, value::Tensor};
use std::path::Path;
use std::sync::Mutex;

pub const YUNET_INPUT_SIZE: u32 = 640;
pub const YUNET_STRIDES: [usize; 3] = [8, 16, 32];

#[derive(Debug, Clone)]
pub struct FaceDetection {
    /// `[x, y, width, height]` en coordenadas de la imagen original.
    pub bbox: [f32; 4],
    pub score: f32,
    /// 5 landmarks en coordenadas de la imagen original:
    /// `[ojo der., ojo izq., nariz, boca der., boca izq.]`.
    pub landmarks: [[f32; 2]; 5],
}

impl FaceDetection {
    pub fn min_side(&self) -> f32 {
        self.bbox[2].min(self.bbox[3])
    }

    pub fn area(&self) -> f32 {
        self.bbox[2].max(0.0) * self.bbox[3].max(0.0)
    }
}

/// Preprocesa una imagen RGB a tensor `[1, 3, 640, 640]` BGR float32 (0..255) y devuelve `(tensor_data, scale_x, scale_y)`.
pub fn preprocess_yunet_bgr(img: &RgbImage) -> (Vec<f32>, f32, f32) {
    let (orig_w, orig_h) = img.dimensions();
    let resized = image::imageops::resize(
        img,
        YUNET_INPUT_SIZE,
        YUNET_INPUT_SIZE,
        FilterType::Triangle,
    );
    let plane = (YUNET_INPUT_SIZE * YUNET_INPUT_SIZE) as usize;
    let mut data = vec![0.0_f32; 3 * plane];
    for (idx, px) in resized.pixels().enumerate() {
        let [r, g, b] = px.0;
        data[idx] = b as f32;
        data[plane + idx] = g as f32;
        data[2 * plane + idx] = r as f32;
    }
    let scale_x = orig_w as f32 / YUNET_INPUT_SIZE as f32;
    let scale_y = orig_h as f32 / YUNET_INPUT_SIZE as f32;
    (data, scale_x, scale_y)
}

/// Vista plana de las 4 salidas de un stride de YuNet.
pub struct YuNetStrideSlice<'a> {
    pub stride: usize,
    pub cls: &'a [f32],
    pub obj: &'a [f32],
    pub bbox: &'a [f32],
    pub kps: &'a [f32],
}

/// Decodifica los tensores multi-stride de YuNet, escala a coordenadas de la imagen original y aplica NMS.
pub fn decode_yunet_outputs(
    strides: &[YuNetStrideSlice<'_>],
    scale_x: f32,
    scale_y: f32,
    score_threshold: f32,
    nms_iou_threshold: f32,
) -> Vec<FaceDetection> {
    let mut candidates = Vec::new();
    for s in strides {
        let cols = (YUNET_INPUT_SIZE as usize) / s.stride;
        let rows = (YUNET_INPUT_SIZE as usize) / s.stride;
        let count = (rows * cols)
            .min(s.cls.len())
            .min(s.obj.len())
            .min(s.bbox.len() / 4)
            .min(s.kps.len() / 10);
        let sf = s.stride as f32;

        for idx in 0..count {
            let c_score = s.cls[idx].clamp(0.0, 1.0);
            let o_score = s.obj[idx].clamp(0.0, 1.0);
            let score = (c_score * o_score).sqrt();
            if score < score_threshold {
                continue;
            }
            let r = (idx / cols) as f32;
            let c = (idx % cols) as f32;

            let b = &s.bbox[idx * 4..idx * 4 + 4];
            let cx = (c + b[0]) * sf;
            let cy = (r + b[1]) * sf;
            let bw = b[2].clamp(-10.0, 10.0).exp() * sf;
            let bh = b[3].clamp(-10.0, 10.0).exp() * sf;
            let x = (cx - bw * 0.5).max(0.0) * scale_x;
            let y = (cy - bh * 0.5).max(0.0) * scale_y;
            let w = bw * scale_x;
            let h = bh * scale_y;

            let k = &s.kps[idx * 10..idx * 10 + 10];
            let mut landmarks = [[0.0_f32; 2]; 5];
            for p in 0..5 {
                landmarks[p] = [
                    (c + k[p * 2]) * sf * scale_x,
                    (r + k[p * 2 + 1]) * sf * scale_y,
                ];
            }

            candidates.push(FaceDetection {
                bbox: [x, y, w, h],
                score,
                landmarks,
            });
        }
    }
    nms(candidates, nms_iou_threshold)
}

pub fn bbox_iou(a: &[f32; 4], b: &[f32; 4]) -> f32 {
    let ax1 = a[0];
    let ay1 = a[1];
    let ax2 = a[0] + a[2].max(0.0);
    let ay2 = a[1] + a[3].max(0.0);

    let bx1 = b[0];
    let by1 = b[1];
    let bx2 = b[0] + b[2].max(0.0);
    let by2 = b[1] + b[3].max(0.0);

    let ix1 = ax1.max(bx1);
    let iy1 = ay1.max(by1);
    let ix2 = ax2.min(bx2);
    let iy2 = ay2.min(by2);
    let inter = (ix2 - ix1).max(0.0) * (iy2 - iy1).max(0.0);
    let union = a[2].max(0.0) * a[3].max(0.0) + b[2].max(0.0) * b[3].max(0.0) - inter;
    if union <= 1e-6 {
        0.0
    } else {
        inter / union
    }
}

pub fn nms(mut dets: Vec<FaceDetection>, iou_threshold: f32) -> Vec<FaceDetection> {
    dets.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<FaceDetection> = Vec::new();
    for cand in dets {
        if kept
            .iter()
            .all(|k| bbox_iou(&k.bbox, &cand.bbox) <= iou_threshold)
        {
            kept.push(cand);
        }
    }
    kept
}

pub struct YuNetDetector {
    session: Mutex<Session>,
    pub model_id: String,
    pub score_threshold: f32,
    pub nms_iou_threshold: f32,
}

impl YuNetDetector {
    pub fn from_file(env: &Environment, path: &Path, intra_threads: usize) -> Result<Self, String> {
        let session = Session::builder(env)
            .map_err(|e| format!("ort session builder: {e}"))?
            .with_intra_threads(intra_threads.max(1))
            .map_err(|e| format!("ort intra_threads: {e}"))?
            .commit_from_file(path)
            .map_err(|e| format!("Error cargando modelo YuNet {}: {e}", path.display()))?;
        let model_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("yunet-2023mar")
            .to_string();
        Ok(Self {
            session: Mutex::new(session),
            model_id,
            score_threshold: 0.60,
            nms_iou_threshold: 0.30,
        })
    }

    pub fn detect(&self, img: &RgbImage) -> Result<Vec<FaceDetection>, String> {
        let (data, scale_x, scale_y) = preprocess_yunet_bgr(img);
        let input = Tensor::from_array((
            [1usize, 3, YUNET_INPUT_SIZE as usize, YUNET_INPUT_SIZE as usize],
            data,
        ))
        .map_err(|e| format!("Tensor YuNet inválido: {e}"))?;

        let mut sess = self
            .session
            .lock()
            .map_err(|_| "YuNet mutex poisoned".to_string())?;
        let outputs = sess
            .run(ort::inputs!["input" => input])
            .map_err(|e| format!("Inferencia YuNet falló: {e}"))?;

        let extract = |name: &str| -> Result<Vec<f32>, String> {
            let val = outputs
                .get(name)
                .ok_or_else(|| format!("Falta salida ONNX '{name}' en YuNet"))?;
            let (_, slice) = val
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("Error extrayendo tensor '{name}': {e}"))?;
            Ok(slice.to_vec())
        };

        let cls_8 = extract("cls_8")?;
        let obj_8 = extract("obj_8")?;
        let bbox_8 = extract("bbox_8")?;
        let kps_8 = extract("kps_8")?;

        let cls_16 = extract("cls_16")?;
        let obj_16 = extract("obj_16")?;
        let bbox_16 = extract("bbox_16")?;
        let kps_16 = extract("kps_16")?;

        let cls_32 = extract("cls_32")?;
        let obj_32 = extract("obj_32")?;
        let bbox_32 = extract("bbox_32")?;
        let kps_32 = extract("kps_32")?;

        let slices = [
            YuNetStrideSlice {
                stride: 8,
                cls: &cls_8,
                obj: &obj_8,
                bbox: &bbox_8,
                kps: &kps_8,
            },
            YuNetStrideSlice {
                stride: 16,
                cls: &cls_16,
                obj: &obj_16,
                bbox: &bbox_16,
                kps: &kps_16,
            },
            YuNetStrideSlice {
                stride: 32,
                cls: &cls_32,
                obj: &obj_32,
                bbox: &bbox_32,
                kps: &kps_32,
            },
        ];

        Ok(decode_yunet_outputs(
            &slices,
            scale_x,
            scale_y,
            self.score_threshold,
            self.nms_iou_threshold,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_yunet_stride32_anchor_and_applies_nms() {
        let anchors = 20 * 20;
        let mut cls = vec![0.0_f32; anchors];
        let mut obj = vec![0.0_f32; anchors];
        let mut bbox = vec![0.0_f32; anchors * 4];
        let mut kps = vec![0.0_f32; anchors * 10];

        // Dos anchors vecinos sobre la misma cara -> NMS debe conservar solo el de mayor score
        let i1 = 10 * 20 + 10;
        cls[i1] = 0.90;
        obj[i1] = 0.90;
        bbox[i1 * 4..i1 * 4 + 4].copy_from_slice(&[0.5, 0.5, 1.2, 1.2]);
        kps[i1 * 10..i1 * 10 + 10]
            .copy_from_slice(&[0.2, 0.2, 0.8, 0.2, 0.5, 0.5, 0.3, 0.8, 0.7, 0.8]);

        let i2 = 10 * 20 + 11;
        cls[i2] = 0.75;
        obj[i2] = 0.80;
        bbox[i2 * 4..i2 * 4 + 4].copy_from_slice(&[-0.3, 0.5, 1.2, 1.2]);

        let slice = [YuNetStrideSlice {
            stride: 32,
            cls: &cls,
            obj: &obj,
            bbox: &bbox,
            kps: &kps,
        }];
        let dets = decode_yunet_outputs(&slice, 2.0, 2.0, 0.60, 0.30);
        assert_eq!(dets.len(), 1);
        assert!((dets[0].score - 0.90).abs() < 1e-4);
        assert!(dets[0].bbox[2] > 150.0);
    }
}
