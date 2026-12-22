use crate::api;
use kuota_core::{
    domain::{DniLookupResult, KycCapabilities, KycStatusRecord, LensScanResult, RucLookupResult},
    lens::inspect_gs1_gtin,
};
use leptos::prelude::*;

#[component]
pub fn LensKycPanel(
    token: String,
    on_toast: Callback<String>,
    on_catalog_changed: Callback<()>,
) -> impl IntoView {
    // Kuota Lens IA
    let (barcode, set_barcode) = signal("7750182002455".to_string());
    let (hint_text, set_hint_text) = signal(String::new());
    let (scan_result, set_scan_result) = signal::<Option<LensScanResult>>(None);
    let (confirm_price, set_confirm_price) = signal("4.50".to_string());
    let (confirm_stock, set_confirm_stock) = signal("24".to_string());

    // KYC Didit + Decolecta RENIEC/SUNAT
    let (caps, set_caps) = signal::<Option<KycCapabilities>>(None);
    let (kyc_status, set_kyc_status) = signal::<Option<KycStatusRecord>>(None);
    let (dni_input, set_dni_input) = signal("45123890".to_string());
    let (dni_result, set_dni_result) = signal::<Option<DniLookupResult>>(None);
    let (ruc_input, set_ruc_input) = signal("20131312955".to_string());
    let (ruc_result, set_ruc_result) = signal::<Option<RucLookupResult>>(None);

    let tok_init = token.clone();
    Effect::new(move |_| {
        let t = tok_init.clone();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(c) = api::get_json::<KycCapabilities>("/api/v1/onboarding/kyc-capabilities", None).await {
                set_caps.set(Some(c));
            }
            if let Ok(k) = api::get_json::<KycStatusRecord>("/api/v1/merchants/me/kyc", Some(&t)).await {
                set_kyc_status.set(Some(k));
            }
        });
    });

    let live_gs1 = Memo::new(move |_| inspect_gs1_gtin(&barcode.get()));

    let tok_scan = token.clone();
    let run_scan = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_scan.clone();
        let b = barcode.get_untracked();
        let h = hint_text.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, LensScanResult>(
                "/api/v1/store/me/products/ai-scan",
                Some(&t),
                &serde_json::json!({
                    "barcode": if b.trim().is_empty() { None } else { Some(b) },
                    "hint_text": if h.trim().is_empty() { None } else { Some(h) }
                }),
            )
            .await
            {
                Ok(res) => {
                    set_confirm_price.set(format!("{:.2}", res.suggested_price_cents as f64 / 100.0));
                    on_toast.run(format!("Kuota Lens detectó: {} ({}%)", res.suggested_name, res.confidence));
                    set_scan_result.set(Some(res));
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_confirm = token.clone();
    let run_confirm = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_confirm.clone();
        let Some(sr) = scan_result.get_untracked() else { return };
        let cents = (confirm_price.get_untracked().replace(',', ".").parse::<f64>().unwrap_or(0.0) * 100.0).round() as i64;
        let stock = confirm_stock.get_untracked().parse::<i32>().unwrap_or(12);
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/store/me/products/ai-confirm",
                Some(&t),
                &serde_json::json!({
                    "name": sr.suggested_name,
                    "price_cents": cents,
                    "stock": stock,
                    "category": sr.category,
                    "description": sr.description,
                    "gtin": sr.gtin,
                    "brand": sr.brand,
                    "presentation": sr.presentation
                }),
            )
            .await
            {
                Ok(_) => {
                    on_toast.run("Producto publicado al catálogo y grafo GS1 enriquecido.".into());
                    set_scan_result.set(None);
                    on_catalog_changed.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let run_dni = Callback::new(move |_: web_sys::MouseEvent| {
        let d = dni_input.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::get_json::<DniLookupResult>(&format!("/api/v1/onboarding/reniec/{d}"), None).await {
                Ok(r) => {
                    on_toast.run(format!("RENIEC verificado: {}", r.full_name));
                    set_dni_result.set(Some(r));
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let run_ruc = Callback::new(move |_: web_sys::MouseEvent| {
        let r = ruc_input.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::get_json::<RucLookupResult>(&format!("/api/v1/onboarding/sunat/{r}"), None).await {
                Ok(res) => {
                    on_toast.run(format!("SUNAT {}: {}", res.estado, res.razon_social));
                    set_ruc_result.set(Some(res));
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_kyc = token.clone();
    let start_kyc = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_kyc.clone();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, KycStatusRecord>(
                "/api/v1/merchants/me/kyc/start",
                Some(&t),
                &serde_json::json!({}),
            )
            .await
            {
                Ok(k) => {
                    on_toast.run(format!("Sesión KYC iniciada ({})", k.provider));
                    set_kyc_status.set(Some(k));
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    view! {
        <div class="grid-2">
            <section class="card stack">
                <div class="row-between">
                    <h2 style="margin:0;font-size:19px;">"Kuota Lens IA · GS1 GTIN"</h2>
                    <span class=move || if live_gs1.get().is_some() { "badge b-ok" } else { "badge b-warn" }>
                        {move || live_gs1.get().map(|g| g.origin).unwrap_or_else(|| "EAN / Texto".into())}
                    </span>
                </div>
                <p class="muted" style="margin:0;font-size:13px;">
                    "Estándar global GS1 Mod-10 (rechaza RUCs y celulares) + grafo retail Perú 775 + Gemini Vision."
                </p>
                <div class="row">
                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                        set_barcode.set("7750182002455".into());
                    }>"Gloria 400g"</button>
                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                        set_barcode.set("7750182001052".into());
                    }>"Inca Kola 500ml"</button>
                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                        set_barcode.set("7750885001205".into());
                    }>"Altomayo 200g"</button>
                </div>
                <div class="field">
                    <label>"Código de barras GS1 (EAN-8 / UPC-A / EAN-13 / GTIN-14)"</label>
                    <input class="input" prop:value=move || barcode.get() on:input=move |ev| set_barcode.set(event_target_value(&ev)) />
                </div>
                <div class="field">
                    <label>"Descripción o etiqueta OCR (opcional)"</label>
                    <input class="input" placeholder="Ej. Polera Oversize French Terry Negra L" prop:value=move || hint_text.get() on:input=move |ev| set_hint_text.set(event_target_value(&ev)) />
                </div>
                <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| run_scan.run(ev)>
                    "Identificar con Kuota Lens IA →"
                </button>

                {move || scan_result.get().map(|sr| view! {
                    <div class="card-soft stack" style="gap:10px;">
                        <div class="row-between">
                            <strong>{sr.suggested_name.clone()}</strong>
                            <span class="badge b-ok">{format!("{}% · {}", sr.confidence, sr.engine)}</span>
                        </div>
                        <div class="muted" style="font-size:12.5px;">
                            {format!("Categoría: {} · {}", sr.category, sr.description)}
                        </div>
                        {sr.digital_link_uri.map(|u| view! {
                            <div style="font-size:11.5px;color:#1A3BB0;">{format!("GS1 Digital Link: {u}")}</div>
                        })}
                        {sr.duplicate_product_id.map(|dup| view! {
                            <div class="badge b-warn">{format!("Ya existe presentación similar ({dup})")}</div>
                        })}
                        <div class="grid-2">
                            <div class="field">
                                <label>"Precio sugerido (S/)"</label>
                                <input class="input" prop:value=move || confirm_price.get() on:input=move |ev| set_confirm_price.set(event_target_value(&ev)) />
                            </div>
                            <div class="field">
                                <label>"Stock inicial"</label>
                                <input class="input" prop:value=move || confirm_stock.get() on:input=move |ev| set_confirm_stock.set(event_target_value(&ev)) />
                            </div>
                        </div>
                        <button type="button" class="btn btn-ok btn-lg" on:click=move |ev| run_confirm.run(ev)>
                            "Confirmar y publicar en catálogo →"
                        </button>
                    </div>
                })}
            </section>

            <section class="card stack">
                <h2 style="margin:0;font-size:19px;">"KYC Didit + Decolecta RENIEC & SUNAT"</h2>
                {move || caps.get().map(|c| view! {
                    <div class="row" style="flex-wrap:wrap;">
                        <span class=if c.reniec_live { "badge b-ok" } else { "badge b-brand" }>
                            {format!("RENIEC: {}", c.reniec_provider)}
                        </span>
                        <span class=if c.didit_live { "badge b-ok" } else { "badge b-brand" }>
                            {if c.didit_live { "Didit LIVE" } else { "Didit SANDBOX" }}
                        </span>
                        <span class=if c.ocr_live { "badge b-ok" } else { "badge b-brand" }>
                            {format!("Lens: {}", c.ocr_provider)}
                        </span>
                        <span class=if c.postgres_live { "badge b-ok" } else { "badge b-warn" }>
                            {if c.postgres_live { format!("PostgreSQL ({} mig.)", c.migrations_applied) } else { "Memoria local".into() }}
                        </span>
                    </div>
                })}

                <div class="field">
                    <label>"Validar DNI (RENIEC Decolecta)"</label>
                    <div class="row">
                        <input class="input" style="flex:1;" prop:value=move || dni_input.get() on:input=move |ev| set_dni_input.set(event_target_value(&ev)) />
                        <button type="button" class="btn btn-primary" on:click=move |ev| run_dni.run(ev)>"Consultar"</button>
                    </div>
                </div>
                {move || dni_result.get().map(|d| view! {
                    <div class="card-soft" style="font-size:13px;">
                        <strong>{d.full_name}</strong>
                        <div class="muted">{format!("DNI {} · Fuente: {} {}", d.dni, d.source, if d.cached { "(caché)" } else { "" })}</div>
                    </div>
                })}

                <div class="field">
                    <label>"Validar RUC (SUNAT Módulo 11 + Decolecta)"</label>
                    <div class="row">
                        <input class="input" style="flex:1;" prop:value=move || ruc_input.get() on:input=move |ev| set_ruc_input.set(event_target_value(&ev)) />
                        <button type="button" class="btn btn-primary" on:click=move |ev| run_ruc.run(ev)>"Validar"</button>
                    </div>
                </div>
                {move || ruc_result.get().map(|r| view! {
                    <div class="card-soft" style="font-size:13px;">
                        <strong>{r.razon_social}</strong>
                        <div class="muted">{format!("RUC {} · {} / {} · {}", r.ruc, r.estado, r.condicion, r.source)}</div>
                    </div>
                })}

                <div class="card-soft stack" style="gap:8px;">
                    <div class="row-between">
                        <strong>"Verificación biométrica Didit v3"</strong>
                        <span class=move || match kyc_status.get().map(|k| k.status).as_deref() {
                            Some("APPROVED") => "badge b-ok",
                            Some("DECLINED") => "badge b-bad",
                            Some("IN_PROGRESS") => "badge b-warn",
                            _ => "badge b-brand",
                        }>
                            {move || kyc_status.get().map(|k| k.status).unwrap_or_else(|| "NOT_STARTED".into())}
                        </span>
                    </div>
                    {move || kyc_status.get().and_then(|k| k.session_id).map(|sid| view! {
                        <div class="muted" style="font-size:12px;">{format!("Sesión: {sid}")}</div>
                    })}
                    <button type="button" class="btn btn-primary" on:click=move |ev| start_kyc.run(ev)>
                        "Iniciar / continuar verificación Didit →"
                    </button>
                </div>
            </section>
        </div>
    }
}
