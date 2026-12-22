#![forbid(unsafe_code)]
//! `kuota-web` — Aplicación web/móvil 100 % Rust (Leptos 0.8 + WebAssembly)
//! alineada a `docs/DESIGN.md` y conectada en tiempo real al servidor Axum `kuota-server`.

pub mod api;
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

#[component]
pub fn App() -> impl IntoView {
    let (session, set_session) = signal::<Option<AuthResponse>>(None);
    let (toast_msg, set_toast_msg) = signal::<Option<String>>(None);

    let show_toast = Callback::new(move |msg: String| {
        set_toast_msg.set(Some(msg));
    });

    // Restaurar sesión guardada en sessionStorage si existe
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

    view! {
        <div class="app-shell">
            {move || match session.get() {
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
            }}

            {move || toast_msg.get().map(|msg| view! {
                <div class="toast" role="status" on:click=move |_| set_toast_msg.set(None)>
                    {msg}
                </div>
            })}
        </div>
    }
}
