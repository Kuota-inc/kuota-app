use crate::api;
use kuota_core::domain::ContentPostRecord;
use leptos::prelude::*;
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
struct PostsResp {
    items: Vec<ContentPostRecord>,
}

#[component]
pub fn ContenidoSuiteView(on_toast: Callback<String>) -> impl IntoView {
    let (posts, set_posts) = signal::<Vec<ContentPostRecord>>(vec![]);
    let (topic, set_topic) = signal("Ahorro del 2.45% frente a POS tradicional en Gamarra".to_string());
    let (channel, set_channel) = signal("LINKEDIN".to_string());
    let (title, set_title) = signal(String::new());
    let (hook, set_hook) = signal(String::new());
    let (body, set_body) = signal(String::new());

    let reload = Callback::new(move |_: ()| {
        wasm_bindgen_futures::spawn_local(async move {
            if let Ok(r) = api::get_json::<PostsResp>("/api/v1/contenido/posts", None).await {
                set_posts.set(r.items);
            }
        });
    });
    Effect::new(move |_| reload.run(()));

    let gen_copy = Callback::new(move |_: web_sys::MouseEvent| {
        let tp = topic.get_untracked();
        let ch = channel.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, serde_json::Value>(
                "/api/v1/contenido/generate",
                None,
                &serde_json::json!({ "topic": tp, "channel": ch }),
            )
            .await
            {
                Ok(v) => {
                    set_title.set(v["draft"]["title"].as_str().unwrap_or("").into());
                    set_hook.set(v["draft"]["hook"].as_str().unwrap_or("").into());
                    set_body.set(v["draft"]["body"].as_str().unwrap_or("").into());
                    on_toast.run(format!(
                        "Copy generado ({})",
                        v["engine"].as_str().unwrap_or("IA")
                    ));
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    let save_post = Callback::new(move |_: web_sys::MouseEvent| {
        let t = title.get_untracked();
        let h = hook.get_untracked();
        let b = body.get_untracked();
        let ch = channel.get_untracked();
        wasm_bindgen_futures::spawn_local(async move {
            match api::post_json::<_, ContentPostRecord>(
                "/api/v1/contenido/posts",
                None,
                &serde_json::json!({ "title": t, "hook": h, "body": b, "channel": ch }),
            )
            .await
            {
                Ok(p) => {
                    set_title.set(String::new());
                    set_hook.set(String::new());
                    set_body.set(String::new());
                    on_toast.run(format!("Publicación guardada: {}", p.title));
                    reload.run(());
                }
                Err(e) => on_toast.run(e),
            }
        });
    });

    view! {
        <div class="grid-2">
            <section class="card stack">
                <h2 style="margin:0;font-size:19px;">"Kuota Contenido · Estudio IA en Rust"</h2>
                <div class="grid-2">
                    <div class="field">
                        <label>"Canal"</label>
                        <select class="input" on:change=move |ev| set_channel.set(event_target_value(&ev))>
                            <option value="LINKEDIN" selected=true>"LinkedIn"</option>
                            <option value="TIKTOK">"TikTok"</option>
                            <option value="INSTAGRAM">"Instagram"</option>
                            <option value="WHATSAPP_STATUS">"WhatsApp Status"</option>
                        </select>
                    </div>
                    <div class="field">
                        <label>"Tema de campaña"</label>
                        <input class="input" prop:value=move || topic.get() on:input=move |ev| set_topic.set(event_target_value(&ev)) />
                    </div>
                </div>
                <button type="button" class="btn btn-secondary" on:click=move |ev| gen_copy.run(ev)>"✨ Generar borrador con IA"</button>
                <div class="field"><label>"Título"</label><input class="input" prop:value=move || title.get() on:input=move |ev| set_title.set(event_target_value(&ev)) /></div>
                <div class="field"><label>"Hook inicial"</label><input class="input" prop:value=move || hook.get() on:input=move |ev| set_hook.set(event_target_value(&ev)) /></div>
                <div class="field"><label>"Cuerpo"</label><textarea class="textarea" prop:value=move || body.get() on:input=move |ev| set_body.set(event_target_value(&ev)) /></div>
                <button type="button" class="btn btn-primary btn-lg" on:click=move |ev| save_post.run(ev)>"Guardar en tablero editorial →"</button>
            </section>

            <section class="card stack">
                <h2 style="margin:0;font-size:19px;">"Calendario & Kanban Editorial"</h2>
                <div class="stack" style="gap:10px;">
                    {move || posts.get().into_iter().map(|p| {
                        let pid = p.id.clone();
                        let published = p.status == "PUBLISHED";
                        view! {
                            <div class="card-soft stack" style="gap:6px;">
                                <div class="row-between">
                                    <strong>{p.title}</strong>
                                    <span class=if published { "badge b-ok" } else { "badge b-brand" }>{format!("{} · {}", p.channel, p.status)}</span>
                                </div>
                                <div style="font-size:13px;font-weight:600;color:#1A3BB0;">{p.hook}</div>
                                <div class="muted" style="font-size:12.5px;">{p.body}</div>
                                {(!published).then(|| view! {
                                    <button type="button" class="btn btn-ok btn-sm" style="align-self:flex-start;" on:click=move |_| {
                                        let id = pid.clone();
                                        wasm_bindgen_futures::spawn_local(async move {
                                            if api::post_json::<_, ContentPostRecord>(
                                                &format!("/api/v1/contenido/posts/{id}/status"),
                                                None,
                                                &serde_json::json!({ "status": "PUBLISHED" }),
                                            ).await.is_ok() {
                                                on_toast.run("Marcado como PUBLISHED.".into());
                                                reload.run(());
                                            }
                                        });
                                    }>"Marcar publicado ✓"</button>
                                })}
                            </div>
                        }
                    }).collect_view()}
                </div>
            </section>
        </div>
    }
}
