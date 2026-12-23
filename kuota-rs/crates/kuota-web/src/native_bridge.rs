//! Puente 100 % seguro (`#![forbid(unsafe_code)]`) entre Leptos WASM (`kuota-web`)
//! y el plugin nativo Android JNI (`KuotaRustPlugin.kt` → `libkuota_android_jni.so`).

use js_sys::{Function, Object, Promise, Reflect};
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::JsFuture;

#[derive(Debug, Clone)]
pub struct NativeRustRuntime {
    pub android_jni_active: bool,
    pub label: String,
}

impl Default for NativeRustRuntime {
    fn default() -> Self {
        Self {
            android_jni_active: false,
            label: format!("WASM Rust · v{}", kuota_core::KUOTA_API_VERSION),
        }
    }
}

fn find_kuota_rust_plugin() -> Option<JsValue> {
    let win = web_sys::window()?;
    let cap = Reflect::get(&win, &JsValue::from_str("Capacitor")).ok()?;
    if cap.is_undefined() || cap.is_null() {
        return None;
    }
    let plugins = Reflect::get(&cap, &JsValue::from_str("Plugins")).ok()?;
    if plugins.is_undefined() || plugins.is_null() {
        return None;
    }
    let plugin = Reflect::get(&plugins, &JsValue::from_str("KuotaRust")).ok()?;
    if plugin.is_undefined() || plugin.is_null() {
        return None;
    }
    Some(plugin)
}

/// Consulta `window.Capacitor.Plugins.KuotaRust.engineInfo()` cuando la app corre dentro del APK Android.
pub async fn probe_native_runtime() -> NativeRustRuntime {
    let Some(plugin) = find_kuota_rust_plugin() else {
        return NativeRustRuntime::default();
    };
    let Ok(func_val) = Reflect::get(&plugin, &JsValue::from_str("engineInfo")) else {
        return NativeRustRuntime::default();
    };
    let Ok(func) = func_val.dyn_into::<Function>() else {
        return NativeRustRuntime::default();
    };
    let Ok(promise_val) = func.call1(&plugin, &Object::new()) else {
        return NativeRustRuntime::default();
    };
    let Ok(promise) = promise_val.dyn_into::<Promise>() else {
        return NativeRustRuntime::default();
    };
    let Ok(res) = JsFuture::from(promise).await else {
        return NativeRustRuntime::default();
    };
    let loaded = Reflect::get(&res, &JsValue::from_str("loaded"))
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let version = Reflect::get(&res, &JsValue::from_str("version"))
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_else(|| kuota_core::KUOTA_API_VERSION.into());
    if loaded {
        NativeRustRuntime {
            android_jni_active: true,
            label: format!("Android JNI Rust · {version}"),
        }
    } else {
        NativeRustRuntime::default()
    }
}
