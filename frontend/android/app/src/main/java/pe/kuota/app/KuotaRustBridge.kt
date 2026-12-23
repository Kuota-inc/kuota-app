package pe.kuota.app

import android.util.Log
import org.json.JSONObject

/**
 * Puente nativo JNI hacia `libkuota_android_jni.so` (Rust `kuota-core` + `kuota-crypto`).
 * Ejecuta en código máquina ARM64/ARMv7/x86_64 el Validador Yape/Plin, GS1 GTIN Mod-10,
 * RUC/DNI/CCI/PIN, calculadora KuotaPay, parser de vouchers y cifrado AES-256-GCM / HMAC-SHA256.
 */
object KuotaRustBridge {
    private const val TAG = "KuotaRustBridge"

    @Volatile
    var isNativeLoaded: Boolean = false
        private set

    init {
        try {
            System.loadLibrary("kuota_android_jni")
            isNativeLoaded = true
            Log.i(TAG, "Motor nativo Rust cargado: ${nativeEngineVersion()}")
        } catch (err: UnsatisfiedLinkError) {
            isNativeLoaded = false
            Log.w(TAG, "libkuota_android_jni.so no disponible en este entorno; usando fallback Kotlin: ${err.message}")
        }
    }

    @JvmStatic external fun nativeEngineVersion(): String
    @JvmStatic external fun nativeClassifyNotification(title: String, text: String, packageName: String): String
    @JvmStatic external fun nativeInspectGs1Gtin(raw: String): String
    @JvmStatic external fun nativeComputeFees(amountCents: Long, feeBps: Int): String
    @JvmStatic external fun nativeParseVoucher(raw: String): String
    @JvmStatic external fun nativeCheckCci(cci: String, bank: String): String
    @JvmStatic external fun nativeValidatePin(pin: String, dni: String, phone: String): String
    @JvmStatic external fun nativeEncryptSecret(keyMaterial: String, plaintext: String): String
    @JvmStatic external fun nativeDecryptSecret(keyMaterial: String, ciphertext: String): String
    @JvmStatic external fun nativeHmacSha256Hex(secret: String, payload: String): String
    @JvmStatic external fun nativeValidateRuc(ruc: String): Boolean
    @JvmStatic external fun nativeValidateDni(dni: String): Boolean

    fun engineVersion(): String =
        if (isNativeLoaded) {
            try { nativeEngineVersion() } catch (_: Throwable) { "kotlin-fallback" }
        } else {
            "kotlin-fallback"
        }

    fun classifyNotification(title: String, text: String, pkg: String): PaymentClassificationResult? {
        if (!isNativeLoaded) return null
        return try {
            val raw = nativeClassifyNotification(title, text, pkg)
            val obj = JSONObject(raw)
            val dir = when (obj.optString("direction", "IGNORED").uppercase()) {
                "INCOMING" -> PaymentDirection.INCOMING
                "OUTGOING" -> PaymentDirection.OUTGOING
                else -> PaymentDirection.IGNORED
            }
            PaymentClassificationResult(
                direction = dir,
                reason = obj.optString("reason", "RUST_JNI"),
                channel = obj.optString("channel", "BANK").uppercase(),
                amountCents = obj.optLong("amount_cents", 0L).toInt(),
                payerName = obj.optString("payer_name", ""),
                operationRef = obj.optString("operation_ref", ""),
                securityCode = obj.optString("security_code", "")
            )
        } catch (err: Throwable) {
            Log.w(TAG, "Error en clasificación Rust JNI; aplicando fallback Kotlin: ${err.message}")
            null
        }
    }
}
