use crate::api;
use crate::views::{
    lens_kyc::LensKycPanel, reconciliation::ReconciliationPanel, whatsapp::WhatsAppAgentPanel,
};
use kuota_core::{
    domain::*,
    format_soles,
    notification::{classify_payment_notification, PaymentDirection},
    pricing::{compute_fees, DEFAULT_FEE_BPS},
};
use leptos::prelude::*;
use serde::Deserialize;
use wasm_bindgen::{closure::Closure, JsCast};

#[derive(Debug, Clone, Deserialize)]
struct SalesListResp {
    items: Vec<SaleRecord>,
}

#[derive(Debug, Clone, Deserialize)]
struct LinksListResp {
    items: Vec<PaymentLinkRecord>,
}

#[derive(Debug, Clone, Deserialize)]
struct ProductsListResp {
    items: Vec<ProductRecord>,
}

#[derive(Debug, Clone, Deserialize)]
struct AuditResp {
    ok: bool,
    entries: usize,
    algorithm: String,
}

#[component]
pub fn MerchantShell(
    auth: AuthResponse,
    on_logout: Callback<()>,
    on_toast: Callback<String>,
) -> impl IntoView {
    let token = auth.token.clone();
    let merchant = auth.merchant.expect("Merchant profile requerido");
    let store_slug = merchant.store_slug.clone();

    let (tab, set_tab) = signal("home".to_string());
    let (sse_status, set_sse_status) = signal("Conectando SSE…".to_string());
    let (summary, set_summary) = signal::<Option<SalesSummary>>(None);
    let (sales, set_sales) = signal::<Vec<SaleRecord>>(vec![]);
    let (links, set_links) = signal::<Vec<PaymentLinkRecord>>(vec![]);
    let (products, set_products) = signal::<Vec<ProductRecord>>(vec![]);
    let (health, set_health) = signal::<Option<DeepHealthResponse>>(None);
    let (audit_info, set_audit_info) = signal::<Option<AuditResp>>(None);

    // Simulador Validador Yape/Plin (usa kuota-core en WASM + backend real)
    let (notif_pkg, set_notif_pkg) = signal("com.bcp.innovacxion.yapeapp".to_string());
    let (notif_title, set_notif_title) = signal("Confirmación de Pago".to_string());
    let (notif_text, set_notif_text) = signal(
        "Rosa Huamán te envió un pago por S/ 64.50. El cód. de seguridad es: 519".to_string(),
    );

    // KuotaPay Link
    let (pay_soles, set_pay_soles) = signal("250.00".to_string());
    let (pay_concept, set_pay_concept) = signal("Pedido polos Pima".to_string());
    let (pay_customer, set_pay_customer) = signal(String::new());

    // Nuevo producto
    let (prod_name, set_prod_name) = signal(String::new());
    let (prod_price, set_prod_price) = signal("59.00".to_string());
    let (prod_stock, set_prod_stock) = signal("15".to_string());
    let (prod_cat, set_prod_cat) = signal("Moda".to_string());

    // OSE SUNAT & MCP Tester
    let (ose_url, set_ose_url) = signal(String::new());
    let (ose_token, set_ose_token) = signal(String::new());
    let (mcp_query, set_mcp_query) = signal("pima".to_string());
    let (mcp_output, set_mcp_output) = signal(String::new());

    let tok_reload = token.clone();
    let reload_all = Callback::new(move |_: ()| {
        let t = tok_reload.clone();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(s) = api::get_json::<SalesSummary>("/api/v1/merchants/me/sales/summary", Some(&t)).await {
                set_summary.set(Some(s));
            }
            if let Ok(sl) = api::get_json::<SalesListResp>("/api/v1/merchants/me/sales", Some(&t)).await {
                set_sales.set(sl.items);
            }
            if let Ok(lk) = api::get_json::<LinksListResp>("/api/v1/payment-links", Some(&t)).await {
                set_links.set(lk.items);
            }
            if let Ok(pr) = api::get_json::<ProductsListResp>("/api/v1/store/me/products", Some(&t)).await {
                set_products.set(pr.items);
            }
            if let Ok(h) = api::get_deep_health().await {
                set_health.set(Some(h));
            }
            if let Ok(a) = api::get_json::<AuditResp>("/api/v1/public/audit/verify", None).await {
                set_audit_info.set(Some(a));
            }
        });
    });

    // Carga inicial + conexión SSE en tiempo real vía tokio::sync::broadcast
    let tok_sse = token.clone();
    Effect::new(move |_| {
        reload_all.run(());
        let url = api::api_url(&format!("/api/v1/merchants/me/sync/stream?token={}", tok_sse));
        if let Ok(es) = web_sys::EventSource::new(&url) {
            let on_open = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |_| {
                set_sse_status.set("SSE Tokio en vivo".into());
            });
            let _ = es.add_event_listener_with_callback("connected", on_open.as_ref().unchecked_ref());
            on_open.forget();

            let on_sync = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |ev: web_sys::MessageEvent| {
                if let Some(raw) = ev.data().as_string()
                    && let Ok(parsed) = serde_json::from_str::<SyncEvent>(&raw)
                {
                    on_toast.run(parsed.summary);
                    reload_all.run(());
                }
            });
            let _ = es.add_event_listener_with_callback("sync", on_sync.as_ref().unchecked_ref());
            on_sync.forget();

            std::mem::forget(es);
        }
    });

    let tok_ingest = token.clone();
    let run_ingest = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_ingest.clone();
        let pkg = notif_pkg.get_untracked();
        let title = notif_title.get_untracked();
        let text = notif_text.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/merchants/me/sales/ingest-notification",
                Some(&t),
                &serde_json::json!({ "app_package": pkg, "title": title, "text": text }),
            )
            .await
            {
                Ok(v) => {
                    if v["accepted"].as_bool() == Some(true) {
                        on_toast.run("¡Pago real validado y sumado a ventas!".into());
                        reload_all.run(());
                    } else {
                        let dir = v["classification"]["direction"].as_str().unwrap_or("IGNORED");
                        let reason = v["classification"]["reason"].as_str().unwrap_or("");
                        on_toast.run(format!("Bloqueado por antifraude: {dir} ({reason})"));
                    }
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_link = token.clone();
    let create_pay_link = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_link.clone();
        let cents = (pay_soles.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
        let concept = pay_concept.get_untracked();
        let customer = pay_customer.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, PaymentLinkRecord>(
                "/api/v1/payment-links",
                Some(&t),
                &serde_json::json!({
                    "amount_cents": cents,
                    "concept": concept,
                    "customer_name": if customer.trim().is_empty() { None } else { Some(customer) }
                }),
            )
            .await
            {
                Ok(lnk) => {
                    on_toast.run(format!("Link KuotaPay creado · Código {}", lnk.payment_code));
                    reload_all.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_prod = token.clone();
    let create_prod = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_prod.clone();
        let name = prod_name.get_untracked();
        let cents = (prod_price.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
        let stock = prod_stock.get_untracked().parse::<i32>().ok();
        let cat = prod_cat.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, ProductRecord>(
                "/api/v1/store/me/products",
                Some(&t),
                &serde_json::json!({
                    "name": name,
                    "price_cents": cents,
                    "stock": stock,
                    "category": cat
                }),
            )
            .await
            {
                Ok(p) => {
                    set_prod_name.set(String::new());
                    on_toast.run(format!("Producto publicado: {}", p.name));
                    reload_all.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_ose = token.clone();
    let save_ose = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_ose.clone();
        let url = ose_url.get_untracked();
        let o_tok = ose_token.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::put_json::<_, serde_json::Value>(
                "/api/v1/merchants/me/billing",
                Some(&t),
                &serde_json::json!({
                    "billing_series": "B001",
                    "billing_enabled": true,
                    "ose_provider": "NUBEFACT",
                    "ose_api_url": url,
                    "ose_api_token": o_tok
                }),
            )
            .await
            {
                Ok(_) => {
                    set_ose_token.set(String::new());
                    on_toast.run("Token OSE cifrado con AES-256-GCM y guardado.".into());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let run_mcp_search = Callback::new(move |_: web_sys::MouseEvent| {
        let q = mcp_query.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            let res = api::post_json::<_, serde_json::Value>(
                "/mcp",
                None,
                &serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": { "name": "kuota_search_catalog", "arguments": { "query": q } }
                }),
            )
            .await;
            match res {
                Ok(v) => set_mcp_output.set(serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => set_mcp_output.set(format!("Error MCP: {e}")),
            }
        });
    });

    let tok_void = token.clone();
    let tok_paylink = token.clone();
    let tok_delprod = token.clone();
    let tok_reconcile = token.clone();
    let tok_lens = token.clone();
    let tok_wa = token.clone();

    view! {
        <header class="topbar">
            <div class="brand-row">
                <div class="brand-dot">"K"</div>
                <div>
                    <div class="brand-name">{merchant.business_name.clone()}</div>
                    <div class="muted" style="font-size:11.5px;">
                        {format!("{} · Plan {} · /t/{}", merchant.district, merchant.plan_id, store_slug)}
                    </div>
                </div>
            </div>
            <div class="row">
                <span class="live-pill"><span class="live-dot"></span>{move || sse_status.get()}</span>
                <a class="btn btn-secondary btn-sm" href=format!("/t/{store_slug}") target="_blank">"Ver tienda ↗"</a>
                <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| on_logout.run(())>"Salir"</button>
            </div>
        </header>

        <nav class="tabs" aria-label="Secciones comercio">
            <button type="button" class=move || if tab.get() == "home" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("home".into())>"Inicio & Validador"</button>
            <button type="button" class=move || if tab.get() == "pay" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("pay".into())>"Cobrar KuotaPay"</button>
            <button type="button" class=move || if tab.get() == "reconcile" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("reconcile".into())>"Conciliación"</button>
            <button type="button" class=move || if tab.get() == "catalog" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("catalog".into())>"Catálogo Agentic"</button>
            <button type="button" class=move || if tab.get() == "lens_kyc" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("lens_kyc".into())>"Lens IA & KYC"</button>
            <button type="button" class=move || if tab.get() == "whatsapp" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("whatsapp".into())>"WhatsApp IA"</button>
            <button type="button" class=move || if tab.get() == "ops" { "tab active" } else { "tab" } on:click=move |_| set_tab.set("ops".into())>"SUNAT · MCP · Motor"</button>
        </nav>

        {move || match tab.get().as_str() {
            "home" => {
                let live_cls = Memo::new(move |_| {
                    classify_payment_notification(&notif_title.get(), &notif_text.get(), &notif_pkg.get())
                });
                let tv = tok_void.clone();
                view! {
                    <div class="stack">
                        <section class="card-hero">
                            <div class="row-between">
                                <span class="hero-muted">"VENTAS VALIDADAS HOY"</span>
                                <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;">
                                    {move || format!("{} validadas", summary.get().map(|s| s.validated_count).unwrap_or(0))}
                                </span>
                            </div>
                            <div class="metric" style="margin:8px 0 16px;">
                                {move || format_soles(summary.get().map(|s| s.total_revenue_cents).unwrap_or(0))}
                            </div>
                            <div class="grid-3">
                                <div class="kpi-sub">
                                    <small>"Yape / Plin (0%)"</small>
                                    <strong class="tnum">{move || format_soles(summary.get().map(|s| s.yape_cents + s.plin_cents).unwrap_or(0))}</strong>
                                </div>
                                <div class="kpi-sub">
                                    <small>"KuotaPay (1% + IGV)"</small>
                                    <strong class="tnum">{move || format_soles(summary.get().map(|s| s.kuota_payments_cents + s.agent_cents).unwrap_or(0))}</strong>
                                </div>
                                <div class="kpi-sub">
                                    <small>"Ahorro vs POS 3.45%"</small>
                                    <strong class="tnum">{move || format_soles(summary.get().map(|s| s.estimated_pos_savings_cents).unwrap_or(0))}</strong>
                                </div>
                            </div>
                        </section>

                        <div class="grid-2">
                            <section class="card stack">
                                <div class="row-between">
                                    <h3 style="margin:0;font-size:17px;">"Validador Antifraude Yape / Plin (WASM + Axum)"</h3>
                                    <span class=move || match live_cls.get().direction {
                                        PaymentDirection::Incoming => "badge b-ok",
                                        PaymentDirection::Outgoing => "badge b-bad",
                                        PaymentDirection::Ignored => "badge b-warn",
                                    }>
                                        {move || format!("{:?}", live_cls.get().direction)}
                                    </span>
                                </div>
                                <div class="row">
                                    <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                        set_notif_pkg.set("com.bcp.innovacxion.yapeapp".into());
                                        set_notif_title.set("Confirmación de Pago".into());
                                        set_notif_text.set("Rosa Huamán te envió un pago por S/ 64.50. El cód. de seguridad es: 519".into());
                                    }>"Yape real"</button>
                                    <button type="button" class="btn btn-danger btn-sm" on:click=move |_| {
                                        set_notif_pkg.set("com.bcp.innovacxion.yapeapp".into());
                                        set_notif_title.set("Yape".into());
                                        set_notif_text.set("Yapeaste S/ 120.00 a Proveedor Gamarra".into());
                                    }>"Yapeo saliente"</button>
                                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                                        set_notif_pkg.set("com.bcp.innovacxion.yapeapp".into());
                                        set_notif_title.set("Yape Promos".into());
                                        set_notif_text.set("Gana S/ 500 de cashback pide tu crédito Yape hoy".into());
                                    }>"Promo / Ruido"</button>
                                </div>
                                <div class="field">
                                    <label>"Título de notificación"</label>
                                    <input class="input" prop:value=move || notif_title.get() on:input=move |ev| set_notif_title.set(event_target_value(&ev)) />
                                </div>
                                <div class="field">
                                    <label>"Texto capturado"</label>
                                    <textarea class="textarea" prop:value=move || notif_text.get() on:input=move |ev| set_notif_text.set(event_target_value(&ev)) />
                                </div>
                                <div class="card-soft" style="font-size:12.5px;">
                                    <strong>"Análisis local Rust WASM: "</strong>
                                    {move || {
                                        let c = live_cls.get();
                                        format!("Canal {:?} · Monto {} · Pagador: {} · Motivo: {}",
                                            c.channel,
                                            format_soles(c.amount_cents),
                                            if c.payer_name.is_empty() { "—" } else { &c.payer_name },
                                            c.reason
                                        )
                                    }}
                                </div>
                                <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| run_ingest.run(ev)>
                                    "Enviar al Validador del servidor →"
                                </button>
                            </section>

                            <section class="card stack">
                                <h3 style="margin:0;font-size:17px;">"Últimos movimientos validados"</h3>
                                <div class="stack" style="gap:10px;">
                                    {move || sales.get().into_iter().take(8).map(|s| {
                                        let sid = s.id.clone();
                                        let t_void = tv.clone();
                                        let is_void = s.status == SaleStatus::Voided;
                                        view! {
                                            <div class="list-item">
                                                <div>
                                                    <div style="font-weight:700;font-size:14.5px;">
                                                        {s.payer_name.clone()}
                                                        {s.security_code.clone().map(|c| view! {
                                                            <span class="badge b-brand" style="margin-left:8px;">{format!("Cód. {c}")}</span>
                                                        })}
                                                    </div>
                                                    <div class="muted" style="font-size:12px;">
                                                        {format!("{:?} · {}{}", s.source, s.concept, s.boleta_number.as_ref().map(|b| format!(" · {b}")).unwrap_or_default())}
                                                    </div>
                                                </div>
                                                <div class="row">
                                                    <strong class="tnum" style=if is_void { "text-decoration:line-through;color:#4A5F7E;" } else { "color:#1A3BB0;font-size:16px;" }>
                                                        {format_soles(s.amount_cents)}
                                                    </strong>
                                                    {(!is_void).then(|| view! {
                                                        <button
                                                            type="button"
                                                            class="btn btn-danger btn-sm"
                                                            on:click=move |_| {
                                                                let tok = t_void.clone();
                                                                let id = sid.clone();
                                                                wasm_bindgen_futures::spawn_local(async move {
                                                                    match api::post_json::<_, SaleRecord>(
                                                                        &format!("/api/v1/merchants/me/sales/{id}/void"),
                                                                        Some(&tok),
                                                                        &serde_json::json!({}),
                                                                    ).await {
                                                                        Ok(_) => {
                                                                            on_toast.run("Venta anulada (auditada con HMAC).".into());
                                                                            reload_all.run(());
                                                                        }
                                                                        Err(e) => on_toast.run(e),
                                                                    }
                                                                });
                                                            }
                                                        >"Anular"</button>
                                                    })}
                                                </div>
                                            </div>
                                        }
                                    }).collect_view()}
                                </div>
                            </section>
                        </div>
                    </div>
                }.into_any()
            }
            "pay" => {
                let fee_preview = Memo::new(move |_| {
                    let cents = (pay_soles.get().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
                    compute_fees(cents, DEFAULT_FEE_BPS)
                });
                let tp = tok_paylink.clone();
                view! {
                    <div class="grid-2">
                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Nuevo cobro KuotaPay (360 Pay)"</h2>
                            <p class="muted" style="margin:0;">"1 % + IGV por cobro (mín. S/ 4.50 + IGV). Liquidación directa a tu CCI en 48 h hábiles."</p>
                            <div class="field">
                                <label>"Monto a cobrar (S/)"</label>
                                <input class="input" prop:value=move || pay_soles.get() on:input=move |ev| set_pay_soles.set(event_target_value(&ev)) />
                            </div>
                            <div class="field">
                                <label>"Concepto"</label>
                                <input class="input" prop:value=move || pay_concept.get() on:input=move |ev| set_pay_concept.set(event_target_value(&ev)) />
                            </div>
                            <div class="field">
                                <label>"Nombre del cliente (opcional)"</label>
                                <input class="input" placeholder="Ej. Diego Salazar" prop:value=move || pay_customer.get() on:input=move |ev| set_pay_customer.set(event_target_value(&ev)) />
                            </div>
                            <div class="card-soft stack" style="gap:6px;font-size:13px;">
                                <div class="row-between"><span>"Comisión Kuota (1 % / mín. S/ 4.50):"</span><strong class="tnum">{move || format_soles(fee_preview.get().base_cents)}</strong></div>
                                <div class="row-between"><span>"IGV (18 % sobre comisión):"</span><strong class="tnum">{move || format_soles(fee_preview.get().igv_cents)}</strong></div>
                                <div class="row-between"><span>"Recibes neto en tu CCI:"</span><strong class="tnum" style="color:#1A3BB0;font-size:16px;">{move || format_soles(fee_preview.get().net_cents)}</strong></div>
                                <div class="row-between"><span>"Ahorras frente a POS 3.45 %:"</span><strong class="tnum" style="color:#047857;">{move || format_soles(fee_preview.get().savings_vs_pos_cents)}</strong></div>
                            </div>
                            <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| create_pay_link.run(ev)>
                                "Emitir código 360 Pay →"
                            </button>
                        </section>

                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Links de cobro activos"</h2>
                            <div class="stack" style="gap:10px;">
                                {move || links.get().into_iter().map(|l| {
                                    let lid = l.id.clone();
                                    let tok = tp.clone();
                                    let paid = l.status == "PAID";
                                    view! {
                                        <div class="list-item">
                                            <div>
                                                <div style="font-weight:700;">{l.concept.clone()} <span class="badge b-brand">{l.payment_code.clone()}</span></div>
                                                <div class="muted" style="font-size:12px;">
                                                    {format!("Total {} · Neto {}{}", format_soles(l.amount_cents), format_soles(l.net_cents), l.boleta_number.as_ref().map(|b| format!(" · Boleta {b}")).unwrap_or_default())}
                                                </div>
                                            </div>
                                            {if paid {
                                                view! { <span class="badge b-ok">"Pagado ✓"</span> }.into_any()
                                            } else {
                                                view! {
                                                    <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                                                        let t = tok.clone();
                                                        let id = lid.clone();
                                                        wasm_bindgen_futures::spawn_local(async move {
                                                            match api::post_json::<_, PaymentLinkRecord>(
                                                                &format!("/api/v1/payment-links/{id}/pay-sandbox"),
                                                                Some(&t),
                                                                &serde_json::json!({}),
                                                            ).await {
                                                                Ok(res) => {
                                                                    on_toast.run(format!("Pago confirmado · Boleta {}", res.boleta_number.unwrap_or_default()));
                                                                    reload_all.run(());
                                                                }
                                                                Err(e) => on_toast.run(e),
                                                            }
                                                        });
                                                    }>"Confirmar 360 Pay"</button>
                                                }.into_any()
                                            }}
                                        </div>
                                    }
                                }).collect_view()}
                            </div>
                        </section>
                    </div>
                }.into_any()
            }
            "reconcile" => {
                view! { <ReconciliationPanel token=tok_reconcile.clone() on_toast=on_toast /> }.into_any()
            }
            "lens_kyc" => {
                view! {
                    <LensKycPanel
                        token=tok_lens.clone()
                        on_toast=on_toast
                        on_catalog_changed=reload_all
                    />
                }.into_any()
            }
            "whatsapp" => {
                view! { <WhatsAppAgentPanel token=tok_wa.clone() on_toast=on_toast /> }.into_any()
            }
            "catalog" => {
                let td = tok_delprod.clone();
                view! {
                    <div class="grid-2">
                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Agregar producto al catálogo"</h2>
                            <div class="field">
                                <label>"Nombre del producto"</label>
                                <input class="input" placeholder="Ej. Polera French Terry Negra" prop:value=move || prod_name.get() on:input=move |ev| set_prod_name.set(event_target_value(&ev)) />
                            </div>
                            <div class="grid-3">
                                <div class="field">
                                    <label>"Precio (S/)"</label>
                                    <input class="input" prop:value=move || prod_price.get() on:input=move |ev| set_prod_price.set(event_target_value(&ev)) />
                                </div>
                                <div class="field">
                                    <label>"Stock"</label>
                                    <input class="input" prop:value=move || prod_stock.get() on:input=move |ev| set_prod_stock.set(event_target_value(&ev)) />
                                </div>
                                <div class="field">
                                    <label>"Categoría"</label>
                                    <input class="input" prop:value=move || prod_cat.get() on:input=move |ev| set_prod_cat.set(event_target_value(&ev)) />
                                </div>
                            </div>
                            <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| create_prod.run(ev)>
                                "Publicar en tienda y MCP →"
                            </button>
                        </section>

                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Catálogo en vivo"</h2>
                            <div class="stack" style="gap:10px;">
                                {move || products.get().into_iter().map(|p| {
                                    let pid = p.product_id.clone();
                                    let tok = td.clone();
                                    view! {
                                        <div class="list-item">
                                            <div>
                                                <div style="font-weight:700;">{p.name.clone()}</div>
                                                <div class="muted" style="font-size:12px;">
                                                    {format!("{} · Stock: {}", p.category, p.stock.map(|s| s.to_string()).unwrap_or_else(|| "Ilimitado".into()))}
                                                </div>
                                            </div>
                                            <div class="row">
                                                <strong class="tnum" style="color:#1A3BB0;">{format_soles(p.price_cents)}</strong>
                                                <button type="button" class="btn btn-danger btn-sm" on:click=move |_| {
                                                    let t = tok.clone();
                                                    let id = pid.clone();
                                                    wasm_bindgen_futures::spawn_local(async move {
                                                        if let Ok(()) = api::delete_req(&format!("/api/v1/store/me/products/{id}"), &t).await {
                                                            on_toast.run("Producto retirado del catálogo.".into());
                                                            reload_all.run(());
                                                        }
                                                    });
                                                }>"Quitar"</button>
                                            </div>
                                        </div>
                                    }
                                }).collect_view()}
                            </div>
                        </section>
                    </div>
                }.into_any()
            }
            _ => {
                view! {
                    <div class="grid-2">
                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Facturación Electrónica OSE / SUNAT"</h2>
                            <p class="muted" style="margin:0;">"El token OSE se cifra con AES-256-GCM en formato v1 compatible con Node.js."</p>
                            <div class="field">
                                <label>"URL API OSE (Nubefact HTTPS)"</label>
                                <input class="input" placeholder="https://api.nubefact.com/api/v1/..." prop:value=move || ose_url.get() on:input=move |ev| set_ose_url.set(event_target_value(&ev)) />
                            </div>
                            <div class="field">
                                <label>"Token API OSE (solo escritura)"</label>
                                <input class="input" type="password" placeholder="Pega tu token API" prop:value=move || ose_token.get() on:input=move |ev| set_ose_token.set(event_target_value(&ev)) />
                            </div>
                            <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| save_ose.run(ev)>"Guardar credenciales OSE →"</button>
                        </section>

                        <section class="card stack">
                            <h2 style="margin:0;font-size:20px;">"Salud del Motor Rust & MCP"</h2>
                            {move || health.get().map(|h| view! {
                                <div class="card-soft stack" style="gap:6px;font-size:13px;">
                                    <div class="row-between"><span>"Motor:"</span><strong>{h.engine}</strong></div>
                                    <div class="row-between"><span>"Almacén:"</span><strong>{h.storage_mode}</strong></div>
                                    <div class="row-between"><span>"SSE activas / capacidad:"</span><strong class="tnum">{format!("{} / {}", h.active_sse_connections, h.max_sse_connections)}</strong></div>
                                    <div class="row-between"><span>"Uptime:"</span><strong class="tnum">{format!("{} s", h.uptime_seconds)}</strong></div>
                                </div>
                            })}
                            {move || audit_info.get().map(|a| view! {
                                <div class="row-between">
                                    <span class="muted">{format!("Bitácora {} ({} registros)", a.algorithm, a.entries)}</span>
                                    <span class=if a.ok { "badge b-ok" } else { "badge b-bad" }>
                                        {if a.ok { "Íntegra ✓" } else { "Alterada" }}
                                    </span>
                                </div>
                            })}
                            <div class="row">
                                <input class="input" style="flex:1;" prop:value=move || mcp_query.get() on:input=move |ev| set_mcp_query.set(event_target_value(&ev)) />
                                <button type="button" class="btn btn-primary" on:click=move |ev| run_mcp_search.run(ev)>"Probar MCP"</button>
                            </div>
                            {move || (!mcp_output.get().is_empty()).then(|| view! {
                                <div class="code-box">{move || mcp_output.get()}</div>
                            })}
                        </section>
                    </div>
                }.into_any()
            }
        }}
    }
}
