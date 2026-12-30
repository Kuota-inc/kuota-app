//! Extractor de embeddings faciales 1:1 comercialmente seguro:
//! - Principal: `fal/AuraFace-v1` (`glintr100.onnx`, licencia **Apache 2.0**, RGB `(px - 127.5)/128.0`, 512-d).
//! - Alternativa liviana: `SFace` (`face_recognition_sface_2021dec.onnx`, licencia **Apache 2.0**, BGR `0..255`, 128-d).
//! Ningún embedding se persiste en base de datos ni disco (Ley N.° 29733).

use image::RgbImage;
use kuota_core::domain::FaceMatchBand;
use ort::{environment::Environment, session::Session, value::Tensor};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedderKind {
    AuraFaceV1,
    SFace,
}

impl EmbedderKind {
    pub fn from_env_str(raw: &str) -> Self {
        match raw.trim().to_uppercase().as_str() {
            "SFACE" => Self::SFace,
            _ => Self::AuraFaceV1,
        }
    }

    pub fn default_thresholds(&self) -> (f32, f32) {
        match self {
            Self::AuraFaceV1 => (0.30, 0.45),
            Self::SFace => (0.28, 0.42),
        }
    }

    pub fn canonical_id(&self) -> &'static str {
        match self {
            Self::AuraFaceV1 => "auraface-v1-onnx-apache2",
            Self::SFace => "sface-2021dec-onnx-apache2",
        }
    }
}

/// Preprocesa un rostro alineado `112×112` a NCHW `[1, 3, 112, 112]` según el modelo activo.
pub fn preprocess_aligned_112(aligned: &RgbImage, kind: EmbedderKind) -> Vec<f32> {
    debug_assert_eq!(aligned.dimensions(), (112, 112));
    let plane = 112 * 112;
    let mut data = vec![0.0_f32; 3 * plane];
    for (idx, px) in aligned.pixels().enumerate() {
        let [r, g, b] = px.0;
        match kind {
            EmbedderKind::AuraFaceV1 => {
                // RGB normalizado: (pixel - 127.5) / 128.0
                data[idx] = (r as f32 - 127.5) / 128.0;
                data[plane + idx] = (g as f32 - 127.5) / 128.0;
                data[2 * plane + idx] = (b as f32 - 127.5) / 128.0;
            }
            EmbedderKind::SFace => {
                // OpenCV Zoo SFace: BGR 0..255 float32
                data[idx] = b as f32;
                data[plane + idx] = g as f32;
                data[2 * plane + idx] = r as f32;
            }
        }
    }
    data
}

pub fn l2_normalize(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt();
    if norm <= 1e-12 {
        return vec![0.0; v.len()];
    }
    v.iter().map(|x| (*x as f64 / norm) as f32).collect()
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return -1.0;
    }
    let dot: f64 = a
        .iter()
        .zip(b.iter())
        .map(|(x, y)| (*x as f64) * (*y as f64))
        .sum();
    dot.clamp(-1.0, 1.0) as f32
}

/// Política de bandas de decisión (zona de rechazo, zona gris y coincidencia alta).
pub fn classify_score(score: f32, threshold_low: f32, threshold_high: f32) -> FaceMatchBand {
    if score < threshold_low {
        FaceMatchBand::FailMismatch
    } else if score < threshold_high {
        FaceMatchBand::GrayZone
    } else {
        FaceMatchBand::PassMatch
    }
}

pub struct FaceEmbedder {
    session: Mutex<Session>,
    pub kind: EmbedderKind,
    pub model_id: String,
}

impl FaceEmbedder {
    pub fn from_file(
        env: &Environment,
        path: &Path,
        kind: EmbedderKind,
        intra_threads: usize,
    ) -> Result<Self, String> {
        let session = Session::builder(env)
            .map_err(|e| format!("ort embedder builder: {e}"))?
            .with_intra_threads(intra_threads.max(1))
            .map_err(|e| format!("ort embedder intra_threads: {e}"))?
            .commit_from_file(path)
            .map_err(|e| format!("Error cargando modelo facial {}: {e}", path.display()))?;
        Ok(Self {
            session: Mutex::new(session),
            kind,
            model_id: kind.canonical_id().to_string(),
        })
    }

    pub fn extract_normalized(&self, aligned_112: &RgbImage) -> Result<Vec<f32>, String> {
        let data = preprocess_aligned_112(aligned_112, self.kind);
        let input = Tensor::from_array(([1usize, 3, 112, 112], data))
            .map_err(|e| format!("Tensor embedder inválido: {e}"))?;
        let mut sess = self
            .session
            .lock()
            .map_err(|_| "Embedder mutex poisoned".to_string())?;
        let outputs = sess
            .run(ort::inputs![input])
            .map_err(|e| format!("Inferencia embedder falló: {e}"))?;
        let (_, slice) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Salida embedder inválida: {e}"))?;
        Ok(l2_normalize(slice))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_and_band_classification_behave_accurately() {
        let a = l2_normalize(&[3.0, 4.0, 0.0]);
        let b = l2_normalize(&[6.0, 8.0, 0.0]);
        let c = l2_normalize(&[0.0, 0.0, 5.0]);
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 1e-6);
        assert!(cosine_similarity(&a, &c).abs() < 1e-6);

        assert_eq!(classify_score(0.24, 0.30, 0.45), FaceMatchBand::FailMismatch);
        assert_eq!(classify_score(0.37, 0.30, 0.45), FaceMatchBand::GrayZone);
        assert_eq!(classify_score(0.52, 0.30, 0.45), FaceMatchBand::PassMatch);
    }
}
