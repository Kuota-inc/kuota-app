use std::fs;
use std::process::Command;

#[test]
fn eval_far_frr_cli_passes_and_fails_gates_as_expected() {
    let bin = env!("CARGO_BIN_EXE_eval_far_frr");
    let dir = std::env::temp_dir().join(format!("kuota_eval_test_{}", std::process::id()));
    let _ = fs::create_dir_all(&dir);

    // 1. Muestra limpia que cumple FAR <= 0.5%, FRR duro <= 3%, zona gris <= 15%
    let good_csv = dir.join("good_scores.csv");
    let mut good_content = String::from("pair_id,label,segment,score\n");
    for i in 0..100 {
        let seg = if i % 2 == 0 { "dni_azul" } else { "dnie" };
        let sc = if i < 1 { 0.22 } else if i < 8 { 0.37 } else { 0.64 };
        good_content.push_str(&format!("g{i},genuine,{seg},{sc:.4}\n"));
    }
    for i in 0..500 {
        let seg = if i % 2 == 0 { "dni_azul" } else { "dnie" };
        let sc = if i < 1 { 0.49 } else if i < 12 { 0.34 } else { 0.11 };
        good_content.push_str(&format!("imp{i},impostor,{seg},{sc:.4}\n"));
    }
    fs::write(&good_csv, good_content).unwrap();

    let out_ok = Command::new(bin)
        .args([
            "--scores-csv",
            good_csv.to_str().unwrap(),
            "--low",
            "0.30",
            "--high",
            "0.45",
            "--enforce-gates",
        ])
        .output()
        .expect("ejecutar eval_far_frr");
    assert!(
        out_ok.status.success(),
        "debería pasar gates: stderr={}",
        String::from_utf8_lossy(&out_ok.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&out_ok.stdout).unwrap();
    assert_eq!(parsed["report"]["gates_passed"], true);
    assert_eq!(parsed["report"]["genuine_total"], 100);
    assert_eq!(parsed["report"]["impostor_total"], 500);

    // 2. Muestra degradada (FAR 20%) -> --enforce-gates debe salir con código != 0
    let bad_csv = dir.join("bad_scores.csv");
    let mut bad_content = String::from("pair_id,label,segment,score\n");
    for i in 0..50 {
        bad_content.push_str(&format!("g{i},genuine,dni_azul,0.60\n"));
    }
    for i in 0..50 {
        let sc = if i < 10 { 0.55 } else { 0.10 };
        bad_content.push_str(&format!("imp{i},impostor,dni_azul,{sc:.2}\n"));
    }
    fs::write(&bad_csv, bad_content).unwrap();

    let out_bad = Command::new(bin)
        .args([
            "--scores-csv",
            bad_csv.to_str().unwrap(),
            "--low",
            "0.30",
            "--high",
            "0.45",
            "--enforce-gates",
        ])
        .output()
        .expect("ejecutar eval_far_frr");
    assert!(!out_bad.status.success(), "debería fallar gates por FAR 20%");

    let _ = fs::remove_dir_all(&dir);
}
