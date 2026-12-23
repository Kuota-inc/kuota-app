use crate::api;
use kuota_core::{domain::{StoreOrderRecord, StoreStudioTheme, StudioOverview}, format_soles};
use leptos::prelude::*;

#[component]
pub fn StudioSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (ov, set_ov) = signal::<Option<StudioOverview>>(None);
    let (display_name, set_display_name) = signal("Moda Gamarra Studio".to_string());
    let (tagline, set_tagline) = signal(String::new());
    let (primary_hex, set_primary_hex) = signal("#1A3BB0".to_string());
    let (pickup, set_pickup) = signal(String::new());
    let (delivery_soles, set_delivery_soles) = signal("12.00".to_string());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(x) = api::get_json::<StudioOverview>("/api/v1/studio/overview", None).await {
                set_display_name.set(x.theme.display_name.clone());
                set_tagline.set(x.theme.tagline.clone());
                set_primary_hex.set(x.theme.primary_hex.clone());
                set_pickup.set(x.theme.pickup_address.clone());
                set_delivery_soles.set(format!("{:.2}", x.theme.delivery_fee_cents as f64 / 100.0));
                set_ov.set(Some(x));
            }
        });
    });
    Effect::new(move |_| reload.run(()));

    let save_theme = Callback::new(move |_: web_sys::MouseEvent| {
        let dn = display_name.get_untracked();
        let tg = tagline.get_untracked();
        let px = primary_hex.get_untracked();
        let pk = pickup.get_untracked();
        let fee = (delivery_soles.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(12.0) * 100.0).round() as i64;
        wasm_bindgen_futures::spawn_local(async move {
            match api::put_json::<_, StoreStudioTheme>(
                "/api/v1/studio/theme",
                None,
                &serde_json::json!({
                    "display_name": dn,
                    "tagline": tg,
                    "primary_hex": px,
                    "pickup_address": pk,
                    "delivery_fee_cents": fee
                }),
            )
            .await
            {
                Ok(t) => {
                    on_toast.run(format!("Kuota Studio guardado en PostgreSQL: {}", t.display_name));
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
                    <span class="hero-muted">"KUOTA STUDIO · CONSTRUCTOR DE TIENDA AGENTIC EN RUST"</span>
                    {move || ov.get().map(|o| view! {
                        <a class="btn btn-secondary btn-sm" href=o.public_url target="_blank">"Abrir tienda /t/ ↗"</a>
                    })}
                </div>
                <div class="grid-3" style="margin-top:14px;">
                    <div class="kpi-sub"><small>"Productos activos"</small><strong class="tnum">{move || ov.get().map(|o| o.active_products).unwrap_or(0)}</strong></div>
                    <div class="kpi-sub"><small>"Pedidos recibidos"</small><strong class="tnum">{move || ov.get().map(|o| o.total_orders).unwrap_or(0)}</strong></div>
                    <div class="kpi-sub"><small>"Ventas pagadas Tienda"</small><strong class="tnum">{move || format_soles(ov.get().map(|o| o.paid_orders_cents).unwrap_or(0))}</strong></div>
                </div>
            </section>

            <div class="grid-2">
                <section class="card stack">
                    <h2 style="margin:0;font-size:19px;">"Personalizar identidad & logística de tienda"</h2>
                    <div class="field"><label>"Nombre comercial"</label><input class="input" prop:value=move || display_name.get() on:input=move |ev| set_display_name.set(event_target_value(&ev)) /></div>
                    <div class="field"><label>"Tagline / propuesta de valor"</label><input class="input" prop:value=move || tagline.get() on:input=move |ev| set_tagline.set(event_target_value(&ev)) /></div>
                    <div class="grid-2">
                        <div class="field"><label>"Color primario HEX"</label><input class="input" prop:value=move || primary_hex.get() on:input=move |ev| set_primary_hex.set(event_target_value(&ev)) /></div>
                        <div class="field"><label>"Tarifa delivery (S/)"</label><input class="input" prop:value=move || delivery_soles.get() on:input=move |ev| set_delivery_soles.set(event_target_value(&ev)) /></div>
                    </div>
                    <div class="field"><label>"Dirección de recojo en tienda"</label><input class="input" prop:value=move || pickup.get() on:input=move |ev| set_pickup.set(event_target_value(&ev)) /></div>
                    {move || ov.get().map(|o| view! {
                        <div class="card-soft" style="font-size:12px;"><strong>"Payload QR de mostrador: "</strong><code>{o.qr_payload}</code></div>
                    })}
                    <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| save_theme.run(ev)>"Guardar cambios en Kuota Studio →"</button>
                </section>

                <section class="card stack">
                    <h2 style="margin:0;font-size:19px;">"Pedidos de Tienda & Fulfillment"</h2>
                    <div class="stack" style="gap:10px;">
                        {move || {
                            let orders = ov.get().map(|o| o.orders).unwrap_or_default();
                            if orders.is_empty() {
                                view! {
                                    <div class="card-soft muted" style="font-size:13px;">
                                        "Aún no hay pedidos en cola. Crea una orden desde el modo Comprador o vía MCP y aparecerá aquí al instante para gestionar preparación y entrega."
                                    </div>
                                }.into_any()
                            } else {
                                orders.into_iter().map(|ord| {
                                    let oid = ord.id.clone();
                                    let next_st = match ord.status.as_str() {
                                        "PAID" => "PREPARING",
                                        "PREPARING" => "READY",
                                        _ => "DELIVERED",
                                    };
                                    let done = ord.status == "DELIVERED";
                                    view! {
                                        <div class="list-item">
                                            <div>
                                                <div style="font-weight:700;">{format!("{} · {}", ord.buyer_name, format_soles(ord.total_cents))}</div>
                                                <div class="muted" style="font-size:12px;">{format!("{} · {} · {}", ord.id, ord.delivery_type, ord.payment_code)}</div>
                                            </div>
                                            <div class="row">
                                                <span class=if done { "badge b-ok" } else { "badge b-brand" }>{ord.status.clone()}</span>
                                                {(!done).then(|| view! {
                                                    <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                        let id = oid.clone();
                                                        wasm_bindgen_futures::spawn_local(async move {
                                                            if api::post_json::<_, StoreOrderRecord>(
                                                                &format!("/api/v1/studio/orders/{id}/status"),
                                                                None,
                                                                &serde_json::json!({ "status": next_st }),
                                                            ).await.is_ok() {
                                                                on_toast.run(format!("Pedido movido a {next_st}."));
                                                                reload.run(());
                                                            }
                                                        });
                                                    }>{format!("Pasar a {next_st}")}</button>
                                                })}
                                            </div>
                                        </div>
                                    }
                                }).collect_view().into_any()
                            }
                        }}
                    </div>
                </section>
            </div>
        </div>
    }
}
