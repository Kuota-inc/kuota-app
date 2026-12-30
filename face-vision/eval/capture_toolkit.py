"""Herramienta local de preparación y auditoría de muestra peruana consentida (Fases 1 y 2).

Reglas de seguridad y cumplimiento (Ley N.° 29733 + Regla 19.11):
- Jamás permite imágenes ni manifiestos ubicados dentro de un repositorio Git (`.git`).
- Verifica consent_id obligatorio por titular, formato real por magic bytes y tope 2.5 MB.
- Construye pares genuinos + impostores deterministas estratificados listos para `eval/benchmark_kyc.py`.
- Reporta honestamente si la muestra alcanza los mínimos estadísticos (>= 300 genuinos, >= 1,000 impostores;
  y advierte que certificar FAR <= 0.1 % al 95 % requiere >= 2,996 / 3,689 impostores independientes).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import random
import sys
from collections import Counter
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from app.security import MAX_IMAGE_BYTES, detect_image_magic  # noqa: E402

REQUIRED_STRATA_FIELDS = ("document_type", "glasses", "age_band", "sex", "skin_tone", "quality_bucket")
MIN_GENUINE_PAIRS = 300
MIN_IMPOSTOR_PAIRS = 1000
CERTIFY_FAR_01PCT_IMPOSTORS = 3689


def is_inside_git_repo(path: Path) -> bool:
    """Devuelve True si `path` está dentro de un árbol con carpeta o archivo `.git`."""
    cur = path.resolve()
    if cur.is_file():
        cur = cur.parent
    for candidate in (cur, *cur.parents):
        if (candidate / ".git").exists():
            return True
    return False


def validate_image_file(path: Path, *, allow_inside_git: bool = False) -> tuple[bool, str]:
    if not allow_inside_git and is_inside_git_repo(path):
        return False, "PROHIBIDO: imagen ubicada dentro de un repositorio Git (viola Ley 29733 y Regla 19.11)"
    if not path.is_file():
        return False, f"Archivo no encontrado: {path}"
    size = path.stat().st_size
    if size == 0 or size > MAX_IMAGE_BYTES:
        return False, f"Tamaño inválido ({size} bytes; tope {MAX_IMAGE_BYTES})"
    raw = path.read_bytes()
    mime = detect_image_magic(raw)
    if mime is None:
        return False, "Formato no soportado según magic bytes (solo JPEG/PNG/WebP reales)"
    return True, mime


def build_consented_manifest(
    subjects_csv: Path,
    out_manifest: Path,
    *,
    impostors_per_subject: int = 4,
    seed: int = 202604,
    allow_inside_git: bool = False,
) -> dict[str, Any]:
    """Construye manifiesto de pares genuinos e impostores a partir de tabla de sujetos consentidos."""
    if not allow_inside_git and (is_inside_git_repo(subjects_csv) or is_inside_git_repo(out_manifest)):
        raise ValueError("Ni el CSV de sujetos ni el manifiesto de salida pueden ubicarse dentro de Git.")

    subjects: list[dict[str, str]] = []
    errors: list[str] = []

    with subjects_csv.open("r", encoding="utf-8-sig", newline="") as f:
        for idx, row in enumerate(csv.DictReader(f), start=2):
            sid = (row.get("subject_id") or "").strip()
            consent_id = (row.get("consent_id") or "").strip()
            doc_p = Path((row.get("doc_image_path") or "").strip())
            selfie_p = Path((row.get("selfie_image_path") or "").strip())
            if not sid or not consent_id:
                errors.append(f"Fila {idx}: subject_id y consent_id son obligatorios (Ley 29733).")
                continue
            ok_doc, msg_doc = validate_image_file(doc_p, allow_inside_git=allow_inside_git)
            ok_self, msg_self = validate_image_file(selfie_p, allow_inside_git=allow_inside_git)
            if not ok_doc:
                errors.append(f"Fila {idx} ({sid} doc): {msg_doc}")
                continue
            if not ok_self:
                errors.append(f"Fila {idx} ({sid} selfie): {msg_self}")
                continue
            subjects.append({k: (v or "").strip() for k, v in row.items()})

    if errors:
        raise ValueError("Validación fallida:\n- " + "\n- ".join(errors[:20]))
    if len(subjects) < 2:
        raise ValueError("Se requieren al menos 2 sujetos consentidos para construir pares genuinos e impostores.")

    rng = random.Random(seed)
    pairs: list[dict[str, Any]] = []
    pair_idx = 0

    for s in subjects:
        pair_idx += 1
        pairs.append(
            {
                "pair_id": f"gen_{pair_idx:05d}",
                "subject_id_doc": s["subject_id"],
                "subject_id_selfie": s["subject_id"],
                "doc_image_path": s["doc_image_path"],
                "selfie_image_path": s["selfie_image_path"],
                "is_same_person": 1,
                "reference_type": (s.get("reference_type") or "DNI_CARD").upper(),
                "didit_face_match_score": s.get("didit_face_match_score", ""),
                "didit_face_match_status": s.get("didit_face_match_status", ""),
                **{k: s.get(k, "") for k in REQUIRED_STRATA_FIELDS},
            }
        )

    for i, s_doc in enumerate(subjects):
        others = [s for j, s in enumerate(subjects) if j != i]
        # Preferir impostores difíciles del mismo sexo/tramo etario cuando existan
        hard = [o for o in others if o.get("sex") and o.get("sex") == s_doc.get("sex")]
        pool = hard if len(hard) >= impostors_per_subject else others
        chosen = rng.sample(pool, k=min(impostors_per_subject, len(pool)))
        for s_imp in chosen:
            pair_idx += 1
            pairs.append(
                {
                    "pair_id": f"imp_{pair_idx:05d}",
                    "subject_id_doc": s_doc["subject_id"],
                    "subject_id_selfie": s_imp["subject_id"],
                    "doc_image_path": s_doc["doc_image_path"],
                    "selfie_image_path": s_imp["selfie_image_path"],
                    "is_same_person": 0,
                    "reference_type": (s_doc.get("reference_type") or "DNI_CARD").upper(),
                    "didit_face_match_score": "",
                    "didit_face_match_status": "",
                    **{k: s_doc.get(k, "") for k in REQUIRED_STRATA_FIELDS},
                }
            )

    fieldnames = [
        "pair_id",
        "subject_id_doc",
        "subject_id_selfie",
        "doc_image_path",
        "selfie_image_path",
        "is_same_person",
        "reference_type",
        "didit_face_match_score",
        "didit_face_match_status",
        *REQUIRED_STRATA_FIELDS,
    ]
    out_manifest.parent.mkdir(parents=True, exist_ok=True)
    with out_manifest.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(pairs)

    return audit_manifest(out_manifest, allow_inside_git=allow_inside_git)


def audit_manifest(manifest_path: Path, *, allow_inside_git: bool = False) -> dict[str, Any]:
    """Audita cobertura estadística, estratificación, didit_score y ausencia de fuga hacia Git."""
    if not allow_inside_git and is_inside_git_repo(manifest_path):
        raise ValueError("El manifiesto no puede estar ubicado dentro de un repositorio Git.")

    genuine = 0
    impostor = 0
    didit_scored = 0
    subjects_seen: set[str] = set()
    strata_counts: dict[str, Counter[str]] = {k: Counter() for k in REQUIRED_STRATA_FIELDS}
    file_errors = 0

    with manifest_path.open("r", encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            same = str(row.get("is_same_person", "")).strip().lower() in ("1", "true", "yes", "si", "genuine")
            if same:
                genuine += 1
            else:
                impostor += 1
            subjects_seen.add(str(row.get("subject_id_doc", "")))
            subjects_seen.add(str(row.get("subject_id_selfie", "")))
            if str(row.get("didit_face_match_score", "")).strip():
                didit_scored += 1
            for k in REQUIRED_STRATA_FIELDS:
                v = str(row.get(k, "")).strip()
                if v:
                    strata_counts[k][v] += 1
            for col in ("doc_image_path", "selfie_image_path"):
                ok, _ = validate_image_file(Path(str(row.get(col, ""))), allow_inside_git=allow_inside_git)
                if not ok:
                    file_errors += 1

    warnings: list[str] = []
    if genuine < MIN_GENUINE_PAIRS:
        warnings.append(f"Pares genuinos insuficientes ({genuine} < {MIN_GENUINE_PAIRS} mínimo).")
    if impostor < MIN_IMPOSTOR_PAIRS:
        warnings.append(f"Pares impostores insuficientes ({impostor} < {MIN_IMPOSTOR_PAIRS} mínimo).")
    if impostor < CERTIFY_FAR_01PCT_IMPOSTORS:
        warnings.append(
            f"Con {impostor} impostores no alcanza para certificar FAR <= 0.1 % al 95 % bilateral "
            f"(se requieren >= {CERTIFY_FAR_01PCT_IMPOSTORS} impostores independientes)."
        )
    if didit_scored == 0:
        warnings.append("Sin puntajes de Didit (`didit_face_match_score`); la puerta de Fase 2 quedará pendiente.")
    if file_errors > 0:
        warnings.append(f"{file_errors} referencias de imagen fallaron validación de existencia/formato/Git.")

    sha256_manifest = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    return {
        "manifest_sha256": sha256_manifest,
        "unique_subjects": len([s for s in subjects_seen if s]),
        "genuine_pairs": genuine,
        "impostor_pairs": impostor,
        "didit_scored_pairs": didit_scored,
        "file_errors": file_errors,
        "strata": {k: dict(v) for k, v in strata_counts.items()},
        "meets_phase1_minimum": genuine >= MIN_GENUINE_PAIRS and impostor >= MIN_IMPOSTOR_PAIRS and file_errors == 0,
        "meets_phase2_didit_ready": didit_scored >= MIN_GENUINE_PAIRS,
        "warnings": warnings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Toolkit local de muestra consentida KYC (fuera de Git)")
    parser.add_argument("--build-manifest", action="store_true", help="Construye manifiesto de pares desde CSV de sujetos")
    parser.add_argument("--subjects-csv", type=Path, help="Ruta externa al CSV de sujetos consentidos")
    parser.add_argument("--out", type=Path, help="Ruta externa de salida del manifiesto de pares")
    parser.add_argument("--impostors-per-subject", type=int, default=4)
    parser.add_argument("--validate-manifest", type=Path, help="Audita un manifiesto existente")
    args = parser.parse_args()

    if args.build_manifest:
        if not args.subjects_csv or not args.out:
            parser.error("--build-manifest requiere --subjects-csv y --out")
        report = build_consented_manifest(
            args.subjects_csv,
            args.out,
            impostors_per_subject=args.impostors_per_subject,
        )
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if report["file_errors"] == 0 else 2

    if args.validate_manifest:
        report = audit_manifest(args.validate_manifest)
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if report["file_errors"] == 0 else 2

    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
