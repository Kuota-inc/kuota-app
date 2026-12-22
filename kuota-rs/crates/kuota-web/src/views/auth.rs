use crate::api;
use kuota_core::{
    domain::{AuthResponse, UserRole},
    pin_policy::pin_problem,
    KUOTA_API_VERSION,
};
use leptos::prelude::*;

#[component]
pub fn AuthScreen(
    on_login: Callback<AuthResponse>,
    on_toast: Callback<String>,
) -> impl IntoView {
    let (role, set_role) = signal(UserRole::Merchant);
    let (is_register, set_is_register) = signal(false);
    let (phone, set_phone) = signal(String::from("999111222"));
    let (pin, set_pin) = signal(String::from("847295"));
    let (full_name, set_full_name) = signal(String::new());
    let (business_name, set_business_name) = signal(String::new());
    let (dni, set_dni) = signal(String::new());
    let (ruc, set_ruc) = signal(String::new());
    let (busy, set_busy) = signal(false);
    let (err_msg, set_err_msg) = signal::<Option<String>>(None);

    let select_role = move |next: UserRole| {
        set_role.set(next);
        set_err_msg.set(None);
        if !is_register.get_untracked() {
            set_phone.set(match next {
                UserRole::Merchant => "999111222".into(),
                UserRole::Buyer => "999888777".into(),
            });
            set_pin.set("847295".into());
        }
    };

    let submit = move |_| {
        set_err_msg.set(None);
        let cur_role = role.get_untracked();
        let cur_phone = phone.get_untracked();
        let cur_pin = pin.get_untracked();
        let reg = is_register.get_untracked();

        if reg
            && let Some(prob) = pin_problem(
                &cur_pin,
                Some(&dni.get_untracked()),
                Some(&cur_phone),
            )
        {
            set_err_msg.set(Some(prob.to_string()));
            return;
        }

        set_busy.set(true);
        let name_v = full_name.get_untracked();
        let biz_v = business_name.get_untracked();
        let dni_v = dni.get_untracked();
        let ruc_v = ruc.get_untracked();

        wasm_bindgen_futures::spawn_local(async move {
            let res = if reg {
                api::register_account(serde_json::json!({
                    "role": cur_role,
                    "phone": cur_phone,
                    "pin": cur_pin,
                    "full_name": name_v,
                    "business_name": if biz_v.trim().is_empty() { None } else { Some(biz_v) },
                    "dni": if dni_v.trim().is_empty() { None } else { Some(dni_v) },
                    "ruc": if ruc_v.trim().is_empty() { None } else { Some(ruc_v) },
                }))
                .await
            } else {
                api::login(cur_role, &cur_phone, &cur_pin).await
            };
            set_busy.set(false);
            match res {
                Ok(auth) => {
                    on_toast.run("¡Bienvenido a Kuota App Rust!".into());
                    on_login.run(auth);
                }
                Err(e) => set_err_msg.set(Some(e)),
            }
        });
    };

    let quick_demo = move |target_role: UserRole| {
        let p = match target_role {
            UserRole::Merchant => "999111222",
            UserRole::Buyer => "999888777",
        };
        set_busy.set(true);
        set_err_msg.set(None);
        wasm_bindgen_futures::spawn_local(async move {
            let res = api::login(target_role, p, "847295").await;
            set_busy.set(false);
            match res {
                Ok(auth) => {
                    on_toast.run(match target_role {
                        UserRole::Merchant => "Sesión comercio activa (Moda Gamarra Studio)".into(),
                        UserRole::Buyer => "Sesión comprador activa (Ana Torres)".into(),
                    });
                    on_login.run(auth);
                }
                Err(e) => set_err_msg.set(Some(e)),
            }
        });
    };

    view! {
        <div class="stack" style="max-width:520px;margin:16px auto 0;">
            <div class="card-hero">
                <div class="row-between">
                    <div class="brand-row">
                        <div class="brand-dot" style="background:#FFFEFF;color:#1A3BB0;">"K"</div>
                        <span class="brand-name" style="font-size:22px;">"Kuota"</span>
                    </div>
                    <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;">
                        {format!("Rust Full-Stack v{KUOTA_API_VERSION}")}
                    </span>
                </div>
                <h1 style="margin:16px 0 8px;font-size:28px;line-height:1.15;">
                    "Valida Yape, cobra al 1 % y compra con agentes IA."
                </h1>
                <p class="hero-muted" style="margin:0;">
                    "100 % Rust de extremo a extremo: Axum + Tokio SSE + Leptos WebAssembly · Cero custodia 360 Pay."
                </p>
                <div class="row" style="margin-top:16px;">
                    <button
                        type="button"
                        class="btn btn-on-dark btn-sm"
                        disabled=move || busy.get()
                        on:click=move |_| quick_demo(UserRole::Merchant)
                    >
                        "Entrar demo Comercio →"
                    </button>
                    <button
                        type="button"
                        class="btn btn-sm"
                        style="background:rgba(255,254,255,0.16);color:#FFFEFF;border-color:rgba(255,254,255,0.3);"
                        disabled=move || busy.get()
                        on:click=move |_| quick_demo(UserRole::Buyer)
                    >
                        "Entrar demo Comprador →"
                    </button>
                </div>
            </div>

            <div class="card stack">
                <div class="row-between">
                    <h2 style="margin:0;font-size:20px;">
                        {move || if is_register.get() { "Crear cuenta" } else { "Iniciar sesión" }}
                    </h2>
                    <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        on:click=move |_| {
                            set_is_register.update(|v| *v = !*v);
                            set_err_msg.set(None);
                        }
                    >
                        {move || if is_register.get() { "Ya tengo cuenta" } else { "Crear cuenta nueva" }}
                    </button>
                </div>

                <div class="grid-2">
                    <button
                        type="button"
                        class=move || if role.get() == UserRole::Merchant { "btn btn-primary" } else { "btn btn-secondary" }
                        on:click=move |_| select_role(UserRole::Merchant)
                    >
                        "Soy comercio"
                    </button>
                    <button
                        type="button"
                        class=move || if role.get() == UserRole::Buyer { "btn btn-primary" } else { "btn btn-secondary" }
                        on:click=move |_| select_role(UserRole::Buyer)
                    >
                        "Quiero comprar"
                    </button>
                </div>

                {move || is_register.get().then(|| view! {
                    <div class="stack">
                        <div class="field">
                            <label>"Nombre completo"</label>
                            <input
                                class="input"
                                placeholder="Ej. María Quispe"
                                prop:value=move || full_name.get()
                                on:input=move |ev| set_full_name.set(event_target_value(&ev))
                            />
                        </div>
                        {move || (role.get() == UserRole::Merchant).then(|| view! {
                            <div class="stack">
                                <div class="field">
                                    <label>"Nombre de tu negocio"</label>
                                    <input
                                        class="input"
                                        placeholder="Ej. Confecciones Lima"
                                        prop:value=move || business_name.get()
                                        on:input=move |ev| set_business_name.set(event_target_value(&ev))
                                    />
                                </div>
                                <div class="grid-2">
                                    <div class="field">
                                        <label>"DNI titular (8 dígitos)"</label>
                                        <input
                                            class="input"
                                            maxlength="8"
                                            placeholder="45123890"
                                            prop:value=move || dni.get()
                                            on:input=move |ev| set_dni.set(event_target_value(&ev))
                                        />
                                    </div>
                                    <div class="field">
                                        <label>"RUC SUNAT (opcional)"</label>
                                        <input
                                            class="input"
                                            maxlength="11"
                                            placeholder="20131312955"
                                            prop:value=move || ruc.get()
                                            on:input=move |ev| set_ruc.set(event_target_value(&ev))
                                        />
                                    </div>
                                </div>
                            </div>
                        })}
                    </div>
                })}

                <div class="grid-2">
                    <div class="field">
                        <label>"Celular Perú (9 dígitos)"</label>
                        <input
                            class="input"
                            maxlength="9"
                            placeholder="999111222"
                            prop:value=move || phone.get()
                            on:input=move |ev| set_phone.set(event_target_value(&ev))
                        />
                    </div>
                    <div class="field">
                        <label>"PIN de seguridad (6 dígitos)"</label>
                        <input
                            class="input"
                            type="password"
                            maxlength="6"
                            placeholder="••••••"
                            prop:value=move || pin.get()
                            on:input=move |ev| set_pin.set(event_target_value(&ev))
                        />
                    </div>
                </div>

                {move || err_msg.get().map(|e| view! {
                    <div class="badge b-bad" style="padding:10px 14px;border-radius:14px;">{e}</div>
                })}

                <button
                    type="button"
                    class="btn btn-primary btn-lg"
                    disabled=move || busy.get()
                    on:click=submit
                >
                    {move || if busy.get() {
                        "Verificando PIN (scrypt)…"
                    } else if is_register.get() {
                        "Crear cuenta en Kuota Rust →"
                    } else {
                        "Ingresar con mi PIN →"
                    }}
                </button>

                <p class="muted" style="margin:0;text-align:center;">
                    "Credenciales demo · Comercio: 999111222 · Comprador: 999888777 · PIN: 847295"
                </p>
            </div>
        </div>
    }
}
