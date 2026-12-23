# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile


# --- Kuota: R8 en release (P1-08: ofuscación real de pe.kuota.app, preservando solo entrypoints Android/Capacitor) ---
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin public class * { *; }
-keepclassmembers class * { @com.getcapacitor.PluginMethod public <methods>; }
-keep class pe.kuota.app.MainActivity { *; }
-keep class pe.kuota.app.KuotaNotificationService { *; }
-keep class pe.kuota.app.KuotaRustBridge { *; }
-keep class pe.kuota.app.KuotaRustPlugin { *; }
-keep class pe.kuota.app.KuotaBootReceiver { *; }
-keep class pe.kuota.app.KuotaWidgetProvider { *; }
-keep class pe.kuota.app.KuotaBackgroundSyncWorker { *; }
-keep class pe.kuota.app.KuotaInboxPollWorker { *; }
# Puente JS <-> nativo del WebView.
-keepclassmembers class * { @android.webkit.JavascriptInterface <methods>; }
-keepattributes *Annotation*, Signature, InnerClasses, EnclosingMethod
# Cordova (plugins de compatibilidad de Capacitor).
-keep class org.apache.cordova.** { *; }
-dontwarn org.apache.cordova.**
