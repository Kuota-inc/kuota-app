package pe.kuota.app

import android.app.Notification
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject
import java.text.Normalizer
import java.util.Locale
import java.util.regex.Pattern

enum class PaymentDirection {
    INCOMING,
    OUTGOING,
    IGNORED
}

data class PaymentClassificationResult(
    val direction: PaymentDirection,
    val reason: String,
    val channel: String,
    val amountCents: Int,
    val payerName: String,
    val operationRef: String,
    val securityCode: String
)

class KuotaNotificationService : NotificationListenerService() {

    companion object {
        const val ACTION_PAYMENT = "pe.kuota.app.PAYMENT_DETECTED"
        const val ACTION_PAYMENT_OUTGOING = "pe.kuota.app.PAYMENT_OUTGOING_IGNORED"
        const val EXTRA_APP = "app_package"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"
        const val EXTRA_AMOUNT_CENTS = "amount_cents"
        const val EXTRA_CHANNEL = "channel"
        const val EXTRA_PAYER_NAME = "payer_name"
        const val EXTRA_OPERATION_REF = "operation_ref"
        const val EXTRA_SECURITY_CODE = "security_code"
        const val EXTRA_DIRECTION = "direction"
        const val EXTRA_REASON = "reason"
        const val EXTRA_TIMESTAMP = "device_timestamp"

        private const val PENDING_PREFS = "kuota_notif_pending"
        private const val PENDING_KEY = "items"
        private const val MAX_PENDING = 50
        private const val AUDIT_PREFS = "kuota_notif_audit"
        private const val AUDIT_KEY = "items"
        private const val MAX_AUDIT = 15
        private val pendingLock = Any()
        private val auditLock = Any()

        @Volatile
        private var lastAlertKey: String = ""
        @Volatile
        private var lastAlertAt: Long = 0L
        @Volatile
        private var lastAuditKey: String = ""
        @Volatile
        private var lastAuditAt: Long = 0L

        // Lista blanca estricta de billeteras y bancos oficiales en Perú (sin paquetes fantasma · P1-08).
        private val PAYMENT_APPS = setOf(
            "com.bcp.innovacxion.yapeapp",
            "pe.com.interbank.mobilebanking",
            "pe.bhp.interbank.homebanking",
            "com.bbva.nxt_peru",
            "pe.bbva.homebanking",
            "com.bcp.bank.bcp",
            "pe.com.scotiabank.blpm.android.client",
            "pe.com.scotiabank.banca_movil",
            "com.bbva.lukita",
            "pe.com.banbif.app",
            "pe.com.cajaarequipa.movil"
        )

        private val DIACRITICS_REGEX = Regex("\\p{Mn}+")
        private val MULTI_SPACE_REGEX = Regex("\\s+")

        // Detecta monto en soles con o sin separador de miles: "S/ 1,250.00", "S/. 45.50", "PEN 500.00", "150 soles"
        private val AMOUNT_PATTERNS = listOf(
            Pattern.compile("""(?:S/\.?|PEN)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)""", Pattern.CASE_INSENSITIVE),
            Pattern.compile("""(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*soles\b""", Pattern.CASE_INSENSITIVE)
        )

        // Código de seguridad Yape de 3-4 dígitos: "El cód. de seguridad es: 482"
        private val SECURITY_CODE_PATTERN = Pattern.compile(
            """(?:c[oó]d(?:igo)?\.?\s*de\s*seguridad\s*(?:es)?\s*[:#.-]?\s*)(\d{3,4})\b""",
            Pattern.CASE_INSENSITIVE
        )

        // Número de operación bancario (exige al menos un dígito para no capturar palabras como "SEGURIDAD")
        private val OP_REF_PATTERN = Pattern.compile(
            """(?:op(?:eraci[oó]n)?|nro\.?\s*op(?:eraci[oó]n)?|nro\.?|n[°º]|ref\.?)\s*[:#.-]?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{4,20})\b""",
            Pattern.CASE_INSENSITIVE
        )

        private val PAYER_PREFIX_STRIP = Regex(
            """^(?:[¡!]?\s*(?:yape|plin|bcp|interbank|bbva|scotiabank|lukita|recibiste\s+un\s+(?:yapeo?|plin)|confirmaci[oó]n\s+de\s+pago)\s*[!:.\-–—]*\s*)+""",
            RegexOption.IGNORE_CASE
        )

        private val PAYER_STOPWORDS = setOf(
            "pago", "un pago", "seguridad", "tu cuenta", "cuenta", "servicio", "servicios",
            "un yape", "un yapeo", "un plin", "una transferencia", "un deposito", "un abono",
            "yape", "plin", "soles", "confirmacion", "transferencia"
        )

        // Extrae nombre del pagador en formatos reales de Yape/Plin/bancos peruanos.
        private val PAYER_PATTERNS = listOf(
            Pattern.compile("""^([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)\s+te\s+(?:yape[oó]|pline[oó]|envi[oó]|pag[oó]|transfiri[oó]|deposit[oó]|abon[oó])(?=\s|$|[.,!])""", Pattern.CASE_INSENSITIVE),
            Pattern.compile("""\bte\s+(?:yape[oó]|pline[oó]|envi[oó]|pag[oó]|transfiri[oó])\s+([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)\s+(?:por\s+)?(?:s/|pen|\d)""", Pattern.CASE_INSENSITIVE),
            Pattern.compile("""\b(?:de|por)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)(?:\s+por\s+s/|\s+con\s+plin|\s+s/|[.!,]|$)""", Pattern.CASE_INSENSITIVE)
        )

        // 1) Ruido / Promociones / Créditos / Solicitudes de cobro / OTP / Operaciones rechazadas -> IGNORED
        private val IGNORE_RULES: List<Pair<Regex, String>> = listOf(
            Regex("""\b(te\s+solicita|te\s+solicito|solicitud\s+de\s+(?:pago|yape|yapeo|plin|dinero)|te\s+pide|te\s+pidio|cobro\s+pendiente|falta\s+confirmar)\b""") to "PAYMENT_REQUEST",
            Regex("""\b(codigo\s+de\s+aprobacion|codigo\s+de\s+verificacion|clave\s+dinamica|clave\s+sms|token\s+digital|codigo\s+otp|no\s+compartas\s+este\s+codigo)\b""") to "OTP_OR_SECURITY_ALERT",
            Regex("""\b(no\s+pudo\s+realizarse|no\s+se\s+pudo|operacion\s+rechazada|pago\s+rechazado|pago\s+fallido|transferencia\s+rechazada|saldo\s+insuficiente|operacion\s+cancelada|pago\s+cancelado|anulado|extorno)\b""") to "FAILED_OR_REVERSED",
            Regex("""\b(promocion|yape\s+promos?|sorteo|participa\s+en|gana\s+s/|ganate|cupon\s+de|%\s*(?:de\s*)?descuento|descuento\s+(?:en|de\s+hasta)|cashback|pide\s+tu\s+credito|credito\s+yape|prestamo\s+preaprobado|credito\s+preaprobado|tienes\s+un\s+prestamo|hasta\s+s/|desde\s+s/|ahorra\s+s/)\b""") to "PROMO_OR_LOAN_AD",
            Regex("""\b(recordatorio|vence\s+tu|por\s+vencer|cuota\s+pendiente|cuota\s+de\s+s/|actualiza\s+tu)\b""") to "REMINDER_OR_INFO"
        )

        // 2) Patrones fuertes de PAGO SALIENTE (tú enviaste / yapeaste / pagaste / compraste / recargaste / retiraste) -> OUTGOING
        // Evaluados antes que INCOMING para atrapar casos como "Recibiste tu comprobante de pago a Luz del Sur".
        private val STRONG_OUTGOING_RULES: List<Pair<Regex, String>> = listOf(
            Regex("""\b(yapeaste|plineaste|enviaste|pagaste|transferiste|compraste|retiraste|recargaste|donaste|debitaste)\b""") to "OUTGOING_SECOND_PERSON_VERB",
            Regex("""\b(?:has|acabas\s+de)\s+(?:yapeado|plineado|enviado|pagado|transferido|comprado|retirado|recargado)\b""") to "OUTGOING_PERFECT_VERB",
            Regex("""\b(?:realizaste|hiciste|efectuaste|completaste)\s+(?:un|una|tu|el)\s+(?:yapeo?|plin|pago|envio|transferencia|compra|retiro|recarga|consumo)\b""") to "OUTGOING_ACTION_COMPLETED",
            Regex("""\b(?:comprobante\s+de\s+pago|constancia\s+de\s+pago)\b""") to "OUTGOING_RECEIPT",
            Regex("""\b(?:tu\s+yapeo?|tu\s+plin|tu\s+pago|tu\s+envio|tu\s+transferencia|tu\s+compra|tu\s+recarga|tu\s+retiro)\b""") to "OUTGOING_POSSESSIVE",
            Regex("""\b(?:yapeo\s+exitoso|yapeo\s+realizado|yapeo\s+enviado|plin\s+exitoso|plin\s+enviado|envio\s+exitoso|envio\s+realizado|envio\s+de\s+dinero\s+a|enviando\s+s/)\b""") to "OUTGOING_TRANSFER_SENT",
            Regex("""\b(?:pago\s+de\s+servicio|pago\s+de\s+recibo|pago\s+exitoso|pago\s+realizado|pago\s+efectuado|pago\s+con\s+qr|pago\s+con\s+tarjeta|pago\s+a\s+cuenta)\b""") to "OUTGOING_BILL_OR_MERCHANT_PAY",
            Regex("""\b(?:compra\s+aprobada|compra\s+exitosa|compra\s+realizada|compra\s+con\s+tarjeta|consumo\s+aprobado|consumo\s+con\s+|consumo\s+en\s+|consumo\s+por\s+)\b""") to "OUTGOING_CARD_PURCHASE",
            Regex("""\b(?:cargo\s+en\s+tu\s+cuenta|cargo\s+en\s+cuenta|cargo\s+por\s+|cargo\s+de\s+s/|debito\s+automatico|debito\s+en\s+|se\s+debito|se\s+cargo)\b""") to "OUTGOING_ACCOUNT_DEBIT",
            Regex("""\b(?:retiro\s+en\s+|retiro\s+de\s+|retiro\s+por\s+|disposicion\s+de\s+efectivo)\b""") to "OUTGOING_WITHDRAWAL",
            Regex("""\b(?:recarga\s+exitosa|recarga\s+de\s+celular|recarga\s+realizada|recarga\s+a\s+|recarga\s+por\s+)\b""") to "OUTGOING_TOPUP",
            Regex("""\b(?:transferencia\s+realizada|transferencia\s+enviada|transferencia\s+exitosa\s+a|salida\s+de\s+dinero)\b""") to "OUTGOING_BANK_TRANSFER"
        )

        // 3) Patrones explícitos de DINERO RECIBIDO -> INCOMING
        // Nota: Yape entrante real tiene título "Confirmación de Pago" y cuerpo "Juan te envió un pago por S/ 25.00. El cód. de seguridad es: 482".
        private val INCOMING_RULES: List<Pair<Regex, String>> = listOf(
            Regex("""\bte\s+(?:yapeo|plineo|envio|enviaron|pago|pagaron|transfirio|transfirieron|deposito|depositaron|abono|abonaron)\b""") to "INCOMING_SENT_TO_YOU",
            Regex("""\b(?:recibiste|has\s+recibido|acabas\s+de\s+recibir)\b""") to "INCOMING_RECEIVED_VERB",
            Regex("""\b(?:nuevo\s+yapeo\s+recibido|nuevo\s+plin\s+recibido|yapeo\s+recibido|yape\s+recibido|plin\s+recibido|pago\s+recibido|transferencia\s+recibida|deposito\s+recibido|abono\s+recibido|dinero\s+recibido)\b""") to "INCOMING_EXPLICIT_NOUN",
            Regex("""\b(?:abono\s+en\s+tu\s+cuenta|abono\s+en\s+cuenta|abono\s+(?:por|de)\s+s/|tienes\s+un\s+abono|ingreso\s+a\s+tu\s+cuenta|se\s+abono|te\s+llego\s+un\s+(?:yapeo?|plin|pago))\b""") to "INCOMING_ACCOUNT_CREDIT"
        )

        // 4) Patrones suaves de pago saliente (solo si NO hubo señal entrante explícita arriba)
        private val SOFT_OUTGOING_RULES: List<Pair<Regex, String>> = listOf(
            Regex("""\b(?:yapeo\s+a\s+|plin\s+a\s+|envio\s+a\s+|pago\s+a\s+|pago\s+en\s+|compra\s+en\s+|consumo\s+|debito\s+|retiro\s+|recarga\s+)\b""") to "OUTGOING_SOFT_DESTINATION"
        )

        fun normalizeText(input: String): String {
            if (input.isEmpty()) return ""
            val nfd = Normalizer.normalize(input, Normalizer.Form.NFD)
            return DIACRITICS_REGEX.replace(nfd, "")
                .lowercase(Locale.ROOT)
                .replace(MULTI_SPACE_REGEX, " ")
                .trim()
        }

        fun enqueuePending(ctx: Context, item: JSONObject) {
            synchronized(pendingLock) {
                try {
                    val prefs = ctx.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
                    val arr = try {
                        JSONArray(prefs.getString(PENDING_KEY, "[]") ?: "[]")
                    } catch (_: Exception) {
                        JSONArray()
                    }
                    val next = JSONArray()
                    val start = if (arr.length() >= MAX_PENDING) arr.length() - (MAX_PENDING - 1) else 0
                    for (i in start until arr.length()) {
                        next.put(arr.get(i))
                    }
                    next.put(item)
                    prefs.edit().putString(PENDING_KEY, next.toString()).apply()
                } catch (_: Exception) {
                    // Best-effort ring buffer; broadcast still fires.
                }
            }
        }

        fun consumePending(ctx: Context): List<JSONObject> {
            synchronized(pendingLock) {
                val prefs = ctx.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
                val raw = prefs.getString(PENDING_KEY, null) ?: return emptyList()
                prefs.edit().remove(PENDING_KEY).apply()
                return try {
                    val arr = JSONArray(raw)
                    val out = ArrayList<JSONObject>(arr.length())
                    for (i in 0 until arr.length()) {
                        arr.optJSONObject(i)?.let { out.add(it) }
                    }
                    out
                } catch (_: Exception) {
                    emptyList()
                }
            }
        }

        fun peekPending(ctx: Context): List<JSONObject> {
            synchronized(pendingLock) {
                val prefs = ctx.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
                val raw = prefs.getString(PENDING_KEY, null) ?: return emptyList()
                return try {
                    val arr = JSONArray(raw)
                    val out = ArrayList<JSONObject>(arr.length())
                    for (i in 0 until arr.length()) {
                        arr.optJSONObject(i)?.let { out.add(it) }
                    }
                    out
                } catch (_: Exception) {
                    emptyList()
                }
            }
        }

        fun removePendingByIds(ctx: Context, clientIds: Set<String>) {
            if (clientIds.isEmpty()) return
            synchronized(pendingLock) {
                try {
                    val prefs = ctx.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
                    val raw = prefs.getString(PENDING_KEY, null) ?: return
                    val arr = JSONArray(raw)
                    val remaining = JSONArray()
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        val cid = obj.optString("clientId", "")
                        if (cid.isBlank() || cid !in clientIds) {
                            remaining.put(obj)
                        }
                    }
                    if (remaining.length() == 0) {
                        prefs.edit().remove(PENDING_KEY).apply()
                    } else {
                        prefs.edit().putString(PENDING_KEY, remaining.toString()).apply()
                    }
                } catch (_: Exception) {
                    // Best-effort
                }
            }
        }

        fun recordAudit(ctx: Context, item: JSONObject) {
            synchronized(auditLock) {
                try {
                    val prefs = ctx.applicationContext.getSharedPreferences(AUDIT_PREFS, Context.MODE_PRIVATE)
                    val arr = try {
                        JSONArray(prefs.getString(AUDIT_KEY, "[]") ?: "[]")
                    } catch (_: Exception) {
                        JSONArray()
                    }
                    val next = JSONArray()
                    val start = if (arr.length() >= MAX_AUDIT) arr.length() - (MAX_AUDIT - 1) else 0
                    for (i in start until arr.length()) {
                        next.put(arr.get(i))
                    }
                    next.put(item)
                    prefs.edit().putString(AUDIT_KEY, next.toString()).apply()
                } catch (_: Exception) {
                    // Best-effort audit buffer
                }
            }
        }

        fun getRecentAudit(ctx: Context): List<JSONObject> {
            synchronized(auditLock) {
                val prefs = ctx.applicationContext.getSharedPreferences(AUDIT_PREFS, Context.MODE_PRIVATE)
                val raw = prefs.getString(AUDIT_KEY, null) ?: return emptyList()
                return try {
                    val arr = JSONArray(raw)
                    val out = ArrayList<JSONObject>(arr.length())
                    for (i in arr.length() - 1 downTo 0) {
                        arr.optJSONObject(i)?.let { out.add(it) }
                    }
                    out
                } catch (_: Exception) {
                    emptyList()
                }
            }
        }

        fun clearRecentAudit(ctx: Context) {
            synchronized(auditLock) {
                try {
                    ctx.applicationContext.getSharedPreferences(AUDIT_PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .remove(AUDIT_KEY)
                        .apply()
                } catch (_: Exception) {
                    // Best-effort
                }
            }
        }

        fun extractAmountCents(text: String): Int {
            for (p in AMOUNT_PATTERNS) {
                val m = p.matcher(text)
                if (m.find()) {
                    val token = m.group(1) ?: continue
                    val normalized = if (token.contains(",") && token.contains(".")) {
                        token.replace(",", "")
                    } else if (Regex("""^\d{1,3}(,\d{3})+$""").matches(token)) {
                        token.replace(",", "")
                    } else {
                        token.replace(",", ".")
                    }
                    val parsed = normalized.toDoubleOrNull() ?: continue
                    if (parsed > 0.0) return Math.round(parsed * 100.0).toInt()
                }
            }
            return 0
        }

        fun extractSecurityCode(title: String, text: String): String {
            val m = SECURITY_CODE_PATTERN.matcher("$title $text")
            return if (m.find()) (m.group(1) ?: "") else ""
        }

        fun extractOperationRef(title: String, text: String): String {
            val m = OP_REF_PATTERN.matcher("$title $text")
            if (m.find()) return (m.group(1) ?: "").uppercase(Locale.ROOT)
            val sec = extractSecurityCode(title, text)
            return if (sec.isNotEmpty()) "SEG-$sec" else ""
        }

        fun extractPayerName(title: String, text: String): String {
            for (rawCandidate in listOf(text, title)) {
                val trimmed = rawCandidate.trim()
                if (trimmed.isEmpty()) continue
                val stripped = PAYER_PREFIX_STRIP.replace(trimmed, "").trim()
                for (candidate in listOf(stripped, trimmed)) {
                    if (candidate.isEmpty()) continue
                    for (p in PAYER_PATTERNS) {
                        val m = p.matcher(candidate)
                        if (m.find()) {
                            val cleaned = m.group(1)?.trim()?.replace(MULTI_SPACE_REGEX, " ") ?: ""
                            val normName = normalizeText(cleaned)
                            if (cleaned.length >= 2 &&
                                normName !in PAYER_STOPWORDS &&
                                !normName.startsWith("s/") &&
                                !normName.startsWith("pen") &&
                                !normName.first().isDigit()
                            ) {
                                return cleaned.take(60)
                            }
                        }
                    }
                }
            }
            return ""
        }

        fun classifyChannel(pkg: String, title: String, text: String): String {
            val lower = normalizeText("$pkg $title $text")
            return when {
                pkg.contains("yape", ignoreCase = true) || lower.contains("yape") -> "YAPE"
                lower.contains("plin") || pkg.contains("interbank", ignoreCase = true) || pkg.contains("lukita", ignoreCase = true) -> "PLIN"
                else -> "BANK"
            }
        }

        /**
         * Clasifica una notificación financiera peruana en INCOMING (dinero recibido),
         * OUTGOING (yapeo/pago saliente) o IGNORED (promo/OTP/solicitud/ruido).
         */
        fun classifyNotification(pkg: String, title: String, text: String): PaymentClassificationResult {
            // Motor nativo Rust JNI (`libkuota_android_jni.so` · kuota-core) con fallback seguro a Kotlin.
            KuotaRustBridge.classifyNotification(title, text, pkg)?.let { return it }

            val combinedRaw = "$title $text".trim()
            val combined = normalizeText(combinedRaw)
            val channel = classifyChannel(pkg, title, text)
            val amountCents = extractAmountCents(combinedRaw)
            val securityCode = extractSecurityCode(title, text)
            val opRef = extractOperationRef(title, text)

            if (combined.isEmpty()) {
                return PaymentClassificationResult(PaymentDirection.IGNORED, "EMPTY_TEXT", channel, 0, "", "", "")
            }

            for ((regex, reason) in IGNORE_RULES) {
                if (regex.containsMatchIn(combined)) {
                    return PaymentClassificationResult(PaymentDirection.IGNORED, reason, channel, amountCents, "", opRef, securityCode)
                }
            }

            for ((regex, reason) in STRONG_OUTGOING_RULES) {
                if (regex.containsMatchIn(combined)) {
                    return PaymentClassificationResult(PaymentDirection.OUTGOING, reason, channel, amountCents, "", opRef, securityCode)
                }
            }

            for ((regex, reason) in INCOMING_RULES) {
                if (regex.containsMatchIn(combined)) {
                    val payer = extractPayerName(title, text)
                    if (amountCents <= 0) {
                        return PaymentClassificationResult(PaymentDirection.IGNORED, "NO_AMOUNT_FOUND", channel, 0, payer, opRef, securityCode)
                    }
                    return PaymentClassificationResult(PaymentDirection.INCOMING, reason, channel, amountCents, payer, opRef, securityCode)
                }
            }

            for ((regex, reason) in SOFT_OUTGOING_RULES) {
                if (regex.containsMatchIn(combined)) {
                    return PaymentClassificationResult(PaymentDirection.OUTGOING, reason, channel, amountCents, "", opRef, securityCode)
                }
            }

            // Nunca adivinar ingreso solo por ver "S/".
            return PaymentClassificationResult(PaymentDirection.IGNORED, "NO_INCOMING_SIGNAL", channel, amountCents, "", opRef, securityCode)
        }

        fun clearAllLocalState(context: Context) {
            synchronized(pendingLock) {
                context.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE).edit().clear().apply()
            }
            synchronized(auditLock) {
                context.applicationContext.getSharedPreferences(AUDIT_PREFS, Context.MODE_PRIVATE).edit().clear().apply()
            }
            lastAlertKey = ""
        }

        fun isPaymentNotification(title: String, text: String): Boolean {
            return classifyNotification("", title, text).direction == PaymentDirection.INCOMING
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        val pkg = sbn.packageName ?: return
        if (pkg !in PAYMENT_APPS) return
        // AND-01: descartar notificaciones persistentes, resúmenes de grupo o re-publicadas antiguas.
        if (sbn.isOngoing || (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        val now = System.currentTimeMillis()
        val ts = sbn.postTime
        if (kotlin.math.abs(now - ts) > 120_000L) return
        // AND-02: nunca capturar ni encolar notificaciones cuando no hay sesión de comercio activa.
        val activeAuth = KuotaBackgroundAuth.load(applicationContext) ?: return

        val extras = sbn.notification.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val shortText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: ""
        val text = when {
            bigText.isNotBlank() && bigText.length >= shortText.length -> bigText
            shortText.isNotBlank() -> shortText
            else -> bigText
        }

        val result = classifyNotification(pkg, title, text)

        // Guardar en historial local los ingresos validados y los pagos salientes ignorados
        // para transparencia en Cuenta -> Validador Yape y Plin.
        if (result.direction != PaymentDirection.IGNORED && result.amountCents > 0) {
            val auditKey = "$pkg|${result.direction.name}|${result.amountCents}|${result.operationRef}"
            if (auditKey != lastAuditKey || now - lastAuditAt > 4_000L) {
                lastAuditKey = auditKey
                lastAuditAt = now
                val auditItem = JSONObject().apply {
                    put("direction", result.direction.name)
                    put("reason", result.reason)
                    put("channel", result.channel)
                    put("amountCents", result.amountCents)
                    put("payerName", result.payerName)
                    put("operationRef", result.operationRef)
                    put("securityCode", result.securityCode)
                    put("title", title.take(100))
                    put("text", text.take(180))
                    put("appPackage", pkg)
                    put("deviceTimestamp", ts)
                }
                recordAudit(applicationContext, auditItem)
            }
        }

        if (result.direction == PaymentDirection.OUTGOING) {
            // Pago saliente: NUNCA se encola como venta ni dispara alerta de ingreso.
            val outBroadcast = Intent(ACTION_PAYMENT_OUTGOING).apply {
                setPackage(applicationContext.packageName)
                putExtra(EXTRA_APP, pkg)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_TEXT, text)
                putExtra(EXTRA_AMOUNT_CENTS, result.amountCents)
                putExtra(EXTRA_CHANNEL, result.channel)
                putExtra(EXTRA_DIRECTION, result.direction.name)
                putExtra(EXTRA_REASON, result.reason)
                putExtra(EXTRA_TIMESTAMP, ts)
            }
            sendBroadcast(outBroadcast)
            return
        }

        if (result.direction != PaymentDirection.INCOMING || result.amountCents <= 0) return

        // Persistir en cola local antes del broadcast para no perder pagos recibidos con la app cerrada/bloqueada.
        val stableClientId = "ntf_${ts.toString(36)}_${result.amountCents}_${(result.operationRef.ifBlank { result.channel }).take(12)}"
        val pendingItem = JSONObject().apply {
            put("clientId", stableClientId)
            put("merchantId", activeAuth.merchantId)
            put("appPackage", pkg)
            put("title", title)
            put("text", text)
            put("amountCents", result.amountCents)
            put("channel", result.channel)
            put("payerName", result.payerName)
            put("operationRef", result.operationRef)
            put("securityCode", result.securityCode)
            put("deviceTimestamp", ts)
        }
        enqueuePending(applicationContext, pendingItem)

        // v3.6 · Sincronización inmediata en segundo plano vía WorkManager (concilia incluso con el celular bloqueado).
        if (!MainActivity.isForeground) {
            KuotaBackgroundSyncWorker.scheduleImmediate(applicationContext)
        }

        val broadcast = Intent(ACTION_PAYMENT).apply {
            setPackage(applicationContext.packageName)
            putExtra(EXTRA_APP, pkg)
            putExtra(EXTRA_TITLE, title)
            putExtra(EXTRA_TEXT, text)
            putExtra(EXTRA_AMOUNT_CENTS, result.amountCents)
            putExtra(EXTRA_CHANNEL, result.channel)
            putExtra(EXTRA_PAYER_NAME, result.payerName)
            putExtra(EXTRA_OPERATION_REF, result.operationRef)
            putExtra(EXTRA_SECURITY_CODE, result.securityCode)
            putExtra(EXTRA_TIMESTAMP, ts)
        }
        sendBroadcast(broadcast)

        // V6 · Emitir notificación emergente Android (heads-up) con sonido Kuota de pago validado.
        // Evita duplicados si el banco/billetera actualiza la misma notificación en menos de 4 s.
        val dedupKey = "$pkg|${result.amountCents}|${result.operationRef}"
        if (dedupKey != lastAlertKey || now - lastAlertAt > 4_000L) {
            lastAlertKey = dedupKey
            lastAlertAt = now
            // v3.8 · Actualizar Widget de pantalla de inicio al instante (0 ms).
            KuotaWidgetProvider.recordIncomingPayment(
                applicationContext,
                result.channel,
                result.amountCents,
                result.payerName,
                result.securityCode
            )
            // v5.6 · Diferir 420 ms la notificación heads-up de Kuota para evitar colisión de audio con el timbre
            // de la propia app Yape/Plin en Android SystemUI y asegurar que el timbre Kuota suene nítido siempre.
            Handler(Looper.getMainLooper()).postDelayed({
                postValidatedAlert(result.channel, result.amountCents, result.payerName, result.operationRef, result.securityCode)
                KuotaVoiceSpeaker.announcePayment(
                    applicationContext,
                    result.channel,
                    result.amountCents,
                    result.payerName,
                    result.securityCode
                )
            }, 420L)
        }
    }

    private fun postValidatedAlert(
        channel: String,
        amountCents: Int,
        payerName: String,
        opRef: String,
        securityCode: String
    ) {
        val verb = when (channel) {
            "YAPE" -> "Te yapearon"
            "PLIN" -> "Te plinearon"
            else -> "Recibiste"
        }
        val soles = String.format(Locale.US, "S/ %.2f", amountCents / 100.0)
        val alertTitle = "$verb $soles · Validado"
        val codeSuffix = when {
            securityCode.isNotBlank() -> "Cód. $securityCode"
            opRef.isNotBlank() -> "Op. $opRef"
            else -> ""
        }
        val alertBody = when {
            payerName.isNotBlank() && codeSuffix.isNotBlank() -> "$payerName · $codeSuffix · Toca para ver el detalle."
            payerName.isNotBlank() -> "De $payerName · Toca para ver el detalle."
            codeSuffix.isNotBlank() -> "Ingreso real ($codeSuffix) · Toca para ver el detalle."
            else -> "Pago real confirmado por Kuota. Toca para ver el detalle."
        }
        KuotaAlertChannels.showHeadsUp(
            context = applicationContext,
            title = alertTitle,
            body = alertBody,
            channelKey = "payments",
            soundKind = "payment",
            playSound = true,
            openTab = "ventas"
        )
    }
}
