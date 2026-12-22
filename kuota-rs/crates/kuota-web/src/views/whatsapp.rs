use crate::api;
use kuota_core::domain::{AgentConfigRecord, AgentConversationMessage};
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct ConvListResp {
    items: Vec<AgentConversationMessage>,
}

#[component]
pub fn WhatsAppAgentPanel(
    token: String,
    on_toast: Callback<String>,
) -> impl IntoView {
    let (cfg, set_cfg) = signal::<Option<AgentConfigRecord>>(None);
    let (convs, set_convs) = signal::<Vec<AgentConversationMessage>>(vec![]);

    let (bot_name, set_bot_name) = signal("Rocki".to_string());
    let (hours, set_hours) = signal("09:00-21:00".to_string());
    let (phone_id, set_phone_id) = signal(String::new());
    let (meta_token, set_meta_token) = signal(String::new());

    let (sim_phone, set_sim_phone) = signal("51987654321".to_string());
    let (sim_text, set_sim_text) = signal("Hola! Qué polos Pima tienes disponibles?".to_string());

    let tok_load = token.clone();
    let reload = Callback::new(move |_: ()| {
        let t = tok_load.clone();
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(c) = api::get_json::<AgentConfigRecord>("/api/v1/agent/config", Some(&t)).await {
                set_bot_name.set(c.bot_name.clone());
                set_hours.set(c.business_hours.clone());
                set_phone_id.set(c.phone_number_id.clone().unwrap_or_default());
                set_cfg.set(Some(c));
            }
            if let Ok(list) = api::get_json::<ConvListResp>("/api/v1/agent/conversations", Some(&t)).await {
                set_convs.set(list.items);
            }
        });
    });

    Effect::new(move |_| {
        reload.run(());
    });

    let tok_save = token.clone();
    let save_cfg = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_save.clone();
        let bn = bot_name.get_untracked();
        let hr = hours.get_untracked();
        let pid = phone_id.get_untracked();
        let mtok = meta_token.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::put_json::<_, AgentConfigRecord>(
                "/api/v1/agent/config",
                Some(&t),
                &serde_json::json!({
                    "bot_name": bn,
                    "business_hours": hr,
                    "phone_number_id": pid,
                    "meta_access_token": if mtok.trim().is_empty() { None } else { Some(mtok) },
                    "ai_disclosure_enabled": true,
                    "auto_reconcile_vouchers": true
                }),
            )
            .await
            {
                Ok(updated) => {
                    set_meta_token.set(String::new());
                    set_cfg.set(Some(updated));
                    on_toast.run("Configuración WhatsApp Cloud API cifrada (AES-256-GCM) y guardada.".into());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let tok_sim = token.clone();
    let run_sim = Callback::new(move |_: web_sys::MouseEvent| {
        let t = tok_sim.clone();
        let p = sim_phone.get_untracked();
        let txt = sim_text.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/agent/simulate-inbound",
                Some(&t),
                &serde_json::json!({ "customer_phone": p, "text": txt }),
            )
            .await
            {
                Ok(v) => {
                    if let Some(vid) = v["voucher_id"].as_str() {
                        on_toast.run(format!("Rocki IA detectó un comprobante y lo envió a Conciliación ({vid})."));
                    } else {
                        on_toast.run("Rocki IA respondió con catálogo y link 360 Pay.".into());
                    }
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    view! {
        <div class="grid-2">
            <section class="card stack">
                <div class="row-between">
                    <h2 style="margin:0;font-size:19px;">"Agente WhatsApp · Rocki IA"</h2>
                    <span class=move || if cfg.get().is_some_and(|c| c.meta_connected) { "badge b-ok" } else { "badge b-brand" }>
                        {move || if cfg.get().is_some_and(|c| c.meta_connected) { "Meta Cloud Conectado" } else { "Modo Sandbox" }}
                    </span>
                </div>
                <p class="muted" style="margin:0;font-size:13px;">
                    "Webhook oficial Meta Graph API v21.0 con firma X-Hub-Signature-256, aviso Ley 29733 en primer mensaje y captura automática de vouchers."
                </p>
                <div class="grid-2">
                    <div class="field">
                        <label>"Nombre del asistente"</label>
                        <input class="input" prop:value=move || bot_name.get() on:input=move |ev| set_bot_name.set(event_target_value(&ev)) />
                    </div>
                    <div class="field">
                        <label>"Horario de atención"</label>
                        <input class="input" prop:value=move || hours.get() on:input=move |ev| set_hours.set(event_target_value(&ev)) />
                    </div>
                </div>
                <div class="field">
                    <label>"Meta Phone Number ID"</label>
                    <input class="input" placeholder="Ej. 109823746123" prop:value=move || phone_id.get() on:input=move |ev| set_phone_id.set(event_target_value(&ev)) />
                </div>
                <div class="field">
                    <label>"Meta Access Token (solo escritura · cifrado AES-256-GCM)"</label>
                    <input class="input" type="password" placeholder="EAA..." prop:value=move || meta_token.get() on:input=move |ev| set_meta_token.set(event_target_value(&ev)) />
                </div>
                <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| save_cfg.run(ev)>
                    "Guardar configuración WhatsApp →"
                </button>
            </section>

            <section class="card stack">
                <h2 style="margin:0;font-size:19px;">"Simulador en vivo de Rocki IA"</h2>
                <div class="row">
                    <button type="button" class="btn btn-secondary btn-sm" on:click=move |_| {
                        set_sim_text.set("Hola! Qué polos Pima tienes disponibles?".into());
                    }>"Consulta catálogo"</button>
                    <button type="button" class="btn btn-ok btn-sm" on:click=move |_| {
                        set_sim_text.set("Envío voucher Yape S/ 89.00 Cód. seguridad: 731 Pagador: Luis Vargas".into());
                    }>"Enviar voucher Yape"</button>
                </div>
                <div class="field">
                    <label>"Celular cliente"</label>
                    <input class="input" prop:value=move || sim_phone.get() on:input=move |ev| set_sim_phone.set(event_target_value(&ev)) />
                </div>
                <div class="field">
                    <label>"Mensaje entrante"</label>
                    <textarea class="textarea" prop:value=move || sim_text.get() on:input=move |ev| set_sim_text.set(event_target_value(&ev)) />
                </div>
                <button type="button" class="btn btn-primary" on:click=move |ev| run_sim.run(ev)>
                    "Probar respuesta de Rocki IA →"
                </button>

                <div class="stack" style="gap:8px;max-height:300px;overflow-y:auto;">
                    {move || convs.get().into_iter().take(8).map(|m| {
                        let is_out = m.direction == "OUTBOUND";
                        view! {
                            <div class="card-soft" style=if is_out { "border-left:3px solid #1A3BB0;" } else { "border-left:3px solid #047857;" }>
                                <div class="row-between" style="font-size:11.5px;">
                                    <strong>{if is_out { "Rocki IA" } else { "Cliente WhatsApp" }}</strong>
                                    <span class="muted">{m.customer_phone}</span>
                                </div>
                                <div style="font-size:13px;white-space:pre-line;margin-top:4px;">{m.text}</div>
                            </div>
                        }
                    }).collect_view()}
                </div>
            </section>
        </div>
    }
}
