//! Puente nativo Android JNI (`libkuota_android_jni.so`) para `pe.kuota.app.KuotaRustBridge`.
//! Ejecuta en código máquina nativo ARM64/ARMv7/x86_64 el motor `kuota-core` directamente
//! dentro de `KuotaNotificationService` (Validador Yape/Plin), escáner GS1, RUC y calculadora KuotaPay.

use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jint, jlong, jstring, JNI_FALSE, JNI_TRUE};
use jni::JNIEnv;
use kuota_core::{
    identity::{validate_dni, validate_ruc},
    lens::inspect_gs1_gtin,
    notification::classify_payment_notification,
    pricing::compute_fees,
    reconciliation::parse_voucher_text,
    KUOTA_API_VERSION,
};

fn read_jstring(env: &mut JNIEnv, input: JString) -> String {
    env.get_string(&input)
        .map(|s| s.into())
        .unwrap_or_default()
}

fn to_jstring(env: &mut JNIEnv, s: &str) -> jstring {
    env.new_string(s)
        .map(|js| js.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// Pure Rust helper probado por cargo test antes de exportar por JNI.
pub fn classify_notification_json_str(title: &str, text: &str, package_name: &str) -> String {
    let res = classify_payment_notification(title, text, package_name);
    serde_json::to_string(&res).unwrap_or_else(|_| "{}".into())
}

pub fn inspect_gtin_json_str(raw: &str) -> String {
    match inspect_gs1_gtin(raw) {
        Some(info) => serde_json::to_string(&info).unwrap_or_else(|_| "null".into()),
        None => "null".into(),
    }
}

pub fn compute_fees_json_str(amount_cents: i64, fee_bps: i64) -> String {
    let res = compute_fees(amount_cents, fee_bps);
    serde_json::to_string(&res).unwrap_or_else(|_| "{}".into())
}

pub fn parse_voucher_json_str(raw: &str) -> String {
    match parse_voucher_text(raw) {
        Some(v) => serde_json::to_string(&v).unwrap_or_else(|_| "null".into()),
        None => "null".into(),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeEngineVersion(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let label = format!("kuota-core-rust-jni/{KUOTA_API_VERSION}");
    to_jstring(&mut env, &label)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeClassifyNotification(
    mut env: JNIEnv,
    _class: JClass,
    title: JString,
    text: JString,
    package_name: JString,
) -> jstring {
    let t = read_jstring(&mut env, title);
    let b = read_jstring(&mut env, text);
    let p = read_jstring(&mut env, package_name);
    let json = classify_notification_json_str(&t, &b, &p);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeInspectGs1Gtin(
    mut env: JNIEnv,
    _class: JClass,
    raw: JString,
) -> jstring {
    let r = read_jstring(&mut env, raw);
    let json = inspect_gtin_json_str(&r);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeComputeFees(
    mut env: JNIEnv,
    _class: JClass,
    amount_cents: jlong,
    fee_bps: jint,
) -> jstring {
    let json = compute_fees_json_str(amount_cents, fee_bps as i64);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeParseVoucher(
    mut env: JNIEnv,
    _class: JClass,
    raw: JString,
) -> jstring {
    let r = read_jstring(&mut env, raw);
    let json = parse_voucher_json_str(&r);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeValidateRuc(
    mut env: JNIEnv,
    _class: JClass,
    ruc: JString,
) -> jboolean {
    let r = read_jstring(&mut env, ruc);
    if validate_ruc(&r) { JNI_TRUE } else { JNI_FALSE }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeValidateDni(
    mut env: JNIEnv,
    _class: JClass,
    dni: JString,
) -> jboolean {
    let d = read_jstring(&mut env, dni);
    if validate_dni(&d) { JNI_TRUE } else { JNI_FALSE }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jni_json_helpers_match_kuota_core() {
        let cls = classify_notification_json_str(
            "Confirmación de Pago",
            "Rosa Huamán te envió un pago por S/ 64.50. El cód. de seguridad es: 519",
            "com.bcp.innovacxion.yapeapp",
        );
        let v: serde_json::Value = serde_json::from_str(&cls).unwrap();
        assert_eq!(v["direction"], "INCOMING");
        assert_eq!(v["amount_cents"], 6450);
        assert_eq!(v["security_code"], "519");

        let gtin = inspect_gtin_json_str("7750182002455");
        let gv: serde_json::Value = serde_json::from_str(&gtin).unwrap();
        assert_eq!(gv["is_peru"], true);
    }
}
