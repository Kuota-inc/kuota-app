// Kuota App v5.9 · Shell principal unificado (Soy comercio [informal DNI + formal RUC] + Quiero comprar [Agentic Commerce 360 Pay]).
// Pantallas de crédito v1 quedan congeladas fuera de la navegación activa (V2-018).
import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as NativeApp } from '@capacitor/app';
import { StatusBar } from '@capacitor/status-bar';
import { m, AnimatePresence } from 'framer-motion';
import {
  Bell,
  CheckCircle2,
  RotateCcw,
  ShoppingBag,
  Sparkles,
  Store,
  X
} from 'lucide-react';
import { KuotaBiometric } from './plugins/kuotaBiometric';
import { AppLockOverlay } from './components/AppLockOverlay';
import { AppUpdateOverlay } from './components/AppUpdateOverlay';
import { KuotaNotifications, type NotificationTapPayload } from './plugins/kuotaNotifications';
import { forgetBiometric, loginWithBiometric } from './services/biometricPin';
import { verifyDeviceBeforeCharge } from './plugins/kuotaIntegrity';
import { useSecureScreen } from './plugins/kuotaSecure';
import {
  dispatchEmergingAlert,
  onEmergingBanner,
  type EmergingBannerItem
} from './services/notificationAlerts';
import { useToast } from './components/toast-context';
import { HelpFab } from './components/HelpFab';
import { OnboardingTour } from './components/OnboardingTour';
import { ToastProvider, ToastViewport } from './components/Toast';
import { WelcomeIntroStory } from './components/WelcomeIntroStory';
import { PinPromptHost, PinPromptProvider } from './components/PinPrompt';
import { PhoneSimulator } from './components/PhoneSimulator';
import { HomeScreen } from './screens/dashboard/HomeScreen';
import { NotificationsSheet } from './screens/dashboard/NotificationsSheet';
import {
  hasSeenIntro,
  markIntroSeen,
  markRoleTourSeen,
  shouldAutoShowRoleTour,
  type OnboardingTourRole
} from './lib/onboardingTour';
import { profilesApi, setActiveProfile } from './api/profiles';
import {
  applyThemePreference,
  getAutoLockMinutes,
  isBiometricEnabled,
  resetSettings,
  setBiometricEnabled
} from './services/appSettings';
import { vaultClearAll } from './services/secureVault';
import {
  clearListenerState,
  refreshListener,
  setCaptureHandler,
  syncNativeBackgroundSession,
  type ValidatedPaymentAlert
} from './services/paymentListener';
import { clearAllSwr } from './lib/swrCache';
import { apiRequest, getMerchantId, KUOTA_STUDIO_URL, setMerchantId, setProviderId } from './api/client';
import { usePublicFeatures } from './api/features';
import { getBuyerId, setBuyerSession, v2Api } from './api/v2';
import { v3Api } from './api/v3';
import { deviceId, forgetSession, isCancelled, logout as logoutPayments, unlockWithPin } from './api/payments';
import { useDeviceMode } from './hooks/useDeviceMode';
import { useConsumerHardware } from './hooks/useConsumerHardware';
import { useDialog } from './hooks/useDialog';
import { identifyUser, initAnalytics, resetUser, track, trackScreen } from './lib/analytics';

const WelcomeScreen = lazy(() => import('./screens/onboarding/WelcomeScreen').then((m) => ({ default: m.WelcomeScreen })));
const LoginScreen = lazy(() => import('./screens/onboarding/LoginScreen').then((m) => ({ default: m.LoginScreen })));
const CommerceOnboardingFlow = lazy(() =>
  import('./screens/onboarding/CommerceOnboardingFlow').then((m) => ({ default: m.CommerceOnboardingFlow }))
);
const BuyerOnboardingFlow = lazy(() =>
  import('./screens/v2/BuyerOnboardingFlow').then((m) => ({ default: m.BuyerOnboardingFlow }))
);
const BuyerApp = lazy(() => import('./screens/v2/BuyerApp').then((m) => ({ default: m.BuyerApp })));
const FormalizationFlow = lazy(() =>
  import('./screens/v2/FormalizationFlow').then((m) => ({ default: m.FormalizationFlow }))
);
const MyProductsScreen = lazy(() =>
  import('./screens/v2/MyProductsScreen').then((m) => ({ default: m.MyProductsScreen }))
);
const AgentScreen = lazy(() => import('./screens/v2/AgentScreen').then((m) => ({ default: m.AgentScreen })));
const AgenticStoreScreen = lazy(() => import('./screens/v3/AgenticStoreScreen').then((m) => ({ default: m.AgenticStoreScreen })));
const Phase4HubScreen = lazy(() => import('./screens/v3/Phase4HubScreen').then((m) => ({ default: m.Phase4HubScreen })));
const SalesScreen = lazy(() => import('./screens/dashboard/SalesScreen').then((m) => ({ default: m.SalesScreen })));
const CobrosFlow = lazy(() => import('./screens/dashboard/CobrosFlow').then((m) => ({ default: m.CobrosFlow })));
const ProfileScreen = lazy(() => import('./screens/dashboard/ProfileScreen').then((m) => ({ default: m.ProfileScreen })));

function ScreenFallback() {
  return (
    <div role="status" aria-label="Cargando pantalla" className="flex-1 flex items-center justify-center">
      <div className="w-8 h-8 border-[3px] border-[#1a3bb0] border-t-transparent rounded-full motion-safe:animate-spin" />
    </div>
  );
}

const ONBOARDED_KEY = 'kuota.onboarded';

const HELP_TABS = new Map<string, string>([
  ['ventas', 'Mis ventas'],
  ['cobros', 'Cobrar con KuotaPay'],
  ['agente', 'Agente WhatsApp']
]);

const SENSITIVE_SCREENS = new Set([
  'login',
  'onboarding_commerce',
  'onboarding_buyer',
  'formalization',
  'profile'
]);

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    if (on) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    /* sin almacenamiento */
  }
}

function AppShell() {
  const [appMode, setAppMode] = useState<'commerce' | 'buyer'>(() =>
    !getMerchantId() && getBuyerId() ? 'buyer' : 'commerce'
  );

  const [currentScreen, setCurrentScreen] = useState<string>(() => {
    if (!getMerchantId() && getBuyerId()) return 'buyer';
    if (!Capacitor.isNativePlatform()) return getMerchantId() ? 'dashboard' : 'welcome';
    if (!readFlag(ONBOARDED_KEY) || !getMerchantId()) return 'welcome';
    return 'dashboard';
  });

  const [activeTab, setActiveTab] = useState<string>(() =>
    !getMerchantId() && getBuyerId() ? 'buyer_home' : 'inicio'
  );

  const [salesSubTab, setSalesSubTab] = useState<'movimientos' | 'boletas' | 'liquidaciones'>('movimientos');
  const [initialSaleId, setInitialSaleId] = useState<string | null>(null);
  const [profileFocus, setProfileFocus] = useState<'validator' | null>(null);
  const [posInitialView, setPosInitialView] = useState<'K1' | 'K2'>('K2');
  const [productsInitialDetailCode, setProductsInitialDetailCode] = useState<'KUOTA_POS' | 'SALES_AGENT' | null>(null);
  const [productsInitialCode, setProductsInitialCode] = useState<'KUOTA_POS' | 'SALES_AGENT' | null>(null);
  const [phase4Tab, setPhase4Tab] = useState<'bnpl' | 'credit' | 'cashback' | 'network'>('cashback');
  const launchFeatures = usePublicFeatures();
  const [isFormal, setIsFormal] = useState<boolean>(false);
  const [accountChooserOpen, setAccountChooserOpen] = useState<boolean>(false);
  const [validatedBanner, setValidatedBanner] = useState<ValidatedPaymentAlert | null>(null);
  const [emergingBanner, setEmergingBanner] = useState<EmergingBannerItem | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(() => typeof navigator !== 'undefined' && !navigator.onLine);
  const [showWelcomeIntro, setShowWelcomeIntro] = useState<boolean>(() => !hasSeenIntro());
  const [activeTourRole, setActiveTourRole] = useState<OnboardingTourRole | null>(null);

  const [locked, setLocked] = useState<boolean>(
    () => Capacitor.isNativePlatform() && getAutoLockMinutes() > 0 && !!getMerchantId() && readFlag(ONBOARDED_KEY)
  );
  const unlocking = useRef(false);
  const backgroundedAt = useRef<number | null>(null);

  useSecureScreen(
    locked ||
      SENSITIVE_SCREENS.has(currentScreen) ||
      (currentScreen === 'dashboard' && activeTab === 'perfil') ||
      (currentScreen === 'buyer' && activeTab === 'buyer_account')
  );

  const [isNotificationsOpen, setIsNotificationsOpen] = useState<boolean>(false);
  const [notificationsSeen, setNotificationsSeen] = useState<boolean>(false);
  const [sessionId, setSessionId] = useState<string>('ses_v2_default');
  const device = useDeviceMode();
  useConsumerHardware();
  const appToast = useToast();
  const toastRef = useRef(appToast);
  useEffect(() => {
    toastRef.current = appToast;
  }, [appToast]);

  const goTo = useCallback((screen: string) => {
    trackScreen(screen);
    setCurrentScreen((prev) => {
      if (prev !== screen && typeof window !== 'undefined' && !Capacitor.isNativePlatform()) {
        try {
          window.history.pushState({ kuotaScreen: screen }, '');
        } catch {
          /* history restringido */
        }
      }
      return screen;
    });
  }, []);

  const initialScreenRef = useRef(currentScreen);

  useEffect(() => {
    if (typeof window === 'undefined' || Capacitor.isNativePlatform()) return;
    try {
      if (!window.history.state?.kuotaScreen) {
        window.history.replaceState({ kuotaScreen: initialScreenRef.current }, '');
      }
    } catch {
      /* history restringido */
    }
    const onPopState = (e: PopStateEvent) => {
      const target = e.state?.kuotaScreen;
      if (typeof target === 'string' && target.length > 0) {
        trackScreen(target);
        setCurrentScreen(target);
      } else {
        setCurrentScreen('welcome');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Sincronizar estado formal al iniciar sesión como comercio
  const refreshFormalState = useCallback(async () => {
    if (!getMerchantId()) return;
    try {
      const a = await profilesApi.access();
      setIsFormal(Boolean(a.ruc_verified));
    } catch {
      /* mantener estado actual */
    }
  }, []);

  useEffect(() => {
    initAnalytics();
    const mid = getMerchantId();
    if (!mid) return;
    identifyUser(mid, 'MERCHANT');
    void syncNativeBackgroundSession();
    let alive = true;
    profilesApi
      .access()
      .then((a) => {
        if (alive) setIsFormal(Boolean(a.ruc_verified));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // A1: selección de camino en Bienvenida ("Soy comercio" vs "Quiero comprar")
  const handleSelectRole = (role: 'MERCHANT' | 'BUYER', newSessionId: string) => {
    setSessionId(newSessionId);
    if (role === 'MERCHANT') {
      setAppMode('commerce');
      goTo('onboarding_commerce');
    } else {
      setAppMode('buyer');
      goTo('onboarding_buyer');
    }
  };

  // Cerrar sesión completo (BUG-03: limpia Comercio + Comprador + bóveda + huella)
  const handleLogout = useCallback(() => {
    resetUser();
    void logoutPayments().catch(() => {});
    if (getBuyerId()) void v2Api.logoutBuyer().catch(() => {});
    setMerchantId(null);
    setProviderId(null);
    setBuyerSession(null, null);
    setActiveProfile(null);
    setAccountChooserOpen(false);
    setIsFormal(false);
    setAppMode('commerce');
    resetSettings();
    clearListenerState();
    clearAllSwr();
    vaultClearAll();
    void forgetBiometric().catch(() => {});
    try {
      localStorage.removeItem('kuota.recent_contacts');
      localStorage.removeItem('kuota.v2.commerce_onboarding_draft');
      localStorage.removeItem('kuota.notified_inbox_ids');
      sessionStorage.removeItem('kuota.v2.commerce_onboarding_draft');
    } catch {
      /* sin almacenamiento */
    }
    setLocked(false);
    writeFlag(ONBOARDED_KEY, false);
    setActiveTab('inicio');
    goTo('welcome');
  }, [goTo]);

  // APK-078 · Estado sin conexión global
  useEffect(() => {
    const onOff = () => setIsOffline(true);
    const onOn = () => setIsOffline(false);
    window.addEventListener('offline', onOff);
    window.addEventListener('online', onOn);
    return () => {
      window.removeEventListener('offline', onOff);
      window.removeEventListener('online', onOn);
    };
  }, []);

  // Fluidez 60fps · Precarga silenciosa de las pestañas principales tras iniciar sesión
  useEffect(() => {
    if (currentScreen !== 'dashboard' && currentScreen !== 'buyer') return;
    const timer = window.setTimeout(() => {
      void import('./screens/dashboard/SalesScreen');
      void import('./screens/dashboard/CobrosFlow');
      void import('./screens/v2/AgentScreen');
      void import('./screens/dashboard/ProfileScreen');
      void import('./screens/v2/MyProductsScreen');
      void import('./screens/v2/BuyerApp');
    }, 650);
    return () => window.clearTimeout(timer);
  }, [currentScreen]);

  // V2-006 · Botón central "Cobrar": verifica formalidad → activación POS → integridad + PIN → K2 (o K1)
  const handleCenterCharge = useCallback(
    async (targetView: 'K1' | 'K2' = 'K2') => {
      try {
        const a = await profilesApi.access();
        setIsFormal(Boolean(a.ruc_verified));
        if (!a.ruc_verified && a.next_step === 'RUC_IN_REVIEW') {
          toastRef.current.info('Tu RUC está en revisión. Te avisaremos apenas quede aprobado.');
          return;
        }
        if (!a.ruc_verified || a.next_step === 'ADD_RUC') {
          track('formalization_gate_hit', { origin: 'center_charge' });
          goTo('formalization');
          return;
        }
        if (!a.payments_active || a.next_step === 'PAYWALL') {
          // Comercio formal sin plan POS → M2 (ficha del POS con «Activar»)
          setProductsInitialCode(null);
          setProductsInitialDetailCode('KUOTA_POS');
          goTo('my_products');
          return;
        }
      } catch {
        /* el servidor validará al abrir sesión */
      }

      // V5.16 · Ingreso directo a Cobrar sin pedir PIN (el comercio ya inició sesión en su dispositivo; solo verifica integridad Android)
      try {
        const integrity = await verifyDeviceBeforeCharge();
        if (!integrity.allowed) {
          toastRef.current.error(integrity.warning || 'Este dispositivo no cumple los controles de seguridad para cobrar.');
          return;
        }
        if (integrity.warning) toastRef.current.info(integrity.warning);
      } catch {
        /* continúa al flujo de cobros */
      }

      setPosInitialView(targetView);
      setAppMode('commerce');
      goTo('dashboard');
      setActiveTab('cobros');
    },
    [goTo]
  );

  // Validación periódica de sesión en Android nativo
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const check = () => {
      if (!getMerchantId() || document.visibilityState === 'hidden') return;
      apiRequest('/auth/me').catch((err: any) => {
        if (err?.status === 404 || err?.status === 401 || err?.code === 'SESSION_EXPIRED' || err?.code === 'NOT_AUTHENTICATED') {
          handleLogout();
        }
      });
    };
    check();
    const timer = window.setInterval(check, 120_000);
    const sub = NativeApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) check();
    });
    return () => {
      window.clearInterval(timer);
      sub.then((h) => h.remove());
    };
  }, [handleLogout]);

  // Evento global de cierre de sesión (token revocado o vencido)
  useEffect(() => {
    const onLogout = () => {
      handleLogout();
      toastRef.current.error('Tu sesión se cerró: iniciaste sesión en otro equipo o venció. Vuelve a ingresar con tu PIN.');
    };
    const onBuyerLogout = () => {
      setBuyerSession(null, null);
      if (!getMerchantId()) {
        handleLogout();
      } else {
        setAppMode('commerce');
        setActiveTab('inicio');
        goTo('dashboard');
      }
      toastRef.current.error('Tu sesión de comprador venció o fue cerrada en otro equipo.');
    };
    window.addEventListener('kuota:logout', onLogout);
    window.addEventListener('kuota:buyer-logout', onBuyerLogout);
    return () => {
      window.removeEventListener('kuota:logout', onLogout);
      window.removeEventListener('kuota:buyer-logout', onBuyerLogout);
    };
  }, [handleLogout, goTo]);

  // Bloqueo biométrico / PIN al volver del segundo plano (solo Android nativo)
  const promptUnlock = async (pinOnly = false) => {
    if (unlocking.current) return;
    unlocking.current = true;
    try {
      if (!pinOnly && isBiometricEnabled()) {
        try {
          const st = await KuotaBiometric.status();
          if (st.hasSigningKey) {
            // Desbloqueo estilo Yape: desafío firmado con llave EC P-256 en hardware + verificación en servidor
            await loginWithBiometric({
              merchantId: getMerchantId(),
              title: 'Desbloquear Kuota',
              subtitle: 'Usa tu huella o rostro para validar tu acceso'
            });
          } else {
            await KuotaBiometric.authenticate({
              title: 'Desbloquear Kuota',
              subtitle: 'Usa tu huella o rostro',
              negativeText: 'Usar PIN'
            });
          }
          setLocked(false);
          return;
        } catch (e: any) {
          if (e?.code === 'INVALIDATED' || e?.code === 'NOT_REGISTERED' || e?.code === 'BIOMETRIC_KEY_NOT_FOUND') {
            setBiometricEnabled(false);
            toastRef.current.info('Las huellas de tu teléfono cambiaron. Vuelve a vincular tu huella en Mi cuenta.');
          }
        }
      }
      await unlockWithPin();
      setLocked(false);
    } catch (e) {
      if (!isCancelled(e)) {
        toastRef.current.error((e as Error)?.message || 'No pudimos verificar tu identidad.');
      }
    } finally {
      unlocking.current = false;
    }
  };

  useEffect(() => {
    if (!locked) return;
    const t = window.setTimeout(() => void promptUnlock(), 350);
    return () => window.clearTimeout(t);
  }, [locked]);

  useEffect(() => {
    const markHidden = () => {
      if (getAutoLockMinutes() > 0 && getMerchantId()) {
        backgroundedAt.current = Date.now();
      }
    };
    const checkResume = () => {
      const mins = getAutoLockMinutes();
      const away = backgroundedAt.current ? Date.now() - backgroundedAt.current : 0;
      backgroundedAt.current = null;
      const canLock = !!getMerchantId() && (!Capacitor.isNativePlatform() || readFlag(ONBOARDED_KEY));
      if (mins > 0 && away >= mins * 60_000 && canLock) {
        forgetSession();
        setLocked(true);
      }
    };
    const onVis = () => {
      if (document.visibilityState === 'hidden') markHidden();
      else checkResume();
    };
    document.addEventListener('visibilitychange', onVis);
    const sub = Capacitor.isNativePlatform()
      ? NativeApp.addListener('appStateChange', ({ isActive }) => {
          if (!isActive) markHidden();
          else checkResume();
        })
      : null;
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      sub?.then((h) => h.remove());
    };
  }, []);

  // Botón físico Atrás en Android
  const accountChooserRef = useRef<HTMLDivElement>(null);
  useDialog(accountChooserRef, () => setAccountChooserOpen(false), { enabled: accountChooserOpen });

  const backRef = useRef<() => void>(() => {});
  useEffect(() => {
    backRef.current = () => {
      if (document.querySelector('[role="dialog"]')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } else if (locked) {
        NativeApp.exitApp();
      } else if (currentScreen === 'formalization' || currentScreen === 'my_products' || currentScreen === 'agentic_store' || currentScreen === 'phase4_hub') {
        goTo('dashboard');
      } else if (currentScreen === 'login' || currentScreen === 'onboarding_commerce' || currentScreen === 'onboarding_buyer') {
        goTo('welcome');
      } else if (currentScreen === 'welcome') {
        NativeApp.exitApp();
      } else if (appMode === 'buyer') {
        if (activeTab !== 'buyer_home') setActiveTab('buyer_home');
        else NativeApp.exitApp();
      } else if (activeTab !== 'inicio') {
        setActiveTab('inicio');
      } else {
        NativeApp.exitApp();
      }
    };
  });

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const sub = NativeApp.addListener('backButton', () => backRef.current());
    return () => {
      sub.then((h) => h.remove());
    };
  }, []);

  useEffect(() => {
    applyThemePreference();
    if (Capacitor.isNativePlatform()) {
      void StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onSchemeChange = () => applyThemePreference();
      mq.addEventListener?.('change', onSchemeChange);
      return () => mq.removeEventListener?.('change', onSchemeChange);
    }
  }, []);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    if (currentScreen === 'dashboard' || currentScreen === 'buyer') {
      void KuotaNotifications.requestPostPermission().catch(() => {});
    }
  }, [currentScreen]);

  // V6 · Validador Yape y Plin: banner in-app clickable + sincronización al volver a la app
  useEffect(() => {
    let dismissTimer: number | null = null;
    setCaptureHandler((alert) => {
      setValidatedBanner(alert);
      if (dismissTimer) window.clearTimeout(dismissTimer);
      dismissTimer = window.setTimeout(() => setValidatedBanner(null), 6000);
    });
    void refreshListener();
    const sub = Capacitor.isNativePlatform()
      ? NativeApp.addListener('appStateChange', ({ isActive }) => {
          if (isActive) void refreshListener();
        })
      : null;
    return () => {
      if (dismissTimer) window.clearTimeout(dismissTimer);
      setCaptureHandler(null);
      sub?.then((h) => h.remove());
    };
  }, []);

  // Notificaciones emergentes in-app + captura de toque desde notificación nativa Android (heads-up)
  const handleOpenNotifTarget = useCallback(
    (payload: NotificationTapPayload | { openTab?: string; saleId?: string }) => {
      const tab = payload.openTab;
      if (payload.saleId) {
        setSalesSubTab('movimientos');
        setInitialSaleId(payload.saleId);
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('ventas');
        return;
      }
      if (tab === 'pedidos') {
        setAppMode('commerce');
        goTo('agentic_store');
      } else if (tab === 'ventas') {
        setSalesSubTab('movimientos');
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('ventas');
      } else if (tab === 'agente') {
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('agente');
      } else if (tab === 'cobros') {
        void handleCenterCharge();
      } else if (tab === 'counter') {
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('inicio');
        window.setTimeout(() => window.dispatchEvent(new CustomEvent('kuota:open-counter')), 120);
      } else if (tab === 'quick_sale') {
        setSalesSubTab('movimientos');
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('ventas');
        window.setTimeout(() => window.dispatchEvent(new CustomEvent('kuota:open-quick-sale')), 120);
      } else if (tab === 'daily_close') {
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('inicio');
        window.setTimeout(() => window.dispatchEvent(new CustomEvent('kuota:open-daily-close')), 120);
      } else if (tab === 'battery_protect') {
        setProfileFocus('validator');
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('perfil');
        void KuotaNotifications.requestIgnoreBatteryOptimizations().catch(() => {});
      } else if (tab === 'inicio') {
        setAppMode('commerce');
        goTo('dashboard');
        setActiveTab('inicio');
      }
    },
    [goTo, handleCenterCharge]
  );

  useEffect(() => {
    let timer: number | undefined;
    const unsubBanner = onEmergingBanner((item) => {
      setEmergingBanner(item);
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => setEmergingBanner(null), 5500);
    });

    let tapHandle: { remove: () => void } | null = null;
    if (Capacitor.isNativePlatform()) {
      void KuotaNotifications.consumeInitialTap()
        .then((tap) => {
          if (tap && (tap.openTab || tap.saleId)) handleOpenNotifTarget(tap);
        })
        .catch(() => {});
      void KuotaNotifications.addListener('notificationTapped', (tap) => {
        handleOpenNotifTarget(tap);
      }).then((h) => {
        tapHandle = h;
      });
    }
    return () => {
      if (timer) window.clearTimeout(timer);
      unsubBanner();
      tapHandle?.remove();
    };
  }, [handleOpenNotifTarget]);

  // Monitor en vivo de la bandeja del comercio: cada aviso nuevo salta emergente con sonido en el celular
  useEffect(() => {
    const SEEN_INBOX_KEY = 'kuota.notified_inbox_ids';
    let initialized = false;
    let seenIds = new Set<string>();
    try {
      const saved = JSON.parse(localStorage.getItem(SEEN_INBOX_KEY) ?? '[]');
      if (Array.isArray(saved) && saved.length > 0) {
        seenIds = new Set(saved.map(String));
        initialized = true;
      }
    } catch {
      /* ignorar */
    }

    const persistSeen = () => {
      try {
        localStorage.setItem(SEEN_INBOX_KEY, JSON.stringify([...seenIds].slice(-120)));
      } catch {
        /* ignorar */
      }
    };

    const pollInbox = async () => {
      if (locked || !getMerchantId() || appMode !== 'commerce' || document.visibilityState === 'hidden') return;
      try {
        const res = await v2Api.getNotificationsInbox();
        const items = Array.isArray(res?.items) ? res.items : [];
        if (!initialized) {
          for (const it of items) {
            if (it?.id) seenIds.add(String(it.id));
          }
          initialized = true;
          persistSeen();
          return;
        }
        const freshUnread = items.filter((it: any) => it?.id && !it.read_at && !seenIds.has(String(it.id)));
        if (freshUnread.length === 0) return;
        setNotificationsSeen(false);
        for (const it of freshUnread.slice(0, 3)) {
          seenIds.add(String(it.id));
          const kindUpper = String(it.kind || '').toUpperCase();
          const isPay = kindUpper.includes('PAY') || kindUpper.includes('POS') || kindUpper.includes('SETTLE');
          const isAgent = kindUpper.includes('AGENT') || kindUpper.includes('ORDER') || kindUpper.includes('STORE');
          const targetTab = kindUpper.includes('ORDER') || kindUpper.includes('STORE')
            ? 'pedidos'
            : kindUpper.includes('AGENT')
              ? 'agente'
              : 'ventas';
          void dispatchEmergingAlert({
            id: String(it.id),
            title: String(it.title || 'Nuevo aviso Kuota'),
            body: String(it.body || ''),
            kind: isPay ? 'payment' : 'alert',
            channel: isPay ? 'payments' : isAgent ? 'agent' : 'general',
            openTab: targetTab,
            saleId: isPay && typeof it.ref_id === 'string' && it.ref_id.startsWith('sale_') ? it.ref_id : undefined
          });
        }
        persistSeen();
      } catch {
        /* silencioso si no hay red */
      }
    };

    void pollInbox();
    const interval = window.setInterval(() => void pollInbox(), 30_000);
    const sub = Capacitor.isNativePlatform()
      ? NativeApp.addListener('appStateChange', ({ isActive }) => {
          if (isActive) void pollInbox();
        })
      : null;

    return () => {
      window.clearInterval(interval);
      sub?.then((h) => h.remove());
    };
  }, [appMode, locked]);

  const enterCommerce = (autoTour = false) => {
    setAppMode('commerce');
    setActiveTab('inicio');
    goTo('dashboard');
    void refreshFormalState();
    if (autoTour && shouldAutoShowRoleTour('commerce')) {
      setActiveTourRole('commerce');
    }
  };

  const enterBuyer = (autoTour = false) => {
    setAppMode('buyer');
    setActiveTab('buyer_home');
    goTo('buyer');
    if (autoTour && shouldAutoShowRoleTour('buyer')) {
      setActiveTourRole('buyer');
    }
  };

  const handleCloseTour = useCallback(() => {
    setActiveTourRole((prev) => {
      if (prev) {
        markRoleTourSeen(prev);
        setActiveTab(prev === 'buyer' ? 'buyer_home' : 'inicio');
      }
      return null;
    });
  }, []);

  const handleSwitchToBuyer = async () => {
    if (getBuyerId()) {
      enterBuyer();
      return;
    }
    try {
      const res = await v3Api.activateBuyerFromMerchant({
        device_id: deviceId(),
        device_label: Capacitor.isNativePlatform() ? 'App Kuota (Android)' : 'Navegador (Web)'
      });
      setBuyerSession(res.buyer_id, res.buyer_token);
      toastRef.current.success(
        res.created
          ? '¡Perfil de comprador listo! Define tus límites de gasto antes de comprar.'
          : 'Cambiaste a tu perfil de comprador.'
      );
      enterBuyer();
    } catch (e: any) {
      toastRef.current.error(e?.message || 'No pudimos abrir tu perfil de comprador.');
    }
  };

  const openKuotaStudio = () => {
    window.open(KUOTA_STUDIO_URL, '_blank', 'noopener,noreferrer');
  };

  const handleReset = () => {
    setAppMode('commerce');
    setActiveTab('inicio');
    setProductsInitialDetailCode(null);
    setProductsInitialCode(null);
    goTo('welcome');
  };

  const renderScreen = () => {
    switch (currentScreen) {
      case 'welcome':
        if (showWelcomeIntro) {
          return (
            <WelcomeIntroStory
              onFinish={() => {
                markIntroSeen();
                setShowWelcomeIntro(false);
              }}
            />
          );
        }
        return (
          <WelcomeScreen
            onSelectRole={handleSelectRole}
            onLogin={() => goTo('login')}
            onSessionResolved={setSessionId}
            onOpenIntro={() => setShowWelcomeIntro(true)}
          />
        );

      case 'login':
        return (
          <LoginScreen
            initialIntent={appMode === 'buyer' ? 'BUYER' : 'COMMERCE'}
            onSuccess={(role, _profiles, accounts, preferredMode) => {
              writeFlag(ONBOARDED_KEY, true);
              if (accounts && accounts.includes('COMMERCE') && accounts.includes('BUYER')) {
                if (preferredMode === 'BUYER') {
                  enterBuyer();
                  return;
                }
                if (preferredMode === 'COMMERCE') {
                  enterCommerce();
                  return;
                }
                setAccountChooserOpen(true);
                enterCommerce();
                return;
              }
              if (role === 'BUYER' || (accounts && accounts.length === 1 && accounts[0] === 'BUYER')) {
                enterBuyer();
                return;
              }
              enterCommerce();
            }}
            onBack={() => goTo('welcome')}
          />
        );

      case 'onboarding_commerce':
        return (
          <CommerceOnboardingFlow
            sessionId={sessionId}
            onBack={() => goTo('welcome')}
            onFinishToHome={() => {
              writeFlag(ONBOARDED_KEY, true);
              enterCommerce(true);
            }}
            onFinishToFormalize={() => {
              writeFlag(ONBOARDED_KEY, true);
              setAppMode('commerce');
              goTo('formalization');
            }}
            onGoToLogin={() => {
              setAppMode('commerce');
              goTo('login');
            }}
          />
        );

      case 'onboarding_buyer':
        return (
          <BuyerOnboardingFlow
            onComplete={() => {
              writeFlag(ONBOARDED_KEY, true);
              enterBuyer(true);
            }}
            onBackToWelcome={() => goTo('welcome')}
            onGoToLogin={() => {
              setAppMode('buyer');
              goTo('login');
            }}
          />
        );

      case 'buyer':
        return (
          <BuyerApp
            activeTab={
              activeTab === 'buyer_network' || activeTab === 'buyer_prefs' || activeTab === 'buyer_account'
                ? activeTab
                : 'buyer_home'
            }
            onTabChange={(t) => setActiveTab(t)}
            onLogout={handleLogout}
            hasCommerceAccount={!!getMerchantId()}
            onSwitchToCommerce={() => enterCommerce()}
            onOpenTour={() => setActiveTourRole('buyer')}
          />
        );

      case 'formalization':
        return (
          <FormalizationFlow
            onClose={() => {
              goTo('dashboard');
              void refreshFormalState();
            }}
            onFormalizedToPos={(formal) => {
              setIsFormal(Boolean(formal));
              setProductsInitialDetailCode(null);
              setProductsInitialCode('KUOTA_POS');
              goTo('my_products');
            }}
            onFormalizedToHome={(formal) => {
              setIsFormal(Boolean(formal));
              enterCommerce();
            }}
          />
        );

      case 'my_products':
        return (
          <MyProductsScreen
            initialDetailCode={productsInitialDetailCode}
            initialActivateCode={productsInitialCode}
            onBack={() => {
              setProductsInitialDetailCode(null);
              setProductsInitialCode(null);
              goTo('dashboard');
            }}
            onOpenFormalize={() => {
              setProductsInitialDetailCode(null);
              setProductsInitialCode(null);
              goTo('formalization');
            }}
            onConfigureProduct={(code) => {
              setProductsInitialDetailCode(null);
              setProductsInitialCode(null);
              if (code === 'KUOTA_POS') {
                void handleCenterCharge('K1');
              } else if (code === 'SALES_AGENT') {
                goTo('dashboard');
                setActiveTab('agente');
              } else if (code === 'AGENTIC_STORE') {
                goTo('agentic_store');
              } else if (code === 'BNPL_DAILY' && launchFeatures.credit) {
                setPhase4Tab('bnpl');
                goTo('phase4_hub');
              } else if (code === 'LEVEL_CREDIT' && launchFeatures.credit) {
                setPhase4Tab('credit');
                goTo('phase4_hub');
              } else if (code === 'BNPL_DAILY' || code === 'LEVEL_CREDIT') {
                toastRef.current.info('Este módulo estará disponible próximamente.');
              } else {
                setProfileFocus('validator');
                goTo('dashboard');
                setActiveTab('perfil');
              }
            }}
          />
        );

      case 'agentic_store':
        return (
          <AgenticStoreScreen
            onBack={() => goTo('dashboard')}
            onOpenFormalize={() => goTo('formalization')}
          />
        );

      case 'phase4_hub':
        return (
          <Phase4HubScreen
            key={phase4Tab}
            initialTab={phase4Tab}
            onBack={() => goTo('dashboard')}
            onOpenProfile={() => {
              goTo('dashboard');
              setActiveTab('perfil');
            }}
          />
        );

      case 'dashboard':
      default:
        if (activeTab === 'ventas') {
          return (
            <SalesScreen
              key={salesSubTab}
              initialSubTab={salesSubTab}
              initialSaleId={initialSaleId}
              onConsumeInitialSale={() => setInitialSaleId(null)}
              onOpenFormalize={() => goTo('formalization')}
              onOpenPosList={() => void handleCenterCharge('K1')}
            />
          );
        }
        if (activeTab === 'cobros') {
          return (
            <CobrosFlow
              key={posInitialView}
              initialView={posInitialView}
              onBack={() => setActiveTab('inicio')}
              onNavigateTab={(tab) => {
                if (tab === 'ventas') setSalesSubTab('movimientos');
                setActiveTab(tab);
              }}
            />
          );
        }
        if (activeTab === 'agente') {
          return (
            <AgentScreen
              onOpenProductsActivate={() => {
                setProductsInitialDetailCode(null);
                setProductsInitialCode('SALES_AGENT');
                goTo('my_products');
              }}
              onOpenFormalize={() => goTo('formalization')}
              onOpenCatalog={openKuotaStudio}
            />
          );
        }
        if (activeTab === 'perfil') {
          return (
            <ProfileScreen
              initialFocus={profileFocus}
              onBack={() => {
                setProfileFocus(null);
                setActiveTab('inicio');
              }}
              onLogout={handleLogout}
              onOpenFormalize={() => goTo('formalization')}
              onOpenProducts={() => {
                setProductsInitialDetailCode(null);
                setProductsInitialCode(null);
                goTo('my_products');
              }}
              onOpenCatalog={openKuotaStudio}
              onFormalStatusChange={setIsFormal}
              onSwitchToBuyer={handleSwitchToBuyer}
              onOpenTour={() => setActiveTourRole('commerce')}
              onOpenCounter={() => {
                setProfileFocus(null);
                setActiveTab('inicio');
                window.setTimeout(() => window.dispatchEvent(new CustomEvent('kuota:open-counter')), 120);
              }}
            />
          );
        }
        return (
          <HomeScreen
            onNavigateTab={(tab) => {
              if (tab === 'ventas') setSalesSubTab('movimientos');
              if (tab === 'cobros') {
                void handleCenterCharge();
                return;
              }
              goTo('dashboard');
              setActiveTab(tab);
            }}
            onOpenSaleDetail={(saleId) => {
              setSalesSubTab('movimientos');
              setInitialSaleId(saleId);
              goTo('dashboard');
              setActiveTab('ventas');
            }}
            onOpenProducts={() => {
              setProductsInitialDetailCode(null);
              setProductsInitialCode(null);
              goTo('my_products');
            }}
            onOpenFormalize={() => goTo('formalization')}
            onOpenCharge={() => void handleCenterCharge()}
            onOpenStore={() => goTo('agentic_store')}
            onOpenPhase4={(t) => {
              setPhase4Tab(t);
              goTo('phase4_hub');
            }}
            onOpenProfile={() => {
              goTo('dashboard');
              setActiveTab('perfil');
            }}
            onOpenNotifications={() => setIsNotificationsOpen(true)}
            onOpenTour={() => setActiveTourRole('commerce')}
            onFormalStatusChange={setIsFormal}
            onLogout={handleLogout}
            notificationsSeen={notificationsSeen}
          />
        );
    }
  };

  const showBottomNav = currentScreen === 'dashboard' || currentScreen === 'buyer';

  return (
    <div
      className={
        device
          ? 'w-full h-[100dvh] overflow-hidden'
          : 'flex flex-col xl:flex-row items-center justify-center gap-6 w-full max-w-7xl mx-auto py-2'
      }
    >
      <div className="relative">
        <PhoneSimulator
          currentScreenKey={currentScreen}
          onNavigate={goTo}
          activeTab={activeTab}
          navMode={appMode}
          isFormal={isFormal}
          showBottomNav={showBottomNav}
          bare={device}
          showBack={false}
          onTabChange={(tab) => {
            if (appMode === 'buyer') {
              setActiveTab(tab);
              goTo('buyer');
              return;
            }
            if (tab === 'cobros') {
              void handleCenterCharge();
              return;
            }
            if (tab === 'ventas') setSalesSubTab('movimientos');
            goTo('dashboard');
            setActiveTab(tab);
          }}
        >
          {/* APK-078 · Aviso global compacto sin conexión */}
          {isOffline && (
            <div data-floating-banner="1" role="status" className="mx-3 mt-1.5 px-3 py-1 rounded-full bg-amber-600 text-white text-[11px] font-semibold text-center z-40 shrink-0 truncate">
              Sin conexión · Tus pagos se sincronizan al volver la red
            </div>
          )}

          {/* v3.9 · Manejo global de HTTP 426 APP_UPDATE_REQUIRED y aviso suave de nueva versión */}
          <AppUpdateOverlay />

          {/* V6 · Píldora compacta de pago validado → abre directo detalle */}
          <AnimatePresence>
            {!locked && validatedBanner && (
              <m.div
                data-floating-banner="1"
                initial={{ opacity: 0, y: -14, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -12, scale: 0.96 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="absolute top-[max(10px,calc(env(safe-area-inset-top,0px)+6px))] inset-x-3 flex justify-center z-50 pointer-events-none"
              >
                <div className="pointer-events-auto w-auto max-w-[min(90vw,336px)] rounded-full bg-[#0B2545] text-[#FFFEFF] pl-2 pr-2.5 py-1.5 border border-emerald-400/45 shadow-[0_8px_22px_rgba(6,13,28,0.32)] flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = validatedBanner.saleId;
                      setValidatedBanner(null);
                      setSalesSubTab('movimientos');
                      setInitialSaleId(targetId);
                      setAppMode('commerce');
                      goTo('dashboard');
                      setActiveTab('ventas');
                    }}
                    className="flex items-center gap-2 text-left min-w-0 flex-1 cursor-pointer"
                  >
                    <span className="w-6 h-6 rounded-full bg-emerald-400/20 border border-emerald-300/35 text-emerald-300 flex items-center justify-center shrink-0">
                      <CheckCircle2 size={14} />
                    </span>
                    <div className="min-w-0">
                      <p className="font-display text-xs font-semibold truncate leading-tight">
                        {validatedBanner.source === 'YAPE'
                          ? 'Te yapearon'
                          : validatedBanner.source === 'PLIN'
                            ? 'Te plinearon'
                            : 'Abono'}{' '}
                        S/ {(validatedBanner.amountCents / 100).toFixed(2)}
                      </p>
                      <p className="text-[10.5px] text-emerald-200/95 truncate leading-tight">
                        {validatedBanner.payerName ? `${validatedBanner.payerName} · ` : ''}Ver detalle
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label="Cerrar alerta"
                    onClick={() => setValidatedBanner(null)}
                    className="w-6 h-6 rounded-full hover:bg-white/15 flex items-center justify-center cursor-pointer shrink-0"
                  >
                    <X size={13} />
                  </button>
                </div>
              </m.div>
            )}
          </AnimatePresence>

          {/* Píldora emergente superior compacta para pedidos, agente WhatsApp y KuotaPay */}
          <AnimatePresence>
            {!locked && emergingBanner && !validatedBanner && (
              <m.div
                data-floating-banner="1"
                initial={{ opacity: 0, y: -14, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -12, scale: 0.96 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="absolute top-[max(10px,calc(env(safe-area-inset-top,0px)+6px))] inset-x-3 flex justify-center z-50 pointer-events-none"
              >
                <div
                  className={`pointer-events-auto w-auto max-w-[min(90vw,336px)] rounded-full bg-[#0B2545] pl-2 pr-2.5 py-1.5 flex items-center gap-2 text-[#FFFEFF] border shadow-[0_8px_22px_rgba(6,13,28,0.32)] ${
                    emergingBanner.kind === 'payment'
                      ? 'border-emerald-300/45'
                      : emergingBanner.kind === 'warning'
                        ? 'border-amber-300/45'
                        : 'border-[#AFC5F6]/35'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      const target = emergingBanner;
                      setEmergingBanner(null);
                      handleOpenNotifTarget(target);
                    }}
                    className="flex items-center gap-2 text-left min-w-0 flex-1 cursor-pointer"
                  >
                    <span className="w-6 h-6 rounded-full bg-white/12 flex items-center justify-center shrink-0">
                      <Bell size={13} />
                    </span>
                    <div className="min-w-0">
                      <p className="font-display text-xs font-semibold truncate leading-tight">{emergingBanner.title}</p>
                      <p className="text-[10.5px] text-white/85 truncate leading-tight">{emergingBanner.body}</p>
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label="Cerrar notificación"
                    onClick={() => setEmergingBanner(null)}
                    className="w-6 h-6 rounded-full hover:bg-white/15 flex items-center justify-center cursor-pointer shrink-0"
                  >
                    <X size={13} />
                  </button>
                </div>
              </m.div>
            )}
          </AnimatePresence>

          {!locked && (
            <m.div
              data-screen-host="1"
              key={currentScreen === 'buyer' ? 'buyer' : `${currentScreen}-${activeTab}`}
              initial={{ opacity: 0.88 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.11, ease: 'easeOut' }}
              className="flex-1 flex flex-col h-full min-h-0"
            >
              <Suspense fallback={<ScreenFallback />}>{renderScreen()}</Suspense>
            </m.div>
          )}

          {/* P11 · Centro de notificaciones */}
          {!locked && (
            <NotificationsSheet
              isOpen={isNotificationsOpen}
              onClose={() => setIsNotificationsOpen(false)}
              onSeen={() => setNotificationsSeen(true)}
            />
          )}

          {/* A3 · Selector de cuenta Liquid Glass cuando el mismo celular tiene Comercio + Comprador */}
          {!locked && accountChooserOpen && (
            <div className="fixed inset-0 z-50 bg-[#061026]/45 backdrop-blur-sm flex items-center justify-center p-5" onClick={() => setAccountChooserOpen(false)}>
              <div ref={accountChooserRef} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} className="w-full max-w-xs lg-surface-strong rounded-[32px] p-5 space-y-3">
                <h2 className="text-base font-black text-[#0b2545]">¿Con qué perfil quieres entrar?</h2>
                <p className="text-xs text-[#4a5f7e]">
                  Tu celular tiene activo tu perfil de comercio y tu perfil de comprador en Kuota Commerce.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setAccountChooserOpen(false);
                    enterCommerce();
                  }}
                  className="w-full p-3.5 rounded-2xl bg-[#eff3ff] hover:bg-[#e7eefe] border border-[#b6ccfd] flex items-center gap-3 text-left cursor-pointer"
                >
                  <div className="w-10 h-10 rounded-xl bg-[#1a3bb0] text-white flex items-center justify-center">
                    <Store size={19} />
                  </div>
                  <div>
                    <p className="text-xs font-black text-[#0b2545]">Soy comercio</p>
                    <p className="text-[10px] text-[#4a5f7e]">Ventas, Validador, POS, Agente y Tienda</p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAccountChooserOpen(false);
                    enterBuyer();
                  }}
                  className="w-full p-3.5 rounded-2xl bg-slate-50 hover:bg-[#eff3ff] border border-[#e1e8f8] flex items-center gap-3 text-left cursor-pointer"
                >
                  <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center">
                    <ShoppingBag size={19} />
                  </div>
                  <div>
                    <p className="text-xs font-black text-[#0b2545]">Quiero comprar</p>
                    <p className="text-[10px] text-[#4a5f7e]">Agente IA, Red de Comercios y 360 Pay</p>
                  </div>
                </button>
              </div>
            </div>
          )}

          {/* Pantalla de bloqueo automático (v4.1 · configurable 0 / 1 / 3 / 5 min) */}
          <AppLockOverlay
            open={locked}
            biometricEnabled={isBiometricEnabled()}
            onUnlock={() => void promptUnlock()}
            onUnlockPin={() => void promptUnlock(true)}
            onLogout={handleLogout}
          />

          {/* Guía interactiva post-registro Apple Liquid Glass (Comercio y Comprador) */}
          {!locked && (currentScreen === 'dashboard' || currentScreen === 'buyer') && (
            <OnboardingTour
              open={activeTourRole !== null}
              role={activeTourRole ?? appMode}
              onClose={handleCloseTour}
              onPreviewTab={(tab) => {
                if (tab !== 'cobros') setActiveTab(tab);
              }}
            />
          )}

          {!locked &&
            (currentScreen === 'dashboard' || currentScreen === 'buyer') &&
            HELP_TABS.has(activeTab) && (
              <HelpFab
                screenName={HELP_TABS.get(activeTab)!}
                onStartTour={() => setActiveTourRole(appMode)}
              />
            )}

          <PinPromptHost />
          <ToastViewport />
        </PhoneSimulator>
      </div>

      {/* Panel de vista previa desktop: solo en desarrollo (tree-shaked en producción, P1-09) */}
      {import.meta.env.DEV && !device && (
        <div className="w-full max-w-md bg-slate-800/90 backdrop-blur rounded-3xl p-5 border border-slate-700 text-white shadow-2xl space-y-4">
          <div className="flex items-center justify-between border-b border-slate-700 pb-3">
            <div className="flex items-center gap-2">
              <img src="/brand/Kuotalogotiposvg.svg" alt="Kuota" className="h-6 object-contain brightness-0 invert" />
              <span className="text-xs text-blue-300 font-bold">| App v2</span>
            </div>
            <button
              type="button"
              onClick={handleReset}
              className="p-1.5 bg-slate-700 hover:bg-slate-600 rounded-lg text-slate-300 hover:text-white transition flex items-center gap-1 text-xs font-semibold cursor-pointer"
            >
              <RotateCcw size={14} /> Reiniciar
            </button>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-blue-300">
              <Sparkles size={14} /> Acceso y registro v2
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <button type="button" onClick={() => goTo('welcome')} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'welcome' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                A1 · Bienvenida
              </button>
              <button type="button" onClick={() => goTo('login')} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'login' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                A2 · Iniciar sesión
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('onboarding_commerce'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'onboarding_commerce' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                R1–R6 · Registro comercio
              </button>
              <button type="button" onClick={() => { setAppMode('buyer'); goTo('onboarding_buyer'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'onboarding_buyer' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                U1–U5 · Quiero comprar
              </button>
            </div>
          </div>

          <div className="space-y-2 pt-2 border-t border-slate-700">
            <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-300">
              <Store size={14} /> Comercio v2 (sin crédito activo)
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('dashboard'); setActiveTab('inicio'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'dashboard' && activeTab === 'inicio' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                I1 · Inicio
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); setSalesSubTab('movimientos'); goTo('dashboard'); setActiveTab('ventas'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'dashboard' && activeTab === 'ventas' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                V1/V5/V7 · Ventas y Boletas
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('dashboard'); setActiveTab('cobros'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'dashboard' && activeTab === 'cobros' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                K2 · Cobrar POS (1%)
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('dashboard'); setActiveTab('agente'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'dashboard' && activeTab === 'agente' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                G3 · Agente WhatsApp
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); setProductsInitialCode(null); goTo('my_products'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'my_products' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                M1–M3 · Mis productos
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('formalization'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'formalization' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                F1–F6 · Formalizarme (RUC)
              </button>
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('agentic_store'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'agentic_store' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                F3 · Tienda Agentic
              </button>
              {launchFeatures.credit && (
                <button type="button" onClick={() => { setAppMode('commerce'); setPhase4Tab('bnpl'); goTo('phase4_hub'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'phase4_hub' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                  F4 · BNPL · Cashback · Red
                </button>
              )}
              <button type="button" onClick={() => { setAppMode('commerce'); goTo('dashboard'); setActiveTab('perfil'); }} className={`p-2 rounded-xl text-left cursor-pointer col-span-2 ${currentScreen === 'dashboard' && activeTab === 'perfil' ? 'bg-[#1a3bb0] font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                P1–P10 · Cuenta del comercio
              </button>
            </div>
          </div>

          <div className="space-y-2 pt-2 border-t border-slate-700">
            <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-300">
              <ShoppingBag size={14} /> Quiero comprar (Kuota Commerce)
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <button type="button" onClick={() => { setAppMode('buyer'); goTo('buyer'); setActiveTab('buyer_home'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'buyer' && activeTab === 'buyer_home' ? 'bg-emerald-600 font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                B1 · Inicio / Agente
              </button>
              <button type="button" onClick={() => { setAppMode('buyer'); goTo('buyer'); setActiveTab('buyer_network'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'buyer' && activeTab === 'buyer_network' ? 'bg-emerald-600 font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                Red de Comercios
              </button>
              <button type="button" onClick={() => { setAppMode('buyer'); goTo('buyer'); setActiveTab('buyer_prefs'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'buyer' && activeTab === 'buyer_prefs' ? 'bg-emerald-600 font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                B8 · Prefs
              </button>
              <button type="button" onClick={() => { setAppMode('buyer'); goTo('buyer'); setActiveTab('buyer_account'); }} className={`p-2 rounded-xl text-left cursor-pointer ${currentScreen === 'buyer' && activeTab === 'buyer_account' ? 'bg-emerald-600 font-bold' : 'bg-slate-700/60 hover:bg-slate-700'}`}>
                U8 · Cuenta
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <PinPromptProvider>
        <AppShell />
      </PinPromptProvider>
    </ToastProvider>
  );
}

export default App;
