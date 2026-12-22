use crate::api;
use kuota_core::{domain::*, format_soles};
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct StoresResp {
    stores: Vec<StoreDirectoryEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct OrdersResp {
    items: Vec<StoreOrderRecord>,
}

#[component]
pub fn BuyerShell(
    auth: AuthResponse,
    on_logout: Callback<()>,
    on_toast: Callback<String>,
) -> impl IntoView {
    let token = auth.token.clone();
    let initial_buyer = auth.buyer.expect("Buyer profile requerido");

    let (buyer, set_buyer) = signal(initial_buyer);
    let (stores, set_stores) = signal::<Vec<StoreDirectoryEntry>>(vec![]);
    let (orders, set_orders) = signal::<Vec<StoreOrderRecord>>(vec![]);
    let (monthly_soles, set_monthly_soles) = signal("600.00".to_string());
    let (per_order_soles, set_per_order_soles) = signal("200.00".to_string());
    let (delivery_type, set_delivery_type) = signal("PICKUP".to_string());

    let tok_reload = token.clone();
    let reload = Callback::new(move |_: ()| {
        let t = tok_reload.clone();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(b) = api::get_json::<BuyerProfile>("/api/v1/buyer/me", Some(&t)).await {
                set_buyer.set(b);
            }
            if let Ok(sr) = api::get_json::<StoresResp>("/api/v1/buyer/network/stores", None).await {
                set_stores.set(sr.stores);
            }
            if let Ok(or) = api::get_json::<OrdersResp>("/api/v1/buyer/orders", Some(&t)).await {
                set_orders.set(or.items);
            }
        });
    });

    Effect::new(move |_| {
        reload.run(());
    });

    let tok_lim = token.clone();
    let save_limits = move |_| {
        let t = tok_lim.clone();
        let m_cents = (monthly_soles.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
        let o_cents = (per_order_soles.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
        wasm_bindgen_futures::spawn_local(async move {
            match api::put_json::<_, BuyerProfile>(
                "/api/v1/buyer/me/limits",
                Some(&t),
                &serde_json::json!({
                    "monthly_limit_cents": m_cents,
                    "per_order_max_cents": o_cents
                }),
            )
            .await
            {
                Ok(updated) => {
                    set_buyer.set(updated);
                    on_toast.run("Límites guardados. Ya puedes emitir órdenes 360 Pay.".into());
                }
                Err(e) => on_toast.run(e),
            }
        });
    };

    let tok_order = token.clone();

    view! {
        <header class="topbar">
            <div class="brand-row">
                <div class="brand-dot">"K"</div>
                <div>
                    <div class="brand-name">{move || buyer.get().full_name}</div>
                    <div class="muted" style="font-size:11.5px;">"Modo Comprador · Agentic Commerce 360 Pay (cero custodia)"</div>
                </div>
            </div>
            <div class="row">
                <span class="rust-pill">"Rust WASM"</span>
                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| on_logout.run(())>"Salir"</button>
            </div>
        </header>

        <div class="stack">
            <section class="card-hero">
                <div class="row-between">
                    <span class="hero-muted">"CUPO MENSUAL DISPONIBLE (MODO A · CERO CUSTODIA)"</span>
                    <span class=move || if buyer.get().limits_configured { "badge b-ok" } else { "badge b-warn" }>
                        {move || if buyer.get().limits_configured { "Límites activos ✓" } else { "Bloqueado · Configura límites" }}
                    </span>
                </div>
                <div class="metric" style="margin:8px 0 12px;">
                    {move || format_soles(buyer.get().remaining_month_cents)}
                </div>
                <div class="grid-3">
                    <div class="kpi-sub">
                        <small>"Tope mensual"</small>
                        <strong class="tnum">{move || format_soles(buyer.get().monthly_limit_cents)}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Máx. por compra"</small>
                        <strong class="tnum">{move || format_soles(buyer.get().per_order_max_cents)}</strong>
                    </div>
                    <div class="kpi-sub">
                        <small>"Órdenes impagas abiertas"</small>
                        <strong class="tnum">{move || format!("{} / 3", buyer.get().unpaid_orders_count)}</strong>
                    </div>
                </div>
            </section>

            <section class="card stack">
                <div class="row-between">
                    <div>
                        <h2 style="margin:0;font-size:19px;">"Límites obligatorios de gasto (Escudo Anti-Loop IA)"</h2>
                        <p class="muted" style="margin:4px 0 0;">
                            "Sin límites configurados el servidor bloquea cualquier compra o tool MCP. Incluye idempotencia automática de 5 minutos."
                        </p>
                    </div>
                </div>
                <div class="grid-3">
                    <div class="field">
                        <label>"Límite mensual (S/)"</label>
                        <input class="input" prop:value=move || monthly_soles.get() on:input=move |ev| set_monthly_soles.set(event_target_value(&ev)) />
                    </div>
                    <div class="field">
                        <label>"Máximo por compra (S/)"</label>
                        <input class="input" prop:value=move || per_order_soles.get() on:input=move |ev| set_per_order_soles.set(event_target_value(&ev)) />
                    </div>
                    <div class="field">
                        <label>"Entrega preferida"</label>
                        <select class="select" prop:value=move || delivery_type.get() on:change=move |ev| set_delivery_type.set(event_target_value(&ev))>
                            <option value="PICKUP">"Recojo en tienda (Gratis)"</option>
                            <option value="LOCAL">"Delivery Lima (S/ 10.00)"</option>
                            <option value="PROVINCE">"Provincia (S/ 18.00)"</option>
                        </select>
                    </div>
                </div>
                <button type="button" class="btn btn-primary btn-lg" on:click=save_limits>
                    "Guardar límites y activar compras 360 Pay →"
                </button>
            </section>

            <section class="card stack">
                <h2 style="margin:0;font-size:20px;">"Red de Comercios Kuota Commerce"</h2>
                <div class="grid-2">
                    {move || stores.get().into_iter().map(|st| {
                        let slug_outer = st.slug.clone();
                        let t_ord = tok_order.clone();
                        view! {
                            <div class="card-soft stack" style="background:#F6F9FE;">
                                <div class="row-between">
                                    <div>
                                        <strong style="font-size:16px;">{st.name.clone()}</strong>
                                        <div class="muted" style="font-size:12px;">{format!("{} · {}", st.category, st.district)}</div>
                                    </div>
                                    <span class="badge b-ok">"RUC ✓"</span>
                                </div>
                                <div class="stack" style="gap:8px;">
                                    {st.sample_products.into_iter().map(|p| {
                                        let pid = p.product_id.clone();
                                        let slug = slug_outer.clone();
                                        let tok = t_ord.clone();
                                        view! {
                                            <div class="list-item" style="background:#FFFEFF;">
                                                <div>
                                                    <div style="font-weight:700;font-size:13.5px;">{p.name.clone()}</div>
                                                    <div class="muted" style="font-size:12px;">
                                                        {format!("{} · Stock: {}", format_soles(p.price_cents), p.stock.map(|s| s.to_string()).unwrap_or_else(|| "Ilimitado".into()))}
                                                    </div>
                                                </div>
                                                <button type="button" class="btn btn-primary btn-sm" on:click=move |_| {
                                                    let t = tok.clone();
                                                    let s = slug.clone();
                                                    let id = pid.clone();
                                                    let deliv = delivery_type.get_untracked();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        match api::post_json::<_, StoreOrderRecord>(
                                                            "/api/v1/buyer/orders",
                                                            Some(&t),
                                                            &serde_json::json!({
                                                                "store_slug": s,
                                                                "items": [{ "product_id": id, "qty": 1 }],
                                                                "delivery_type": deliv
                                                            }),
                                                        ).await {
                                                            Ok(ord) => {
                                                                on_toast.run(format!("Orden {} creada · Código 360 Pay: {}", ord.id, ord.payment_code));
                                                                reload.run(());
                                                            }
                                                            Err(e) => on_toast.run(e),
                                                        }
                                                    });
                                                }>"Pedir 360 Pay"</button>
                                            </div>
                                        }
                                    }).collect_view()}
                                </div>
                            </div>
                        }
                    }).collect_view()}
                </div>
            </section>

            <section class="card stack">
                <h2 style="margin:0;font-size:20px;">"Mis órdenes de pago 360 Pay"</h2>
                {move || {
                    let list = orders.get();
                    if list.is_empty() {
                        view! { <p class="muted" style="margin:0;">"Aún no tienes órdenes. Elige un producto de la Red de Comercios arriba."</p> }.into_any()
                    } else {
                        view! {
                            <div class="stack" style="gap:10px;">
                                {list.into_iter().map(|o| {
                                    let oid = o.id.clone();
                                    let paid = o.status == "PAID";
                                    view! {
                                        <div class="list-item">
                                            <div>
                                                <div style="font-weight:700;">
                                                    {format!("{} · {}", o.store_name, o.id)}
                                                    <span class="badge b-brand" style="margin-left:8px;">{o.payment_code.clone()}</span>
                                                </div>
                                                <div class="muted" style="font-size:12px;">
                                                    {format!("Total {} · {}", format_soles(o.total_cents), if paid {
                                                        format!("Pagado · Boleta {} · Entrega {}", o.boleta_number.as_deref().unwrap_or("—"), o.delivery_code.as_deref().unwrap_or("—"))
                                                    } else {
                                                        "Pendiente de pago 360 Pay".into()
                                                    })}
                                                </div>
                                            </div>
                                            <div class="row">
                                                <a class="btn btn-secondary btn-sm" href=format!("/pay/order/{oid}") target="_blank">"Ver ticket ↗"</a>
                                                {(!paid).then(|| {
                                                    let pay_id = oid.clone();
                                                    view! {
                                                        <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                            let id = pay_id.clone();
                                                            wasm_bindgen_futures::spawn_local(async move {
                                                                match api::post_json::<_, StoreOrderRecord>(
                                                                    "/api/v1/sandbox/360pay/pay-order",
                                                                    None,
                                                                    &serde_json::json!({ "order_id": id, "method": "YAPE" }),
                                                                ).await {
                                                                    Ok(res) => {
                                                                        on_toast.run(format!("¡Pago confirmado! Boleta {}", res.boleta_number.unwrap_or_default()));
                                                                        reload.run(());
                                                                    }
                                                                    Err(e) => on_toast.run(e),
                                                                }
                                                            });
                                                        }>"Pagar Sandbox"</button>
                                                    }
                                                })}
                                            </div>
                                        </div>
                                    }
                                }).collect_view()}
                            </div>
                        }.into_any()
                    }
                }}
            </section>
        </div>
    }
}
