use crate::api;
use kuota_core::{
    domain::{ComplaintRecord, OfficeMerchantRow, OfficeOverview},
    format_soles,
};
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct MerchantsResp {
    items: Vec<OfficeMerchantRow>,
}

#[derive(Debug, Clone, Deserialize)]
struct ComplaintsResp {
    items: Vec<ComplaintRecord>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct FaceBandCounts {
    #[serde(rename = "PASS_MATCH", default)]
    pass_match: usize,
    #[serde(rename = "GRAY_ZONE", default)]
    gray_zone: usize,
    #[serde(rename = "FAIL_MISMATCH", default)]
    fail_mismatch: usize,
    #[serde(rename = "RETRY_CAPTURE", default)]
    retry_capture: usize,
    #[serde(rename = "WORKER_ERROR", default)]
    worker_error: usize,
}

#[derive(Debug, Clone, Deserialize)]
struct FaceMetricsResp {
    mode: String,
    worker_configured: bool,
    threshold_low: f64,
    threshold_high: f64,
    retention_days: u32,
    biometric_images_stored: bool,
    biometric_templates_stored: bool,
    total_evaluations: usize,
    counts_by_band: FaceBandCounts,
    gray_zone_pct: f64,
    avg_latency_ms: u32,
    p95_latency_ms: u32,
}

#[component]
pub fn OfficeSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (overview, set_overview) = signal::<Option<OfficeOverview>>(None);
    let (merchants, set_merchants) = signal::<Vec<OfficeMerchantRow>>(vec![]);
    let (complaints, set_complaints) = signal::<Vec<ComplaintRecord>>(vec![]);
    let (face_metrics, set_face_metrics) = signal::<Option<FaceMetricsResp>>(None);
    let (face_metrics_err, set_face_metrics_err) = signal::<Option<String>>(None);
    let (admin_token, set_admin_token) = signal::<String>(api::load_admin_token().unwrap_or_default());

    let reload = Callback::new(move |_: ()| {
        let admin_tok = admin_token.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(ov) = api::get_json::<OfficeOverview>("/api/v1/office/overview", None).await {
                set_overview.set(Some(ov));
            }
            if let Ok(m) = api::get_json::<MerchantsResp>("/api/v1/office/merchants", None).await {
                set_merchants.set(m.items);
            }
            if let Ok(c) = api::get_json::<ComplaintsResp>("/api/v1/public/complaints", None).await {
                set_complaints.set(c.items);
            }
            let admin_opt = if admin_tok.trim().is_empty() {
                None
            } else {
                Some(admin_tok.as_str())
            };
            match api::get_json_admin::<FaceMetricsResp>("/api/v1/office/kyc/face-metrics", None, admin_opt).await {
                Ok(fm) => {
                    set_face_metrics.set(Some(fm));
                    set_face_metrics_err.set(None);
                }
                Err(err) => {
                    set_face_metrics.set(None);
                    set_face_metrics_err.set(Some(err));
                }
            }
        });
    });

    Effect::new(move |_| reload.run(()));

    view! {
        <div class="stack">
            <section class="card-hero">
                <div class="row-between">
                    <span class="hero-muted">"KUOTA OFFICE · BACKOFFICE OPERATIVO & CUMPLIMIENTO EN RUST"</span>
                    <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;">
                        {move || format!("Go-Live {}%", overview.get().map(|o| o.readiness_score_pct).unwrap_or(0))}
                    </span>
                </div>
                <div class="grid-3" style="margin-top:14px;">
                    <div class="kpi-sub">
                        <small>"MRR Suscripciones"</small>
                        <strong class="tnum">{move || format_soles(overview.get().map(|o| o.mrr_cents).unwrap_or(0))}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"GMV Validado Hoy"</small>
                        <strong class="tnum">{move || format_soles(overview.get().map(|o| o.gmv_today_cents).unwrap_or(0))}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Comercios / Reclamos abiertos"</small>
                        <strong class="tnum">
                            {move || overview.get().map(|o| format!("{} comercios · {} reclamos", o.total_merchants, o.open_complaints)).unwrap_or_else(|| "—".into())}
                        </strong>
                    </div>
                </div>
            </section>

            <div class="grid-2">
                <div class="stack">
                    <section class="card stack">
                        <h2 style="margin:0;font-size:19px;">"Checklist Go-Live Producción (8 controles)"</h2>
                        <div class="stack" style="gap:8px;">
                            {move || overview.get().map(|o| o.checks).unwrap_or_default().into_iter().map(|c| view! {
                                <div class="list-item">
                                    <div>
                                        <div style="font-weight:700;font-size:14px;">{c.label}</div>
                                        <div class="muted" style="font-size:12px;">{format!("{} · {}", c.provider, c.detail)}</div>
                                    </div>
                                    <span class=if c.ok { "badge b-ok" } else { "badge b-warn" }>
                                        {if c.ok { "OK ✓" } else { "Pendiente" }}
                                    </span>
                                </div>
                            }).collect_view()}
                        </div>
                    </section>

                    <section class="card stack">
                        <div class="row-between" style="flex-wrap:wrap;gap:8px;">
                            <h2 style="margin:0;font-size:18px;">"Telemetría KYC Facial (kuota-face-worker)"</h2>
                            <span class="badge b-brand">
                                {move || face_metrics.get().map(|f| format!("Modo {}", f.mode)).unwrap_or_else(|| "Admin requerido".into())}
                            </span>
                        </div>
                        <div class="row" style="gap:8px;flex-wrap:wrap;">
                            <input
                                class="input"
                                type="password"
                                placeholder="X-Admin-Token (obligatorio en producción)"
                                prop:value=move || admin_token.get()
                                on:input=move |ev| set_admin_token.set(event_target_value(&ev))
                                style="flex:1;min-width:200px;"
                            />
                            <button
                                type="button"
                                class="btn btn-secondary btn-sm"
                                on:click=move |_| {
                                    api::save_admin_token(&admin_token.get_untracked());
                                    reload.run(());
                                    on_toast.run("Token de sesión Office actualizado.".into());
                                }
                            >
                                "Aplicar token"
                            </button>
                        </div>
                        {move || {
                            if let Some(fm) = face_metrics.get() {
                                let zero_bio = !fm.biometric_images_stored && !fm.biometric_templates_stored;
                                view! {
                                    <div class="stack" style="gap:8px;">
                                        <div class="grid-3">
                                            <div class="card-soft">
                                                <small class="muted">"Evaluaciones"</small>
                                                <div class="tnum" style="font-weight:800;font-size:18px;">{fm.total_evaluations}</div>
                                            </div>
                                            <div class="card-soft">
                                                <small class="muted">"Zona gris"</small>
                                                <div class="tnum" style="font-weight:800;font-size:18px;">{format!("{:.1}%", fm.gray_zone_pct)}</div>
                                            </div>
                                            <div class="card-soft">
                                                <small class="muted">"Latencia p95 / prom"</small>
                                                <div class="tnum" style="font-weight:800;font-size:16px;">{format!("{} / {} ms", fm.p95_latency_ms, fm.avg_latency_ms)}</div>
                                            </div>
                                        </div>
                                        <div class="card-soft muted" style="font-size:12px;">
                                            {format!(
                                                "PASS: {} · GRAY: {} · FAIL: {} · RETRY: {} · ERR: {} · Umbrales [{:.2}, {:.2}] · Worker: {}",
                                                fm.counts_by_band.pass_match,
                                                fm.counts_by_band.gray_zone,
                                                fm.counts_by_band.fail_mismatch,
                                                fm.counts_by_band.retry_capture,
                                                fm.counts_by_band.worker_error,
                                                fm.threshold_low,
                                                fm.threshold_high,
                                                if fm.worker_configured { "conectado" } else { "apagado" }
                                            )}
                                        </div>
                                        <div class="row-between" style="font-size:12px;">
                                            <span class=if zero_bio { "badge b-ok" } else { "badge b-warn" }>
                                                {if zero_bio { "Cero fotos · Cero embeddings ✓" } else { "Revisar minimización" }}
                                            </span>
                                            <span class="muted">{format!("Retención máx. {} días (Ley 29733)", fm.retention_days)}</span>
                                        </div>
                                    </div>
                                }.into_any()
                            } else if let Some(err) = face_metrics_err.get() {
                                view! {
                                    <div class="card-soft muted" style="font-size:12.5px;">
                                        {format!("Ingresa X-Admin-Token válido para consultar telemetría KYC en producción ({err}).")}
                                    </div>
                                }.into_any()
                            } else {
                                view! {
                                    <div class="card-soft muted" style="font-size:12.5px;">"Cargando telemetría KYC…"</div>
                                }.into_any()
                            }
                        }}
                    </section>
                </div>

                <div class="stack">
                    <section class="card stack">
                        <h2 style="margin:0;font-size:19px;">"Directorio de Comercios · Planes & KYC"</h2>
                        <div class="stack" style="gap:8px;">
                            {move || merchants.get().into_iter().map(|m| {
                                let mid_kyc = m.id.clone();
                                let mid_plan = m.id.clone();
                                let next_plan = match m.plan_id.as_str() {
                                    "FREEMIUM" => "BASIC",
                                    "BASIC" => "PRO",
                                    _ => "PRO",
                                };
                                let kyc_ok = m.kyc_status == "APPROVED";
                                view! {
                                    <div class="list-item">
                                        <div>
                                            <div style="font-weight:700;">{m.business_name} <span class="badge b-brand">{m.plan_id.clone()}</span></div>
                                            <div class="muted" style="font-size:12px;">{format!("{} · {} · KYC: {}", m.owner_name, m.district, m.kyc_status)}</div>
                                        </div>
                                        <div class="row">
                                            {(!kyc_ok).then(|| view! {
                                                <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                    let id = mid_kyc.clone();
                                                    let tok = admin_token.get_untracked();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        let admin_opt = if tok.trim().is_empty() { None } else { Some(tok.as_str()) };
                                                        match api::post_json_admin::<_, serde_json::Value>(&format!("/api/v1/office/merchants/{id}/kyc-approve"), None, admin_opt, &serde_json::json!({})).await {
                                                            Ok(_) => {
                                                                on_toast.run("KYC aprobado desde Kuota Office.".into());
                                                                reload.run(());
                                                            }
                                                            Err(err) => on_toast.run(format!("Error aprobando KYC: {err}")),
                                                        }
                                                    });
                                                }>"Aprobar KYC"</button>
                                            })}
                                            {(m.plan_id != "PRO").then(|| view! {
                                                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                                    let id = mid_plan.clone();
                                                    let tok = admin_token.get_untracked();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        let admin_opt = if tok.trim().is_empty() { None } else { Some(tok.as_str()) };
                                                        match api::post_json_admin::<_, serde_json::Value>(&format!("/api/v1/office/merchants/{id}/plan"), None, admin_opt, &serde_json::json!({ "plan_id": next_plan })).await {
                                                            Ok(_) => {
                                                                on_toast.run(format!("Plan actualizado a {next_plan}."));
                                                                reload.run(());
                                                            }
                                                            Err(err) => on_toast.run(format!("Error actualizando plan: {err}")),
                                                        }
                                                    });
                                                }>{format!("Subir a {next_plan}")}</button>
                                            })}
                                        </div>
                                    </div>
                                }
                            }).collect_view()}
                        </div>
                    </section>

                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Bandeja Libro de Reclamaciones INDECOPI"</h3>
                        <div class="stack" style="gap:8px;">
                            {move || {
                                let list = complaints.get();
                                if list.is_empty() {
                                    view! { <div class="card-soft muted" style="font-size:13px;">"Sin hojas de reclamación pendientes."</div> }.into_any()
                                } else {
                                    list.into_iter().map(|c| {
                                        let sh = c.sheet_number.clone();
                                        let resolved = c.status == "RESOLVED";
                                        view! {
                                            <div class="list-item">
                                                <div>
                                                    <div style="font-weight:700;">{format!("{} · {}", c.sheet_number, c.full_name)}</div>
                                                    <div class="muted" style="font-size:12px;">{format!("{} — {}", c.complaint_type, c.detail)}</div>
                                                </div>
                                                {if resolved {
                                                    view! { <span class="badge b-ok">"Resuelto ✓"</span> }.into_any()
                                                } else {
                                                    view! {
                                                        <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                            let sheet = sh.clone();
                                                            wasm_bindgen_futures::spawn_local(async move {
                                                                if api::post_json::<_, ComplaintRecord>(
                                                                    &format!("/api/v1/office/complaints/{sheet}/resolve"),
                                                                    None,
                                                                    &serde_json::json!({ "resolution_note": "Atendido y confirmado oficialmente por Kuota Office." }),
                                                                ).await.is_ok() {
                                                                    on_toast.run(format!("Reclamo {sheet} resuelto y auditado."));
                                                                    reload.run(());
                                                                }
                                                            });
                                                        }>"Resolver ✓"</button>
                                                    }.into_any()
                                                }}
                                            </div>
                                        }
                                    }).collect_view().into_any()
                                }
                            }}
                        </div>
                    </section>
                </div>
            </div>
        </div>
    }
}
