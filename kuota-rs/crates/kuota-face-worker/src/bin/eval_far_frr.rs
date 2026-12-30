#![forbid(unsafe_code)]
//! CLI offline de calibración biométrica FAR / FRR / Zona Gris / ROC / EER con IC 95 % (Wilson).
//!
//! Modos de uso:
//! 1. Desde puntajes ya calculados (barrido rápido de umbrales sin fotos):
//!    `cargo run -p kuota-face-worker --bin eval_far_frr -- --scores-csv scores.csv --low 0.30 --high 0.45 --enforce-gates`
//!    Formato CSV: `pair_id,label,segment,score` (`label`: `genuine` | `impostor`).
//!
//! 2. Desde pares de imágenes locales (Fase 0 controlada bajo consentimiento escrito):
//!    `cargo run -p kuota-face-worker --bin eval_far_frr -- --pairs-csv pairs.csv --yunet models/face_detection_yunet_2023mar.onnx --embedder models/glintr100.onnx --ort-dylib /usr/local/lib/libonnxruntime.so --low 0.30 --high 0.45`
//!    Formato CSV: `pair_id,label,segment,dni_path,selfie_path`

use kuota_face_worker::{
    embedder::EmbedderKind,
    metrics::{build_calibration_report, LabeledScore},
    FaceCompareEngine, OrtFaceEngine,
};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process;

fn arg_val(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn parse_label(raw: &str) -> Option<bool> {
    match raw.trim().to_lowercase().as_str() {
        "genuine" | "same" | "1" | "true" => Some(true),
        "impostor" | "diff" | "0" | "false" => Some(false),
        _ => None,
    }
}

fn load_scores_csv(path: &PathBuf) -> Result<Vec<LabeledScore>, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("Error leyendo {}: {e}", path.display()))?;
    let mut out = Vec::new();
    for (i, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = trimmed.split(',').map(str::trim).collect();
        if cols.len() < 4 {
            continue;
        }
        if i == 0 && cols[0].eq_ignore_ascii_case("pair_id") {
            continue;
        }
        let Some(is_genuine) = parse_label(cols[1]) else {
            continue;
        };
        let Ok(score) = cols[3].parse::<f64>() else {
            continue;
        };
        out.push(LabeledScore {
            pair_id: cols[0].to_string(),
            is_genuine,
            segment: if cols[2].is_empty() { "default".into() } else { cols[2].to_string() },
            score,
        });
    }
    Ok(out)
}

fn run_pairs_csv(
    pairs_path: &PathBuf,
    engine: &OrtFaceEngine,
    low: f32,
    high: f32,
) -> Result<(Vec<LabeledScore>, usize), String> {
    let raw = fs::read_to_string(pairs_path)
        .map_err(|e| format!("Error leyendo {}: {e}", pairs_path.display()))?;
    let mut out = Vec::new();
    let mut quality_retries = 0usize;

    for (i, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = trimmed.split(',').map(str::trim).collect();
        if cols.len() < 5 {
            continue;
        }
        if i == 0 && cols[0].eq_ignore_ascii_case("pair_id") {
            continue;
        }
        let Some(is_genuine) = parse_label(cols[1]) else {
            continue;
        };
        let dni_bytes = fs::read(cols[3])
            .map_err(|e| format!("Error leyendo DNI {} ({}): {e}", cols[3], cols[0]))?;
        let selfie_bytes = fs::read(cols[4])
            .map_err(|e| format!("Error leyendo selfie {} ({}): {e}", cols[4], cols[0]))?;
        let res = engine.compare_raw(&dni_bytes, &selfie_bytes, low, high)?;
        if let Some(score) = res.cosine_score {
            out.push(LabeledScore {
                pair_id: cols[0].to_string(),
                is_genuine,
                segment: if cols[2].is_empty() { "default".into() } else { cols[2].to_string() },
                score: score as f64,
            });
        } else {
            quality_retries += 1;
        }
    }
    Ok((out, quality_retries))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 || has_flag(&args, "--help") || has_flag(&args, "-h") {
        eprintln!(
            "Uso:\n  eval_far_frr --scores-csv <archivo.csv> [--low 0.30] [--high 0.45] [--max-far 0.005] [--max-frr 0.03] [--max-gray 0.15] [--enforce-gates]\n  eval_far_frr --pairs-csv <pares.csv> --yunet <yunet.onnx> --embedder <auraface.onnx> [--ort-dylib <libonnxruntime.so>] [--kind AURAFACE_V1|SFACE] [--low 0.30] [--high 0.45] [--enforce-gates]"
        );
        process::exit(0);
    }

    let low: f64 = arg_val(&args, "--low")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.30);
    let high: f64 = arg_val(&args, "--high")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.45);
    let max_far: f64 = arg_val(&args, "--max-far")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.005);
    let max_frr: f64 = arg_val(&args, "--max-frr")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.03);
    let max_gray: f64 = arg_val(&args, "--max-gray")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.15);
    let enforce = has_flag(&args, "--enforce-gates");

    let (samples, retries) = if let Some(scores_csv) = arg_val(&args, "--scores-csv") {
        match load_scores_csv(&PathBuf::from(scores_csv)) {
            Ok(s) => (s, 0),
            Err(e) => {
                eprintln!("Error: {e}");
                process::exit(2);
            }
        }
    } else if let Some(pairs_csv) = arg_val(&args, "--pairs-csv") {
        let Some(yunet) = arg_val(&args, "--yunet") else {
            eprintln!("Falta --yunet <ruta.onnx>");
            process::exit(2);
        };
        let Some(embedder) = arg_val(&args, "--embedder") else {
            eprintln!("Falta --embedder <ruta.onnx>");
            process::exit(2);
        };
        let ort_dylib = arg_val(&args, "--ort-dylib").map(PathBuf::from);
        let kind = EmbedderKind::from_env_str(
            &arg_val(&args, "--kind").unwrap_or_else(|| "AURAFACE_V1".into()),
        );
        let engine = match OrtFaceEngine::load(
            ort_dylib.as_deref(),
            &PathBuf::from(yunet),
            &PathBuf::from(embedder),
            kind,
            2,
        ) {
            Ok(e) => e,
            Err(err) => {
                eprintln!("Error inicializando ONNX: {err}");
                process::exit(2);
            }
        };
        match run_pairs_csv(&PathBuf::from(pairs_csv), &engine, low as f32, high as f32) {
            Ok(r) => r,
            Err(err) => {
                eprintln!("Error evaluando pares: {err}");
                process::exit(2);
            }
        }
    } else {
        eprintln!("Debes especificar --scores-csv o --pairs-csv");
        process::exit(2);
    };

    let report = build_calibration_report(&samples, low, high, max_far, max_frr, max_gray);
    let out = serde_json::json!({
        "quality_retries_skipped": retries,
        "report": report
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap());

    if enforce && !report.gates_passed {
        eprintln!("GATES FAILED: {:?}", report.gate_failures);
        process::exit(1);
    }
}
