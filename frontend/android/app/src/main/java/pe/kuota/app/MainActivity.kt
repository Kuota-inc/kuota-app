package pe.kuota.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {

    companion object {
        @Volatile
        var isForeground: Boolean = false
        const val REQ_POST_NOTIFICATIONS = 4011
    }

    private var askedPostNotifications = false

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(KuotaNotificationsPlugin::class.java)
        registerPlugin(KuotaSecurePlugin::class.java)
        registerPlugin(KuotaBiometricPlugin::class.java)
        registerPlugin(KuotaVaultPlugin::class.java)
        registerPlugin(KuotaIntegrityPlugin::class.java)
        registerPlugin(KuotaPlayIntegrityPlugin::class.java)
        registerPlugin(KuotaFilesPlugin::class.java)
        registerPlugin(KuotaRustPlugin::class.java)
        super.onCreate(savedInstanceState)

        // Crear inmediatamente los canales emergentes (IMPORTANCE_HIGH) con tonos propios de Kuota.
        KuotaAlertChannels.ensureChannels(this)
        KuotaNotificationsPlugin.captureTapIntent(intent)

        // Defensa real contra tapjacking: ignora toques si una ventana superpuesta cubre el WebView.
        bridge?.webView?.filterTouchesWhenObscured = true
        // Android 13+: evita que la miniatura de "apps recientes" muestre datos del comercio.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        KuotaNotificationsPlugin.captureTapIntent(intent)
    }

    // Al pasar a segundo plano se marca la ventana como segura: la miniatura de "apps recientes"
    // sale en negro y no muestra saldos ni datos.
    override fun onPause() {
        isForeground = false
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        super.onPause()
    }

    // Al volver se quita, salvo que la pantalla visible sea sensible (PIN, identidad, perfil): ahí
    // sigue bloqueada la captura. En el resto de pantallas se permiten capturas (p. ej. compartir un cobro).
    override fun onResume() {
        super.onResume()
        isForeground = true
        if (!KuotaSecurePlugin.sensitive) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        // Android 13+: solicitar POST_NOTIFICATIONS en segundo arranque solo cuando ya existe sesión activa
        // (evita mostrar un diálogo de permisos sobre pantalla negra antes de explicar el Validador en el registro).
        val hasActiveBgSession = getSharedPreferences("kuota_bg_sync_auth", MODE_PRIVATE).contains("payload_enc")
        if (
            hasActiveBgSession &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !askedPostNotifications &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askedPostNotifications = true
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
        }
    }
}
