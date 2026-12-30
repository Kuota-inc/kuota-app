//! Alineamiento facial afín 5-point (Umeyama 2D similarity transform) hacia 112×112
//! y compuertas determinísticas de calidad óptica/geométrica para DNI peruano y selfie.

use image::{Rgb, RgbImage};

/// Landmarks canónicos ArcFace / AuraFace / SFace para entrada 112×112:
/// [ojo derecho (izq. imagen), ojo izquierdo (der. imagen), nariz, comisura derecha, comisura izquierda].
pub const ARC_REF_112: [[f32; 2]; 5] = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
];

/// Transformación de similitud 2D (escala uniforme + rotación + traslación, det > 0):
/// x' = a*x - b*y + tx
/// y' = b*x + a*y + ty
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Similarity2D {
    pub a: f64,
    pub b: f64,
    pub tx: f64,
    pub ty: f64,
}

impl Similarity2D {
    pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        (
            self.a * x - self.b * y + self.tx,
            self.b * x + self.a * y + self.ty,
        )
    }

    pub fn apply_inverse(&self, u: f64, v: f64) -> Option<(f64, f64)> {
        let det = self.a * self.a + self.b * self.b;
        if det <= 1e-12 {
            return None;
        }
        let du = u - self.tx;
        let dv = v - self.ty;
        let inv = 1.0 / det;
        Some(((self.a * du + self.b * dv) * inv, (-self.b * du + self.a * dv) * inv))
    }

    pub fn scale(&self) -> f64 {
        (self.a * self.a + self.b * self.b).sqrt()
    }
}

/// Solución exacta cerrada de mínimos cuadrados (Umeyama 2D con orientación positiva)
/// para alinear 5 landmarks faciales origen hacia `dst` (`ARC_REF_112`).
pub fn estimate_similarity_transform(
    src: &[[f32; 2]; 5],
    dst: &[[f32; 2]; 5],
) -> Option<Similarity2D> {
    let n = 5.0_f64;
    let (mut mx_s, mut my_s, mut mx_d, mut my_d) = (0.0, 0.0, 0.0, 0.0);
    for i in 0..5 {
        mx_s += src[i][0] as f64;
        my_s += src[i][1] as f64;
        mx_d += dst[i][0] as f64;
        my_d += dst[i][1] as f64;
    }
    mx_s /= n;
    my_s /= n;
    mx_d /= n;
    my_d /= n;

    let (mut denom, mut num_a, mut num_b) = (0.0, 0.0, 0.0);
    for i in 0..5 {
        let sx = src[i][0] as f64 - mx_s;
        let sy = src[i][1] as f64 - my_s;
        let dx = dst[i][0] as f64 - mx_d;
        let dy = dst[i][1] as f64 - my_d;
        denom += sx * sx + sy * sy;
        num_a += sx * dx + sy * dy;
        num_b += sx * dy - sy * dx;
    }
    if denom <= 1e-9 {
        return None;
    }

    let a = num_a / denom;
    let b = num_b / denom;
    if a * a + b * b <= 1e-12 {
        return None;
    }
    let tx = mx_d - (a * mx_s - b * my_s);
    let ty = my_d - (b * mx_s + a * my_s);
    Some(Similarity2D { a, b, tx, ty })
}

/// Aplica muestreo bilineal con la inversa de `Similarity2D` para generar un recorte alineado `112×112` RGB.
pub fn warp_face_112x112(img: &RgbImage, landmarks: &[[f32; 2]; 5]) -> Option<RgbImage> {
    let tf = estimate_similarity_transform(landmarks, &ARC_REF_112)?;
    let (w, h) = img.dimensions();
    if w < 2 || h < 2 {
        return None;
    }
    let mut out = RgbImage::new(112, 112);
    let max_x = (w - 1) as f64;
    let max_y = (h - 1) as f64;

    for v in 0..112u32 {
        for u in 0..112u32 {
            let (sx, sy) = tf.apply_inverse(u as f64, v as f64)?;
            if sx < 0.0 || sy < 0.0 || sx > max_x || sy > max_y {
                out.put_pixel(u, v, Rgb([0, 0, 0]));
                continue;
            }
            let x0 = sx.floor() as u32;
            let y0 = sy.floor() as u32;
            let x1 = (x0 + 1).min(w - 1);
            let y1 = (y0 + 1).min(h - 1);
            let fx = sx - x0 as f64;
            let fy = sy - y0 as f64;

            let p00 = img.get_pixel(x0, y0).0;
            let p10 = img.get_pixel(x1, y0).0;
            let p01 = img.get_pixel(x0, y1).0;
            let p11 = img.get_pixel(x1, y1).0;

            let mut rgb = [0u8; 3];
            for c in 0..3 {
                let top = p00[c] as f64 * (1.0 - fx) + p10[c] as f64 * fx;
                let bot = p01[c] as f64 * (1.0 - fx) + p11[c] as f64 * fx;
                let val = (top * (1.0 - fy) + bot * fy).round().clamp(0.0, 255.0);
                rgb[c] = val as u8;
            }
            out.put_pixel(u, v, Rgb(rgb));
        }
    }
    Some(out)
}

/// Aproxima el ángulo de guiñada (yaw) en grados a partir de la asimetría nariz-ojos
/// para rechazar fotos de perfil extremo (`> 30°`) antes de extraer embeddings.
pub fn estimate_yaw_proxy_deg(landmarks: &[[f32; 2]; 5]) -> f32 {
    let right_eye = landmarks[0];
    let left_eye = landmarks[1];
    let nose = landmarks[2];
    let dx_eyes = left_eye[0] - right_eye[0];
    let dy_eyes = left_eye[1] - right_eye[1];
    let eye_dist = (dx_eyes * dx_eyes + dy_eyes * dy_eyes).sqrt();
    if eye_dist < 4.0 {
        return 90.0;
    }
    // Proyección de la nariz sobre el eje de los ojos (0.5 = perfectamente frontal)
    let nx = nose[0] - right_eye[0];
    let ny = nose[1] - right_eye[1];
    let proj = (nx * dx_eyes + ny * dy_eyes) / (eye_dist * eye_dist);
    let asym = (proj - 0.5).abs().min(1.0);
    // 0.0 -> 0°, 0.25 -> ~22.5°, 0.35 -> ~31.5°
    (asym * 90.0).min(90.0)
}

#[derive(Debug, Clone)]
pub struct ImageQualityReport {
    pub ok: bool,
    pub code: &'static str,
    pub brightness: f32,
    pub sharpness: f32,
    pub glare_ratio: f32,
    pub guidance: &'static str,
}

/// Evalúa brillo, reflejo (glare) y nitidez (varianza del Laplaciano) en la región central
/// con los mismos criterios calibrados en `frontend/src/lib/kycImageQuality.ts`.
pub fn evaluate_image_quality(img: &RgbImage, is_selfie: bool) -> ImageQualityReport {
    let (w, h) = img.dimensions();
    if w < 160 || h < 160 {
        return ImageQualityReport {
            ok: false,
            code: "LOW_RESOLUTION",
            brightness: 0.0,
            sharpness: 0.0,
            glare_ratio: 0.0,
            guidance: "Imagen demasiado pequeña. Acércate y vuelve a capturar.",
        };
    }

    // Re-muestreo uniforme a 160 px de ancho para varianza Laplaciana estable
    let sw = 160usize;
    let sh = ((h as f32 / w as f32) * sw as f32).round().max(80.0) as usize;
    let x0 = (sw as f32 * 0.15).floor() as usize;
    let x1 = (sw as f32 * 0.85).ceil() as usize;
    let y0 = (sh as f32 * 0.15).floor() as usize;
    let y1 = (sh as f32 * 0.85).ceil() as usize;
    let rw = (x1 - x0).max(1);
    let rh = (y1 - y0).max(1);
    let total = (rw * rh) as f32;

    let mut gray = vec![0.0_f32; rw * rh];
    let mut lum_sum = 0.0_f32;
    let mut bright = 0usize;

    for gy in 0..rh {
        let src_y = (((y0 + gy) as f32 / sh as f32) * (h - 1) as f32).round() as u32;
        for gx in 0..rw {
            let src_x = (((x0 + gx) as f32 / sw as f32) * (w - 1) as f32).round() as u32;
            let p = img.get_pixel(src_x.min(w - 1), src_y.min(h - 1)).0;
            let lum = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
            gray[gy * rw + gx] = lum;
            lum_sum += lum;
            if lum >= 246.0 {
                bright += 1;
            }
        }
    }

    let brightness = lum_sum / total;
    let glare_ratio = bright as f32 / total;

    let mut lap_sum = 0.0_f64;
    let mut lap_sq_sum = 0.0_f64;
    let mut lap_cnt = 0usize;
    if rw >= 3 && rh >= 3 {
        for y in 1..(rh - 1) {
            let row = y * rw;
            for x in 1..(rw - 1) {
                let c = row + x;
                let lap = (-4.0 * gray[c]
                    + gray[c - 1]
                    + gray[c + 1]
                    + gray[c - rw]
                    + gray[c + rw]) as f64;
                lap_sum += lap;
                lap_sq_sum += lap * lap;
                lap_cnt += 1;
            }
        }
    }
    let sharpness = if lap_cnt > 0 {
        let mean = lap_sum / lap_cnt as f64;
        ((lap_sq_sum / lap_cnt as f64) - mean * mean).max(0.0) as f32
    } else {
        0.0
    };

    if brightness < 44.0 {
        return ImageQualityReport {
            ok: false,
            code: "TOO_DARK",
            brightness,
            sharpness,
            glare_ratio,
            guidance: if is_selfie {
                "Selfie muy oscura: busca luz frente a tu rostro y repite la foto."
            } else {
                "DNI muy oscuro: enciende la linterna o busca mejor luz y repite la foto."
            },
        };
    }

    let max_glare = if is_selfie { 0.34 } else { 0.24 };
    if brightness > 235.0 || glare_ratio > max_glare {
        return ImageQualityReport {
            ok: false,
            code: "TOO_BRIGHT_GLARE",
            brightness,
            sharpness,
            glare_ratio,
            guidance: if is_selfie {
                "Demasiado brillo o contraluz en la selfie: evita luz fuerte detrás."
            } else {
                "Reflejo sobre el plástico del DNI: inclínalo levemente y repite la foto."
            },
        };
    }

    let min_sharpness = if is_selfie { 28.0 } else { 48.0 };
    if sharpness < min_sharpness {
        return ImageQualityReport {
            ok: false,
            code: "BLURRY",
            brightness,
            sharpness,
            glare_ratio,
            guidance: if is_selfie {
                "Selfie borrosa: mantén quieto el celular un instante y vuelve a intentar."
            } else {
                "DNI borroso: acércate un poco y enfoca la foto del documento."
            },
        };
    }

    ImageQualityReport {
        ok: true,
        code: "OK",
        brightness,
        sharpness,
        glare_ratio,
        guidance: "Calidad óptica verificada.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn umeyama_similarity_recovers_rotation_scale_translation() {
        let theta = 18.0_f64.to_radians();
        let scale = 2.35_f64;
        let tx = 140.0_f64;
        let ty = 85.0_f64;
        let mut src = [[0.0_f32; 2]; 5];
        for i in 0..5 {
            let x = ARC_REF_112[i][0] as f64;
            let y = ARC_REF_112[i][1] as f64;
            let sx = scale * (theta.cos() * x - theta.sin() * y) + tx;
            let sy = scale * (theta.sin() * x + theta.cos() * y) + ty;
            src[i] = [sx as f32, sy as f32];
        }

        let tf = estimate_similarity_transform(&src, &ARC_REF_112).expect("transform válida");
        assert!((tf.scale() - (1.0 / scale)).abs() < 1e-4);
        for i in 0..5 {
            let (rx, ry) = tf.apply(src[i][0] as f64, src[i][1] as f64);
            assert!((rx - ARC_REF_112[i][0] as f64).abs() < 1e-3);
            assert!((ry - ARC_REF_112[i][1] as f64).abs() < 1e-3);
        }
    }

    #[test]
    fn yaw_proxy_distinguishes_frontal_from_side_profile() {
        assert!(estimate_yaw_proxy_deg(&ARC_REF_112) < 5.0);
        let mut turned = ARC_REF_112;
        turned[2][0] = 72.0; // nariz casi pegada al ojo izquierdo -> perfil fuerte
        assert!(estimate_yaw_proxy_deg(&turned) > 35.0);
    }

    #[test]
    fn warp_face_produces_112x112_image() {
        let img = RgbImage::from_fn(320, 320, |x, y| {
            Rgb([(x % 255) as u8, (y % 255) as u8, 128])
        });
        let mut src = ARC_REF_112;
        for pt in &mut src {
            pt[0] += 80.0;
            pt[1] += 60.0;
        }
        let warped = warp_face_112x112(&img, &src).expect("warp OK");
        assert_eq!(warped.dimensions(), (112, 112));
    }
}
