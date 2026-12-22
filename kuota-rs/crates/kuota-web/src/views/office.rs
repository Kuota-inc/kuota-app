use crate::api;
use kuota_core::{domain::{GrowthLeadRecord, OfficeOverview}, format_soles};
use leptos::prelude::*;

#[component]
pub fn OfficeSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (overview, set_overview) = signal::<Option<OfficeOverview>>(None);
    let (bname, set_bname) = signal(String::new());
    let (owner, set_owner) = signal(String::new());
    let (phone, set_phone) = signal(String::new());
    let (district, set_district) = signal("La Victoria · Gamarra".to_string());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(ov) = api::get_json::<OfficeOverview>("/api/v1/office/overview", None).await {
                set_overview.set(Some(ov));
            }
        });
    });

    Effect::new(move |_| reload.run(()));

    let add_lead = Callback::new(move |_: web_sys::MouseEvent| {
        let bn = bname.get_untracked();
        let ow = owner.get_untracked();
        let ph = phone.get_untracked();
        let dist = district.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, GrowthLeadRecord>(
                "/api/v1/office/leads",
                None,
                &serde_json::json!({
                    "business_name": bn,
                    "owner_name": ow,
                    "phone": ph,
                    "district": dist
                }),
            )
            .await
            {
                Ok(l) => {
                    set_bname.set(String::new());
                    set_owner.set(String::new());
                    set_phone.set(String::new());
                    on_toast.run(format!("Lead registrado en Growth CRM: {}", l.business_name));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    view! {
        <div class="stack">
            <section class="card-hero">
                <div class="row-between">
                    <span class="hero-muted">"KUOTA OFFICE & GROWTH CRM · 100% RUST"</span>
                    <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;">
                        {move || format!("Go-Live {}%", overview.get().map(|o| o.readiness_score_pct).unwrap_or(0))}
                    </span>
                </div>
                <div class="grid-3" style="margin-top:14px;">
                    <div class="kpi-sub">
                        <small>"MRR Planes"</small>
                        <strong class="tnum">{move || format_soles(overview.get().map(|o| o.mrr_cents).unwrap_or(0))}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"GMV Validado Hoy"</small>
                        <strong class="tnum">{move || format_soles(overview.get().map(|o| o.gmv_today_cents).unwrap_or(0))}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Comercios / Leads activos"</small>
                        <strong class="tnum">
                            {move || overview.get().map(|o| format!("{} comercios · {} leads", o.total_merchants, o.leads_count)).unwrap_or_else(|| "—".into())}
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
                                    {if c.ok { "OK ✓" } else { "Configurar" }}
                                </span>
                            </div>
                        }).collect_view()}
                    </div>
                </section>

                <div class="stack">
                    <section class="card stack">
                        <h2 style="margin:0;font-size:19px;">"Nuevo comercio en embudo Gamarra / Lima"</h2>
                        <div class="grid-2">
                            <div class="field"><label>"Negocio"</label><input class="input" placeholder="Galería Santa Lucía" prop:value=move || bname.get() on:input=move |ev| set_bname.set(event_target_value(&ev)) /></div>
                            <div class="field"><label>"Dueño"</label><input class="input" placeholder="Nombre" prop:value=move || owner.get() on:input=move |ev| set_owner.set(event_target_value(&ev)) /></div>
                        </div>
                        <div class="grid-2">
                            <div class="field"><label>"WhatsApp"</label><input class="input" placeholder="999..." prop:value=move || phone.get() on:input=move |ev| set_phone.set(event_target_value(&ev)) /></div>
                            <div class="field"><label>"Distrito"</label><input class="input" prop:value=move || district.get() on:input=move |ev| set_district.set(event_target_value(&ev)) /></div>
                        </div>
                        <button type="button" class="btn btn-primary" on:click=move |ev| add_lead.run(ev)>"Agregar al CRM →"</button>
                    </section>

                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Pipeline Growth activo"</h3>
                        <div class="stack" style="gap:8px;">
                            {move || overview.get().map(|o| o.leads).unwrap_or_default().into_iter().map(|l| {
                                let lid = l.id.clone();
                                let next_stage = match l.stage.as_str() {
                                    "NEW" => "CONTACTED",
                                    "CONTACTED" => "DEMO",
                                    _ => "ACTIVE",
                                };
                                let is_active = l.stage == "ACTIVE";
                                view! {
                                    <div class="list-item">
                                        <div>
                                            <div style="font-weight:700;">{l.business_name}</div>
                                            <div class="muted" style="font-size:12px;">
                                                {format!("{} · {} · Vol/sem {}", l.owner_name, l.district, format_soles(l.weekly_volume_cents))}
                                            </div>
                                        </div>
                                        <div class="row">
                                            <span class=if is_active { "badge b-ok" } else { "badge b-brand" }>{l.stage.clone()}</span>
                                            {(!is_active).then(|| view! {
                                                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                                    let id = lid.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, GrowthLeadRecord>(
                                                            &format!("/api/v1/office/leads/{id}/stage"),
                                                            None,
                                                            &serde_json::json!({ "stage": next_stage }),
                                                        ).await.is_ok() {
                                                            on_toast.run(format!("Lead movido a {next_stage}."));
                                                            reload.run(());
                                                        }
                                                    });
                                                }>"Avanzar →"</button>
                                            })}
                                        </div>
                                    </div>
                                }
                            }).collect_view()}
                        </div>
                    </section>
                </div>
            </div>
        </div>
    }
}
