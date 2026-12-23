//! Puente nativo Android JNI (`libkuota_android_jni.so`) para `pe.kuota.app.KuotaRustBridge`.
//! Ejecuta 100 % en código máquina Rust (ARM64 / ARMv7 / x86_64):
//! - Validador antifraude Yape/Plin/Bancos (`kuota-core::notification`)
//! - Estándar global GS1 GTIN Mod-10 (`kuota-core::lens`)
//! - Calculadora KuotaPay 1% + IGV (`kuota-core::pricing`)
//! - Validadores peruanos oficiales DNI, RUC mod-11, CCI bancario y PIN (`kuota-core::identity`, `pin_policy`)
//! - Parser de vouchers WhatsApp/OCR (`kuota-core::reconciliation`)
//! - Criptografía AES-256-GCM v1 y HMAC-SHA256 (`kuota-crypto`)

use jni::objects::{JClass, JString};
use jni::sys::{jboolean, jint, jlong, jstring, JNI_FALSE, JNI_TRUE};
use jni::JNIEnv;
use kuota_core::{
    identity::{check_cci, validate_dni, validate_ruc},
    lens::inspect_gs1_gtin,
    notification::classify_payment_notification,
    pin_policy::pin_problem,
    pricing::compute_fees,
    reconciliation::parse_voucher_text,
    KUOTA_API_VERSION,
};
use kuota_crypto::{decrypt_secret, encrypt_secret, hmac_sha256_hex};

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

pub fn check_cci_json_str(cci: &str, bank: &str) -> String {
    let res = check_cci(cci, bank);
    serde_json::to_string(&res).unwrap_or_else(|_| "{}".into())
}

pub fn validate_pin_json_str(pin: &str, dni: &str, phone: &str) -> String {
    let dni_opt = (!dni.trim().is_empty()).then_some(dni);
    let phone_opt = (!phone.trim().is_empty()).then_some(phone);
    match pin_problem(pin, dni_opt, phone_opt) {
        None => serde_json::json!({ "ok": true, "message": null }).to_string(),
        Some(msg) => serde_json::json!({ "ok": false, "message": msg }).to_string(),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeEngineVersion(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let label = format!("kuota-core-crypto-rust-jni/{KUOTA_API_VERSION}");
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
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeCheckCci(
    mut env: JNIEnv,
    _class: JClass,
    cci: JString,
    bank: JString,
) -> jstring {
    let c = read_jstring(&mut env, cci);
    let b = read_jstring(&mut env, bank);
    let json = check_cci_json_str(&c, &b);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeValidatePin(
    mut env: JNIEnv,
    _class: JClass,
    pin: JString,
    dni: JString,
    phone: JString,
) -> jstring {
    let p = read_jstring(&mut env, pin);
    let d = read_jstring(&mut env, dni);
    let ph = read_jstring(&mut env, phone);
    let json = validate_pin_json_str(&p, &d, &ph);
    to_jstring(&mut env, &json)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeEncryptSecret(
    mut env: JNIEnv,
    _class: JClass,
    key_material: JString,
    plaintext: JString,
) -> jstring {
    let k = read_jstring(&mut env, key_material);
    let pt = read_jstring(&mut env, plaintext);
    let out = encrypt_secret(&k, &pt).unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeDecryptSecret(
    mut env: JNIEnv,
    _class: JClass,
    key_material: JString,
    ciphertext: JString,
) -> jstring {
    let k = read_jstring(&mut env, key_material);
    let ct = read_jstring(&mut env, ciphertext);
    let out = decrypt_secret(&k, &ct).unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_pe_kuota_app_KuotaRustBridge_nativeHmacSha256Hex(
    mut env: JNIEnv,
    _class: JClass,
    secret: JString,
    payload: JString,
) -> jstring {
    let s = read_jstring(&mut env, secret);
    let p = read_jstring(&mut env, payload);
    let out = hmac_sha256_hex(&s, p.as_bytes());
    to_jstring(&mut env, &out)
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
    fn jni_json_helpers_and_crypto_match_kuota_core() {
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

        let cci = check_cci_json_str("00219100123456789012", "BCP");
        let cv: serde_json::Value = serde_json::from_str(&cci).unwrap();
        assert_eq!(cv["ok"], true);

        let bad_pin: serde_json::Value = serde_json::from_str(&validate_pin_json_str("123456", "", "")).unwrap();
        assert_eq!(bad_pin["ok"], false);
        let ok_pin: serde_json::Value = serde_json::from_str(&validate_pin_json_str("847295", "45123890", "999111222")).unwrap();
        assert_eq!(ok_pin["ok"], true);

        let ct = encrypt_secret("android-device-key", "kuota-secret-payload").unwrap();
        assert_eq!(decrypt_secret("android-device-key", &ct).as_deref(), Some("kuota-secret-payload"));
    }
}
