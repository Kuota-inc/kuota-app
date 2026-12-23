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

#[component]
pub fn OfficeSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (overview, set_overview) = signal::<Option<OfficeOverview>>(None);
    let (merchants, set_merchants) = signal::<Vec<OfficeMerchantRow>>(vec![]);
    let (complaints, set_complaints) = signal::<Vec<ComplaintRecord>>(vec![]);

    let reload = Callback::new(move |_: ()| {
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
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, serde_json::Value>(&format!("/api/v1/office/merchants/{id}/kyc-approve"), None, &serde_json::json!({})).await.is_ok() {
                                                            on_toast.run("KYC aprobado desde Kuota Office.".into());
                                                            reload.run(());
                                                        }
                                                    });
                                                }>"Aprobar KYC"</button>
                                            })}
                                            {(m.plan_id != "PRO").then(|| view! {
                                                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                                    let id = mid_plan.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, serde_json::Value>(&format!("/api/v1/office/merchants/{id}/plan"), None, &serde_json::json!({ "plan_id": next_plan })).await.is_ok() {
                                                            on_toast.run(format!("Plan actualizado a {next_plan}."));
                                                            reload.run(());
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
