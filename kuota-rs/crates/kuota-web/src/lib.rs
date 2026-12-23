#![forbid(unsafe_code)]
//! `kuota-web` — Ecosistema Kuota 100 % Rust (Leptos 0.8 + WebAssembly)
//! Incluye Kuota App (Comercio + Comprador), Kuota Studio, Kuota Office, Kuota Growth,
//! Kuota Contenido, Kuota CX Voice y Kuota Arch (Archify), alineado a `docs/DESIGN.md`.

pub mod api;
pub mod native_bridge;
pub mod views;

use kuota_core::domain::{AuthResponse, UserRole};
use leptos::prelude::*;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn start_app() {
    console_error_panic_hook::set_once();
    let document = web_sys::window()
        .and_then(|w| w.document())
        .expect("DOM no disponible");
    if let Some(root) = document.get_element_by_id("kuota-root") {
        root.set_inner_html("");
        mount_to(root.unchecked_into(), App).forget();
    }
}

fn initial_surface_from_hash() -> String {
    let hash = web_sys::window()
        .and_then(|w| w.location().hash().ok())
        .unwrap_or_default();
    match hash.trim_start_matches('#') {
        "studio" => "studio".into(),
        "office" => "office".into(),
        "growth" => "growth".into(),
        "contenido" => "contenido".into(),
        "cx" => "cx".into(),
        "archify" | "arch" => "archify".into(),
        _ => "app".into(),
    }
}

#[component]
pub fn App() -> impl IntoView {
    let (surface, set_surface) = signal(initial_surface_from_hash());
    let (session, set_session) = signal::<Option<AuthResponse>>(None);
    let (toast_msg, set_toast_msg) = signal::<Option<String>>(None);
    let (runtime_badge, set_runtime_badge) = signal(native_bridge::NativeRustRuntime::default());

    Effect::new(move |_| {
        wasm_bindgen_futures::spawn_local(async move {
            set_runtime_badge.set(native_bridge::probe_native_runtime().await);
        });
    });

    let show_toast = Callback::new(move |msg: String| {
        set_toast_msg.set(Some(msg));
    });

    Effect::new(move |_| {
        if let Some(tok) = api::load_saved_token() {
            wasm_bindgen_futures::spawn_local(async move {
                if let Ok(auth) = api::get_me(&tok).await {
                    set_session.set(Some(auth));
                } else {
                    api::clear_saved_token();
                }
            });
        }
    });

    let on_login = Callback::new(move |auth: AuthResponse| {
        api::save_token(&auth.token);
        set_session.set(Some(auth));
    });

    let on_logout = Callback::new(move |_: ()| {
        if let Some(s) = session.get_untracked() {
            let tok = s.token;
            wasm_bindgen_futures::spawn_local(async move {
                let _ = api::logout(&tok).await;
            });
        }
        api::clear_saved_token();
        set_session.set(None);
        set_toast_msg.set(Some("Sesión cerrada correctamente.".into()));
    });

    let landing_href = api::api_url("/landing");

    view! {
        <div class="app-shell">
            <div class="row-between" style="flex-wrap:wrap;gap:8px;margin-bottom:12px;">
                <div class="row" style="flex-wrap:wrap;gap:6px;">
                    <button type="button" class=move || if surface.get() == "app" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("app".into())>"Kuota App"</button>
                    <button type="button" class=move || if surface.get() == "studio" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("studio".into())>"Studio"</button>
                    <button type="button" class=move || if surface.get() == "office" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("office".into())>"Office"</button>
                    <button type="button" class=move || if surface.get() == "growth" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("growth".into())>"Growth"</button>
                    <button type="button" class=move || if surface.get() == "contenido" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("contenido".into())>"Contenido"</button>
                    <button type="button" class=move || if surface.get() == "cx" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("cx".into())>"CX Voice"</button>
                    <button type="button" class=move || if surface.get() == "archify" { "tab active" } else { "tab" } on:click=move |_| set_surface.set("archify".into())>"Archify"</button>
                </div>
                <div class="row" style="gap:6px;align-items:center;">
                    <span class="pill" title="Motor de ejecución 100 % Rust">
                        {move || runtime_badge.get().label}
                    </span>
                    <a class="btn btn-secondary btn-sm" href=landing_href target="_blank">"Landing kuota.pro ↗"</a>
                </div>
            </div>

            {move || match surface.get().as_str() {
                "studio" => view! { <views::studio::StudioSuiteView on_toast=show_toast /> }.into_any(),
                "office" => view! { <views::office::OfficeSuiteView on_toast=show_toast /> }.into_any(),
                "growth" => view! { <views::growth::GrowthSuiteView on_toast=show_toast /> }.into_any(),
                "contenido" => view! { <views::contenido::ContenidoSuiteView on_toast=show_toast /> }.into_any(),
                "cx" => view! { <views::cx::CxSuiteView on_toast=show_toast /> }.into_any(),
                "archify" => view! { <views::archify::ArchifySuiteView on_toast=show_toast /> }.into_any(),
                _ => match session.get() {
                    None => view! {
                        <views::auth::AuthScreen on_login=on_login on_toast=show_toast />
                    }.into_any(),
                    Some(auth) => match auth.role {
                        UserRole::Merchant => view! {
                            <views::merchant::MerchantShell auth=auth on_logout=on_logout on_toast=show_toast />
                        }.into_any(),
                        UserRole::Buyer => view! {
                            <views::buyer::BuyerShell auth=auth on_logout=on_logout on_toast=show_toast />
                        }.into_any(),
                    }
                }
            }}

            {move || toast_msg.get().map(|msg| view! {
                <div class="toast" role="status" on:click=move |_| set_toast_msg.set(None)>
                    {msg}
                </div>
            })}
        </div>
    }
}
