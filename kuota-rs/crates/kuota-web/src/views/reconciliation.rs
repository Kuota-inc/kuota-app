use crate::api;
use kuota_core::{
    domain::{ReconciliationOverview, VoucherRecord},
    format_soles,
    reconciliation::parse_voucher_text,
};
use leptos::prelude::*;

#[component]
pub fn ReconciliationPanel(
    token: String,
    on_toast: Callback<String>,
) -> impl IntoView {
    let (overview, set_overview) = signal::<Option<ReconciliationOverview>>(None);
    let (voucher_text, set_voucher_text) = signal(
        "Transferencia BCP S/ 175.00 Nro. operación: BCP-884422 Pagador: Pedro Castillo".to_string(),
    );
    let (bank_name, set_bank_name) = signal("BCP".to_string());
    let (csv_text, set_csv_text) = signal(
        "Fecha;Descripcion;Monto;Operacion;Pagador\n2026-12-22;Abono cuenta corriente;S/ 175.00;BCP-884422;Pedro Castillo\n2026-12-22;Abono Yape QR;S/ 89.00;OP-778899;Luis Vargas".to_string(),
    );

    let tok_load = token.clone();
    let reload = Callback::new(move |_: ()| {
        let t = tok_load.clone();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(ov) = api::get_json::<ReconciliationOverview>(
                "/api/v1/merchants/me/reconciliation/overview",
                Some(&t),
            )
            .await
            {
                set_overview.set(Some(ov));
            }
        });
    });

    Effect::new(move |_| {
        reload.run(());
    });

    let tok_v = token.clone();
    let submit_voucher = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_v.clone();
        let raw = voucher_text.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, VoucherRecord>(
                "/api/v1/merchants/me/reconciliation/vouchers",
                Some(&t),
                &serde_json::json!({ "raw_text": raw, "source": "WHATSAPP_UI" }),
            )
            .await
            {
                Ok(v) => {
                    on_toast.run(format!(
                        "Voucher {} registrado · Estado: {}",
                        format_soles(v.amount_cents),
                        v.status
                    ));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_csv = token.clone();
    let submit_csv = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_csv.clone();
        let b = bank_name.get_untracked();
        let c = csv_text.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/merchants/me/reconciliation/statements/import",
                Some(&t),
                &serde_json::json!({ "bank_name": b, "csv_text": c }),
            )
            .await
            {
                Ok(v) => {
                    let imp = v["imported"].as_u64().unwrap_or(0);
                    let rec = v["auto_reconciled"].as_u64().unwrap_or(0);
                    on_toast.run(format!("CSV importado: {imp} abonos · {rec} conciliados al instante."));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_run = token.clone();
    let run_match = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_run.clone();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/merchants/me/reconciliation/run",
                Some(&t),
                &serde_json::json!({}),
            )
            .await
            {
                Ok(v) => {
                    let n = v["newly_reconciled"].as_u64().unwrap_or(0);
                    on_toast.run(format!("Motor de cruce ejecutado: {n} nuevos conciliados."));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let live_preview = Memo::new(move |_| parse_voucher_text(&voucher_text.get()));
    let tok_act = token.clone();

    view! {
        <div class="stack">
            <section class="card-hero">
                <div class="row-between">
                    <span class="hero-muted">"CONCILIACIÓN BANCARIA EN TIEMPO REAL"</span>
                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |ev| run_match.run(ev)>
                        "Ejecutar cruce ahora"
                    </button>
                </div>
                <div class="grid-3" style="margin-top:14px;">
                    <div class="kpi-sub">
                        <small>"Conciliados"</small>
                        <strong class="tnum">
                            {move || overview.get().map(|o| format!("{} ({})", o.reconciled_count, format_soles(o.reconciled_cents))).unwrap_or_else(|| "0".into())}
                        </strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Pendientes / Revisión"</small>
                        <strong class="tnum">
                            {move || overview.get().map(|o| format!("{} ({})", o.unmatched_count + o.review_count, format_soles(o.unmatched_cents))).unwrap_or_else(|| "0".into())}
                        </strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Alertas duplicados SHA-256"</small>
                        <strong class="tnum">
                            {move || overview.get().map(|o| format!("{} alertas · {} filas CSV", o.duplicate_suspect_count, o.bank_entries_count)).unwrap_or_else(|| "0".into())}
                        </strong>
                    </div>
                </div>
            </section>

            <div class="grid-2">
                <div class="stack">
                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Registrar voucher WhatsApp / OCR"</h3>
                        <div class="row">
                            <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                set_voucher_text.set("Transferencia BCP S/ 175.00 Nro. operación: BCP-884422 Pagador: Pedro Castillo".into());
                            }>"BCP S/ 175"</button>
                            <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                set_voucher_text.set("Comprobante Yape S/ 129.00 · Cód. seguridad: 482 · Pagador: Carlos Mendoza".into());
                            }>"Yape duplicado S/ 129"</button>
                        </div>
                        <div class="field">
                            <label>"Texto o OCR del comprobante"</label>
                            <textarea class="textarea" prop:value=move || voucher_text.get() on:input=move |ev| set_voucher_text.set(event_target_value(&ev)) />
                        </div>
                        <div class="card-soft" style="font-size:12.5px;">
                            <strong>"Parser local Rust WASM: "</strong>
                            {move || match live_preview.get() {
                                Some(p) => format!(
                                    "{} · {} · Ref: {} · Confianza {}%",
                                    p.channel,
                                    format_soles(p.amount_cents),
                                    p.operation_ref.or(p.security_code).unwrap_or_else(|| "—".into()),
                                    p.confidence
                                ),
                                None => "Sin monto detectado todavía (incluye S/ XX.XX)".into(),
                            }}
                        </div>
                        <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| submit_voucher.run(ev)>
                            "Validar y cruzar voucher →"
                        </button>
                    </section>

                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Importar estado de cuenta CSV"</h3>
                        <div class="field">
                            <label>"Banco / Billetera"</label>
                            <select class="input" on:change=move |ev| set_bank_name.set(event_target_value(&ev))>
                                <option value="BCP" selected=true>"BCP"</option>
                                <option value="BBVA">"BBVA"</option>
                                <option value="INTERBANK">"Interbank"</option>
                                <option value="SCOTIABANK">"Scotiabank"</option>
                                <option value="YAPE">"Yape Empresas"</option>
                                <option value="PLIN">"Plin"</option>
                            </select>
                        </div>
                        <div class="field">
                            <label>"CSV bancario (coma o punto y coma)"</label>
                            <textarea class="textarea" prop:value=move || csv_text.get() on:input=move |ev| set_csv_text.set(event_target_value(&ev)) />
                        </div>
                        <button type="button" class="btn btn-ok btn-lg" on:click=move |ev| submit_csv.run(ev)>
                            "Importar abonos y auto-conciliar →"
                        </button>
                    </section>
                </div>

                <section class="card stack">
                    <h3 style="margin:0;font-size:17px;">"Bandeja de comprobantes"</h3>
                    <div class="stack" style="gap:10px;">
                        {move || {
                            let vouchers = overview.get().map(|o| o.vouchers).unwrap_or_default();
                            vouchers.into_iter().map(|v| {
                                let vid_a = v.id.clone();
                                let vid_r = v.id.clone();
                                let t_a = tok_act.clone();
                                let t_r = tok_act.clone();
                                let badge_cls = match v.status.as_str() {
                                    "RECONCILED" => "badge b-ok",
                                    "DUPLICATE_SUSPECT" | "REJECTED" => "badge b-bad",
                                    "REVIEW_REQUIRED" => "badge b-warn",
                                    _ => "badge b-brand",
                                };
                                let can_act = matches!(v.status.as_str(), "UNMATCHED" | "REVIEW_REQUIRED" | "DUPLICATE_SUSPECT");
                                view! {
                                    <div class="list-item" style="align-items:flex-start;flex-direction:column;gap:8px;">
                                        <div class="row-between" style="width:100%;">
                                            <div>
                                                <strong class="tnum" style="color:#1A3BB0;font-size:16px;">
                                                    {format_soles(v.amount_cents)}
                                                </strong>
                                                <span class="muted" style="margin-left:8px;font-size:12.5px;">
                                                    {format!("{} · {}", v.channel, v.payer_name.clone().unwrap_or_else(|| "Sin pagador".into()))}
                                                </span>
                                            </div>
                                            <span class=badge_cls>{v.status.clone()}</span>
                                        </div>
                                        <div class="muted" style="font-size:12px;">
                                            {format!(
                                                "Score {}% · Ref: {} · Motivo: {}",
                                                v.confidence_score,
                                                v.operation_ref.or(v.security_code).unwrap_or_else(|| "—".into()),
                                                v.match_reason.unwrap_or_else(|| "Esperando abono bancario".into())
                                            )}
                                        </div>
                                        {can_act.then(|| view! {
                                            <div class="row">
                                                <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                    let tok = t_a.clone();
                                                    let id = vid_a.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, VoucherRecord>(
                                                            &format!("/api/v1/merchants/me/reconciliation/vouchers/{id}/approve"),
                                                            Some(&tok),
                                                            &serde_json::json!({}),
                                                        ).await.is_ok() {
                                                            on_toast.run("Voucher aprobado manualmente.".into());
                                                            reload.run(());
                                                        }
                                                    });
                                                }>"Aprobar"</button>
                                                <button type="button" class="btn btn-danger btn-sm" on:click=move |_| {
                                                    let tok = t_r.clone();
                                                    let id = vid_r.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, VoucherRecord>(
                                                            &format!("/api/v1/merchants/me/reconciliation/vouchers/{id}/reject"),
                                                            Some(&tok),
                                                            &serde_json::json!({ "reason": "Rechazado por comercio" }),
                                                        ).await.is_ok() {
                                                            on_toast.run("Voucher rechazado.".into());
                                                            reload.run(());
                                                        }
                                                    });
                                                }>"Rechazar"</button>
                                            </div>
                                        })}
                                    </div>
                                }
                            }).collect_view()
                        }}
                    </div>
                </section>
            </div>
        </div>
    }
}
