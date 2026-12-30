//! Métricas estadísticas de evaluación biométrica: FAR, FRR, zona gris,
//! intervalos de confianza Wilson 95 %, EER, AUC ROC y desagregación por segmento.

use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct LabeledScore {
    pub pair_id: String,
    pub is_genuine: bool,
    pub segment: String,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RateWithCi {
    pub count: usize,
    pub total: usize,
    pub rate: f64,
    pub ci95_low: f64,
    pub ci95_high: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OperatingPointMetrics {
    pub threshold_low: f64,
    pub threshold_high: f64,
    pub far_pass: RateWithCi,
    pub far_not_rejected: RateWithCi,
    pub frr_hard: RateWithCi,
    pub frr_not_pass: RateWithCi,
    pub gray_zone_genuine: RateWithCi,
    pub gray_zone_impostor: RateWithCi,
}

#[derive(Debug, Clone, Serialize)]
pub struct CalibrationReport {
    pub genuine_total: usize,
    pub impostor_total: usize,
    pub auc_roc: f64,
    pub eer: f64,
    pub eer_threshold: f64,
    pub operating_point: OperatingPointMetrics,
    pub by_segment: BTreeMap<String, OperatingPointMetrics>,
    pub gates_passed: bool,
    pub gate_failures: Vec<String>,
}

/// Intervalo de confianza de Wilson al 95 % (`z = 1.959964`) para proporciones binomiales.
pub fn wilson_ci_95(successes: usize, total: usize) -> (f64, f64) {
    if total == 0 {
        return (0.0, 1.0);
    }
    let z = 1.959963984540054_f64;
    let z2 = z * z;
    let n = total as f64;
    let p = successes as f64 / n;
    let denom = 1.0 + z2 / n;
    let center = (p + z2 / (2.0 * n)) / denom;
    let margin = (z / denom) * ((p * (1.0 - p) / n) + (z2 / (4.0 * n * n))).sqrt();
    ((center - margin).clamp(0.0, 1.0), (center + margin).clamp(0.0, 1.0))
}

fn rate_ci(count: usize, total: usize) -> RateWithCi {
    let rate = if total == 0 { 0.0 } else { count as f64 / total as f64 };
    let (ci95_low, ci95_high) = wilson_ci_95(count, total);
    RateWithCi {
        count,
        total,
        rate,
        ci95_low,
        ci95_high,
    }
}

pub fn evaluate_operating_point(
    samples: &[LabeledScore],
    threshold_low: f64,
    threshold_high: f64,
) -> OperatingPointMetrics {
    let mut gen_total = 0usize;
    let mut imp_total = 0usize;
    let mut imp_pass = 0usize;
    let mut imp_gray = 0usize;
    let mut gen_hard_reject = 0usize;
    let mut gen_gray = 0usize;

    for s in samples {
        if s.is_genuine {
            gen_total += 1;
            if s.score < threshold_low {
                gen_hard_reject += 1;
            } else if s.score < threshold_high {
                gen_gray += 1;
            }
        } else {
            imp_total += 1;
            if s.score >= threshold_high {
                imp_pass += 1;
            } else if s.score >= threshold_low {
                imp_gray += 1;
            }
        }
    }

    OperatingPointMetrics {
        threshold_low,
        threshold_high,
        far_pass: rate_ci(imp_pass, imp_total),
        far_not_rejected: rate_ci(imp_pass + imp_gray, imp_total),
        frr_hard: rate_ci(gen_hard_reject, gen_total),
        frr_not_pass: rate_ci(gen_hard_reject + gen_gray, gen_total),
        gray_zone_genuine: rate_ci(gen_gray, gen_total),
        gray_zone_impostor: rate_ci(imp_gray, imp_total),
    }
}

/// Calcula AUC ROC (trapezoidal) y EER (Equal Error Rate) sobre el conjunto de puntajes.
pub fn compute_auc_and_eer(samples: &[LabeledScore]) -> (f64, f64, f64) {
    let genuine: Vec<f64> = samples.iter().filter(|s| s.is_genuine).map(|s| s.score).collect();
    let imp: Vec<f64> = samples.iter().filter(|s| !s.is_genuine).map(|s| s.score).collect();
    if genuine.is_empty() || imp.is_empty() {
        return (0.0, 1.0, 0.5);
    }

    // Barrido de 401 umbrales en [-1.0, 1.0] paso 0.005
    let mut roc_points: Vec<(f64, f64)> = Vec::with_capacity(401);
    let mut best_eer = 1.0_f64;
    let mut best_diff = f64::MAX;
    let mut best_thr = 0.45_f64;

    for step in 0..=400 {
        let thr = -1.0 + (step as f64) * 0.005;
        let far = imp.iter().filter(|&&x| x >= thr).count() as f64 / imp.len() as f64;
        let tpr = genuine.iter().filter(|&&x| x >= thr).count() as f64 / genuine.len() as f64;
        let frr = 1.0 - tpr;
        roc_points.push((far, tpr));
        let diff = (far - frr).abs();
        if diff < best_diff {
            best_diff = diff;
            best_eer = 0.5 * (far + frr);
            best_thr = thr;
        }
    }

    roc_points.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    let mut auc = 0.0_f64;
    for w in roc_points.windows(2) {
        let dx = w[1].0 - w[0].0;
        let avg_y = 0.5 * (w[0].1 + w[1].1);
        auc += dx * avg_y;
    }

    (auc.clamp(0.0, 1.0), best_eer, best_thr)
}

pub fn build_calibration_report(
    samples: &[LabeledScore],
    threshold_low: f64,
    threshold_high: f64,
    max_far: f64,
    max_frr_hard: f64,
    max_gray_zone: f64,
) -> CalibrationReport {
    let genuine_total = samples.iter().filter(|s| s.is_genuine).count();
    let impostor_total = samples.len() - genuine_total;
    let (auc_roc, eer, eer_threshold) = compute_auc_and_eer(samples);
    let operating_point = evaluate_operating_point(samples, threshold_low, threshold_high);

    let mut grouped: BTreeMap<String, Vec<LabeledScore>> = BTreeMap::new();
    for s in samples {
        grouped.entry(s.segment.clone()).or_default().push(s.clone());
    }
    let by_segment = grouped
        .into_iter()
        .map(|(seg, items)| {
            (
                seg,
                evaluate_operating_point(&items, threshold_low, threshold_high),
            )
        })
        .collect();

    let mut gate_failures = Vec::new();
    if operating_point.far_pass.rate > max_far {
        gate_failures.push(format!(
            "FAR ({:.3}%) excede el máximo permitido ({:.3}%)",
            operating_point.far_pass.rate * 100.0,
            max_far * 100.0
        ));
    }
    if operating_point.frr_hard.rate > max_frr_hard {
        gate_failures.push(format!(
            "FRR duro ({:.3}%) excede el máximo permitido ({:.3}%)",
            operating_point.frr_hard.rate * 100.0,
            max_frr_hard * 100.0
        ));
    }
    if operating_point.gray_zone_genuine.rate > max_gray_zone {
        gate_failures.push(format!(
            "Zona gris genuinos ({:.3}%) excede el máximo permitido ({:.3}%)",
            operating_point.gray_zone_genuine.rate * 100.0,
            max_gray_zone * 100.0
        ));
    }

    CalibrationReport {
        genuine_total,
        impostor_total,
        auc_roc,
        eer,
        eer_threshold,
        operating_point,
        by_segment,
        gates_passed: gate_failures.is_empty(),
        gate_failures,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calibration_report_computes_clean_far_frr_and_ci() {
        let mut samples = Vec::new();
        for i in 0..100 {
            samples.push(LabeledScore {
                pair_id: format!("g_{i}"),
                is_genuine: true,
                segment: if i % 2 == 0 { "dni_azul".into() } else { "dnie".into() },
                score: if i < 2 { 0.25 } else if i < 10 { 0.38 } else { 0.62 },
            });
        }
        for i in 0..1000 {
            samples.push(LabeledScore {
                pair_id: format!("i_{i}"),
                is_genuine: false,
                segment: if i % 2 == 0 { "dni_azul".into() } else { "dnie".into() },
                score: if i < 2 { 0.48 } else if i < 20 { 0.33 } else { 0.12 },
            });
        }
        let rep = build_calibration_report(&samples, 0.30, 0.45, 0.005, 0.03, 0.15);
        assert!(rep.gates_passed, "failures: {:?}", rep.gate_failures);
        assert!(rep.auc_roc > 0.99);
        assert_eq!(rep.operating_point.far_pass.count, 2);
        assert_eq!(rep.operating_point.frr_hard.count, 2);
        assert_eq!(rep.operating_point.gray_zone_genuine.count, 8);
        assert!(rep.operating_point.far_pass.ci95_high < 0.008);
        assert_eq!(rep.by_segment.len(), 2);
    }
}
