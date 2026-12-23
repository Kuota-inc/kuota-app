package pe.kuota.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Plugin nativo Capacitor que expone el motor Rust `libkuota_android_jni.so`
 * directamente al WebView/WASM de Kuota Android.
 */
@CapacitorPlugin(name = "KuotaRust")
class KuotaRustPlugin : Plugin() {

    @PluginMethod
    fun engineInfo(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", KuotaRustBridge.isNativeLoaded)
        ret.put("version", KuotaRustBridge.engineVersion())
        call.resolve(ret)
    }

    @PluginMethod
    fun classifyNotification(call: PluginCall) {
        val title = call.getString("title") ?: ""
        val text = call.getString("text") ?: ""
        val pkg = call.getString("packageName") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        call.resolve(JSObject(KuotaRustBridge.nativeClassifyNotification(title, text, pkg)))
    }

    @PluginMethod
    fun inspectGtin(call: PluginCall) {
        val raw = call.getString("raw") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        val json = KuotaRustBridge.nativeInspectGs1Gtin(raw)
        val ret = JSObject()
        ret.put("rawJson", json)
        call.resolve(ret)
    }

    @PluginMethod
    fun computeFees(call: PluginCall) {
        val amountCents = call.getLong("amountCents") ?: 0L
        val feeBps = call.getInt("feeBps") ?: 100
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        call.resolve(JSObject(KuotaRustBridge.nativeComputeFees(amountCents, feeBps)))
    }

    @PluginMethod
    fun checkCci(call: PluginCall) {
        val cci = call.getString("cci") ?: ""
        val bank = call.getString("bank") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        call.resolve(JSObject(KuotaRustBridge.nativeCheckCci(cci, bank)))
    }

    @PluginMethod
    fun validatePin(call: PluginCall) {
        val pin = call.getString("pin") ?: ""
        val dni = call.getString("dni") ?: ""
        val phone = call.getString("phone") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        call.resolve(JSObject(KuotaRustBridge.nativeValidatePin(pin, dni, phone)))
    }

    @PluginMethod
    fun encryptLocalSecret(call: PluginCall) {
        val key = call.getString("key") ?: ""
        val plaintext = call.getString("plaintext") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        val ret = JSObject()
        ret.put("ciphertext", KuotaRustBridge.nativeEncryptSecret(key, plaintext))
        call.resolve(ret)
    }

    @PluginMethod
    fun decryptLocalSecret(call: PluginCall) {
        val key = call.getString("key") ?: ""
        val ciphertext = call.getString("ciphertext") ?: ""
        if (!KuotaRustBridge.isNativeLoaded) {
            call.reject("RUST_JNI_NOT_LOADED")
            return
        }
        val ret = JSObject()
        ret.put("plaintext", KuotaRustBridge.nativeDecryptSecret(key, ciphertext))
        call.resolve(ret)
    }
}
