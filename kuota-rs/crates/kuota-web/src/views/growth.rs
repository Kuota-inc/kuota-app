use crate::api;
use kuota_core::{domain::{GrowthCampaignRecord, GrowthLeadRecord, GrowthOverview}, format_soles};
use leptos::prelude::*;

#[component]
pub fn GrowthSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (ov, set_ov) = signal::<Option<GrowthOverview>>(None);
    let (code, set_code) = signal(String::new());
    let (cname, set_cname) = signal(String::new());
    let (incentive, set_incentive) = signal("Primer mes Plan Basic gratis + Validador Yape 0%".to_string());

    let (bname, set_bname) = signal(String::new());
    let (owner, set_owner) = signal(String::new());
    let (phone, set_phone) = signal(String::new());
    let (district, set_district) = signal("La Victoria · Gamarra".to_string());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(x) = api::get_json::<GrowthOverview>("/api/v1/growth/overview", None).await {
                set_ov.set(Some(x));
            }
        });
    });
    Effect::new(move |_| reload.run(()));

    let create_camp = Callback::new(move |_: web_sys::MouseEvent| {
        let c = code.get_untracked();
        let n = cname.get_untracked();
        let inc = incentive.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, GrowthCampaignRecord>(
                "/api/v1/growth/campaigns",
                None,
                &serde_json::json!({ "code": c, "name": n, "incentive": inc }),
            )
            .await
            {
                Ok(res) => {
                    set_code.set(String::new());
                    set_cname.set(String::new());
                    on_toast.run(format!("Campaña Growth creada: {}", res.code));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let add_lead = Callback::new(move |_: web_sys::MouseEvent| {
        let bn = bname.get_untracked();
        let ow = owner.get_untracked();
        let ph = phone.get_untracked();
        let dist = district.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, GrowthLeadRecord>(
                "/api/v1/growth/leads",
                None,
                &serde_json::json!({ "business_name": bn, "owner_name": ow, "phone": ph, "district": dist }),
            )
            .await
            {
                Ok(l) => {
                    set_bname.set(String::new());
                    set_owner.set(String::new());
                    set_phone.set(String::new());
                    on_toast.run(format!("Lead registrado: {}", l.business_name));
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
                    <span class="hero-muted">"KUOTA GROWTH · ADQUISICIÓN MYPE & CAMPAÑAS EN RUST"</span>
                    <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;">
                        {move || format!("Conversión {}%", ov.get().map(|o| o.conversion_rate_pct).unwrap_or(0))}
                    </span>
                </div>
                <div class="grid-3" style="margin-top:14px;">
                    <div class="kpi-sub"><small>"Pipeline Semanal GMV"</small><strong class="tnum">{move || format_soles(ov.get().map(|o| o.weekly_pipeline_gmv_cents).unwrap_or(0))}</strong></div>
                    <div class="kpi-sub"><small>"Embudo (New / Demo / Active)"</small><strong class="tnum">{move || ov.get().map(|o| format!("{} / {} / {}", o.new_leads, o.demo_leads, o.active_leads)).unwrap_or_else(|| "—".into())}</strong></div>
                    <div class="kpi-sub"><small>"Canjes de campañas"</small><strong class="tnum">{move || ov.get().map(|o| format!("{} canjes ({} activas)", o.total_redemptions, o.active_campaigns)).unwrap_or_else(|| "—".into())}</strong></div>
                </div>
            </section>

            <div class="grid-2">
                <div class="stack">
                    <section class="card stack">
                        <h2 style="margin:0;font-size:19px;">"Nueva campaña de referidos / código"</h2>
                        <div class="grid-2">
                            <div class="field"><label>"Código"</label><input class="input" placeholder="GAMARRA50" prop:value=move || code.get() on:input=move |ev| set_code.set(event_target_value(&ev)) /></div>
                            <div class="field"><label>"Nombre"</label><input class="input" placeholder="Activación Galería Guizado" prop:value=move || cname.get() on:input=move |ev| set_cname.set(event_target_value(&ev)) /></div>
                        </div>
                        <div class="field"><label>"Incentivo"</label><input class="input" prop:value=move || incentive.get() on:input=move |ev| set_incentive.set(event_target_value(&ev)) /></div>
                        <button type="button" class="btn btn-primary" on:click=move |ev| create_camp.run(ev)>"Lanzar campaña →"</button>
                    </section>

                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Campañas activas"</h3>
                        <div class="stack" style="gap:8px;">
                            {move || ov.get().map(|o| o.campaigns).unwrap_or_default().into_iter().map(|c| {
                                let cid = c.id.clone();
                                view! {
                                    <div class="list-item">
                                        <div>
                                            <div style="font-weight:700;"><span class="badge b-brand">{c.code}</span> {format!(" {}", c.name)}</div>
                                            <div class="muted" style="font-size:12px;">{format!("{} · {}/{} canjes", c.incentive, c.redemptions, c.target_signups)}</div>
                                        </div>
                                        <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                            let id = cid.clone();
                                            wasm_bindgen_futures::spawn_local(async move {
                                                if api::post_json::<_, GrowthCampaignRecord>(&format!("/api/v1/growth/campaigns/{id}/redeem"), None, &serde_json::json!({})).await.is_ok() {
                                                    on_toast.run("Canje registrado en PostgreSQL.".into());
                                                    reload.run(());
                                                }
                                            });
                                        }>"+1 Canje"</button>
                                    </div>
                                }
                            }).collect_view()}
                        </div>
                    </section>
                </div>

                <div class="stack">
                    <section class="card stack">
                        <h2 style="margin:0;font-size:19px;">"Registrar comercio en embudo"</h2>
                        <div class="grid-2">
                            <div class="field"><label>"Negocio"</label><input class="input" placeholder="Textiles Andinos" prop:value=move || bname.get() on:input=move |ev| set_bname.set(event_target_value(&ev)) /></div>
                            <div class="field"><label>"Dueño"</label><input class="input" placeholder="Nombre" prop:value=move || owner.get() on:input=move |ev| set_owner.set(event_target_value(&ev)) /></div>
                        </div>
                        <div class="grid-2">
                            <div class="field"><label>"WhatsApp"</label><input class="input" placeholder="999..." prop:value=move || phone.get() on:input=move |ev| set_phone.set(event_target_value(&ev)) /></div>
                            <div class="field"><label>"Distrito"</label><input class="input" prop:value=move || district.get() on:input=move |ev| set_district.set(event_target_value(&ev)) /></div>
                        </div>
                        <button type="button" class="btn btn-primary" on:click=move |ev| add_lead.run(ev)>"Agregar lead →"</button>
                    </section>

                    <section class="card stack">
                        <h3 style="margin:0;font-size:17px;">"Embudo de prospección"</h3>
                        <div class="stack" style="gap:8px;">
                            {move || ov.get().map(|o| o.leads).unwrap_or_default().into_iter().map(|l| {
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
                                            <div class="muted" style="font-size:12px;">{format!("{} · {} · Vol/sem {}", l.owner_name, l.district, format_soles(l.weekly_volume_cents))}</div>
                                        </div>
                                        <div class="row">
                                            <span class=if is_active { "badge b-ok" } else { "badge b-brand" }>{l.stage.clone()}</span>
                                            {(!is_active).then(|| view! {
                                                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                                    let id = lid.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if api::post_json::<_, GrowthLeadRecord>(&format!("/api/v1/growth/leads/{id}/stage"), None, &serde_json::json!({ "stage": next_stage })).await.is_ok() {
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
