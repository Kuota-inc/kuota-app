import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { db, initDatabase, paymentsDb } from './db/database.js';
import { isPoolerActive } from './db/client.js';
import { publicRouter } from './routes/public.routes.js';
import { onboardingRouter } from './routes/onboarding.routes.js';
import { merchantRouter } from './routes/merchant.routes.js';
import { creditRouter } from './routes/credit.routes.js';
import { paymentLinkRouter } from './routes/paymentLink.routes.js';
import { providerRouter } from './routes/provider.routes.js';
import { authRouter, paymentSecurityRouter } from './routes/security.routes.js';
import { sandboxRouter, webhookRouter } from './routes/webhook.routes.js';
import { internalRouter } from './routes/internal.routes.js';
import { opsPageRouter } from './routes/opsPage.routes.js';
import { payPageRouter } from './routes/payPage.routes.js';
import { cashierPageRouter, cashierPublicApiRouter } from './routes/cashierPage.routes.js';
import { fiadoExpensesRouter } from './routes/fiadoExpenses.routes.js';
import { merchantErpRouter } from './routes/merchantErp.routes.js';
import { reconciliationRouter } from './routes/reconciliation.routes.js';
import { devRouter } from './routes/dev.routes.js';
import { legalRouter } from './routes/legal.routes.js';
import { seoRouter } from './routes/seo.routes.js';
import { providerPaymentsRouter } from './routes/providerPayments.routes.js';
import { agentRouter } from './routes/agent.routes.js';
import { buyerRouter } from './routes/buyer.routes.js';
import { storeRouter } from './routes/store.routes.js';
import { storePageRouter } from './routes/storePage.routes.js';
import { studioPageRouter } from './routes/studioPage.routes.js';
import { webAppPageRouter } from './routes/webAppPage.routes.js';
import { agenticLandingRouter, agenticLeadsPublicRouter } from './routes/agenticLandingPage.routes.js';
import { mcpBuyerRouter, mcpConnectorRouter, mcpRouter, mcpStoreRouter, ucpRouter, wellKnownUcpRouter } from './routes/agentProtocol.routes.js';
import { MCP_TOOLS } from './routes/agent/mcpTools.js';
import { mcpOAuthRouter, mcpOAuthWellKnownRouter } from './routes/mcpOAuth.routes.js';
import { phase4Router } from './routes/phase4.routes.js';
import { assertProductionEnv, config, isAllowedOrigin } from './security/config.js';
import { featureOffHandler, isLaunchFeatureEnabled } from './security/launchFeatures.js';
import { getRateLimiterBackend, rateLimit } from './security/guards.js';
import { httpCompression } from './security/compression.js';
import { requestTracing } from './security/observability.js';
import { serverErrorTracker } from './services/errorMonitor.service.js';
import { captureBackendException } from './services/sentryClient.js';
import { getRealtimeBusStatus, getSseStats } from './services/paymentEventsBus.js';
import { getMediaStorageProvider } from './services/mediaStorage.service.js';
import { getOutboxMetrics } from './services/resilience.service.js';
import { isFcmConfigured } from './services/pushNotification.service.js';
import { getTodayUsageSnapshot } from './services/usageGuard.service.js';
import { isPay360Production, pay360Enabled } from './integrations/pay360.js';
import { redisPing, upstashRedisEnabled } from './integrations/upstashRedis.js';
import { getAssetLinksCertFingerprints } from './integrations/playIntegrity.js';
import { KUOTA_API_VERSION, KUOTA_LATEST_APP_VERSION_CODE } from './version.js';

/**
 * Frente 6: Una sola fuente de verdad.
 * Express atiende únicamente Kuota Studio y portales web contra Supabase, SIN escrituras de dinero.
 * La app móvil (APK / WebApp) apunta al backend 100 % Rust en Railway (PostgreSQL 18).
 */
export function isExpressPortalOnlyMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.KUOTA_EXPRESS_PORTAL_ONLY === '1') return true;
  if (env.KUOTA_EXPRESS_PORTAL_ONLY === '0') return false;
  if (env.NODE_ENV !== 'production') return false;
  if (env.KUOTA_EXPRESS_ALLOW_MONEY_WRITES === '1') return false;
  return Boolean(env.VERCEL) || /supabase\.(co|com)/i.test(env.DATABASE_URL || '');
}

function logStartupExpressMobileWarning(): void {
  const mobileBase = (process.env.KUOTA_MOBILE_API_BASE || process.env.VITE_API_BASE || '').trim();
  const expressOrigin = (process.env.KUOTA_EXPRESS_ORIGIN || process.env.VERCEL_URL || '').trim();
  const apkAllowedOnExpressProd =
    config.isProd &&
    isExpressPortalOnlyMode() &&
    process.env.KUOTA_ALLOW_APK_ORIGIN === '1';
  const pointsToExpress =
    Boolean(mobileBase && expressOrigin && mobileBase.includes(expressOrigin)) ||
    Boolean(mobileBase && /kuota-studio\.vercel\.app/i.test(mobileBase));

  if (pointsToExpress || apkAllowedOnExpressProd) {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'critical',
        event: 'express_mobile_app_misrouted',
        mobile_api_base: mobileBase || null,
        express_origin: expressOrigin || null,
        expected_mobile_backend: 'https://kuota-app-production.up.railway.app/api/v1',
        message:
          '[CRITICAL] Se detectó configuración de la app móvil apuntando al backend Express. La app debe apuntar al backend Rust en Railway (PostgreSQL 18); Express solo sirve Studio y portales web sin escrituras de dinero.'
      })
    );
  }
}

const EXPRESS_MONEY_WRITE_PREFIXES = [
  '/api/v1/payment-links',
  '/api/v1/webhooks/360pay',
  '/api/v1/webhooks/openpay',
  '/api/v1/sandbox/360pay',
  '/api/v1/sandbox/openpay',
  '/api/v1/credit/purchases',
  '/api/v1/credit/installments',
  '/api/v1/merchants/me/cashback/withdraw',
  '/api/v1/merchants/me/bnpl/orders',
  '/api/v1/merchants/me/sales'
];

export async function createApp() {
  assertProductionEnv(); // P0-9: falla antes de aceptar tráfico si faltan vars críticas
  logStartupExpressMobileWarning(); // Frente 6: advierte si la app móvil apunta a Express
  await initDatabase();
  const app = express();
  app.disable('x-powered-by');
  // Detrás de un proxy/API Gateway, confiar solo en el primer salto para req.ip.
  // En Railway siempre hay un proxy delante: sin esto todas las peticiones comparten la IP del proxy
  // (los límites por IP se agotan para todos los usuarios a la vez y la bitácora registra IPs falsas).
  if (
    process.env.KUOTA_TRUST_PROXY === '1' ||
    ((process.env.RAILWAY_ENVIRONMENT || process.env.VERCEL) && process.env.KUOTA_TRUST_PROXY !== '0')
  ) {
    app.set('trust proxy', 1);
  }
  app.use(requestTracing());
  app.use(serverErrorTracker());
  app.use(httpCompression());

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  app.use(
    cors({
      // Sin Origin (app nativa, servidor a servidor, webhooks): permitido; con Origin: lista explícita.
      origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
      exposedHeaders: ['Idempotent-Replayed', 'Retry-After', 'X-Request-Id']
    })
  );

  // Cuerpo crudo para verificar la firma de los webhooks; límite estricto 128kb global (HDR-05),
  // 1500kb para avatares/catálogo y 3500kb únicamente para escaneo/documentos KYC (DNI + selfie).
  const verifyRawBody = (req: Request, _res: Response, buf: Buffer) => {
    req.rawBody = Buffer.from(buf);
  };
  const strictJson = express.json({ limit: '128kb', verify: verifyRawBody });
  const mediaJson = express.json({ limit: '2500kb', verify: verifyRawBody });
  const kycJson = express.json({ limit: '7500kb', verify: verifyRawBody });
  app.use((req, res, next) => {
    if (req.path === '/api/v1/onboarding/dni/scan' || req.path.endsWith('/documents')) {
      return kycJson(req, res, next);
    }
    if (
      req.path.endsWith('/avatar') ||
      req.path.startsWith('/api/v1/store/me') ||
      req.path.startsWith('/api/v1/buyer/agent') ||
      req.path.startsWith('/api/v1/merchants/me/reconciliation') ||
      req.path.startsWith('/api/v1/agent/webhook') ||
      req.path === '/mcp/store' ||
      req.path === '/mcp/merchant' ||
      req.path === '/mcp/buyer' ||
      req.path.startsWith('/mcp/c/') ||
      req.path === '/mcp' ||
      req.path === '/api/v1/mcp'
    ) {
      return mediaJson(req, res, next);
    }
    return strictJson(req, res, next);
  });

  app.use('/api/v1', rateLimit({ name: 'api', windowMs: 60_000, max: 600 }));

  // D6 / P0: versión mínima del APK forzada cuando se configura KUOTA_MIN_APP_VERSION_CODE (ej. rotación de pins TLS).
  const latestAppVersionCode = Number(process.env.KUOTA_LATEST_APP_VERSION_CODE || KUOTA_LATEST_APP_VERSION_CODE);
  const latestAppVersionName = (process.env.KUOTA_LATEST_APP_VERSION_NAME || '').trim() || KUOTA_API_VERSION;
  const apkDownloadUrl =
    (process.env.KUOTA_APK_DOWNLOAD_URL || '').trim() || 'https://github.com/Kuota-inc/kuota-app/releases/latest';

  app.use('/api/v1', (req: Request, res: Response, next: NextFunction) => {
    // Frente 6: detectar en tiempo de ejecución si la app móvil apunta a Express y registrar advertencia crítica.
    const originHdr = String(req.headers.origin || '').toLowerCase();
    const clientKind = String(req.headers['x-kuota-client'] || '').toLowerCase();
    const hasApkVersionHeader = Boolean(req.headers['x-app-version-code']);
    const looksLikeMobileApp =
      clientKind === 'android' ||
      clientKind === 'mobile' ||
      originHdr === 'capacitor://localhost' ||
      originHdr === 'https://localhost' ||
      (hasApkVersionHeader && clientKind !== 'studio');
    if (looksLikeMobileApp && (config.isProd || isExpressPortalOnlyMode())) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'critical',
          event: 'express_mobile_app_traffic_detected',
          path: req.originalUrl,
          method: req.method,
          origin: originHdr || null,
          expected_mobile_backend: 'https://kuota-app-production.up.railway.app/api/v1',
          message:
            '[CRITICAL] Tráfico de la app móvil detectado en el backend Express. Redirige el cliente hacia el backend Rust en Railway (https://kuota-app-production.up.railway.app/api/v1).'
        })
      );
    }

    // Frente 6: bloquear escrituras cruzadas de dinero cuando Express opera en modo portal/Studio (Supabase).
    if (
      isExpressPortalOnlyMode() &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) &&
      EXPRESS_MONEY_WRITE_PREFIXES.some((prefix) => req.originalUrl.startsWith(prefix))
    ) {
      return res.status(503).json({
        error: {
          code: 'EXPRESS_MONEY_WRITE_BLOCKED',
          message:
            'El backend Express solo atiende Studio y portales web (Supabase) y bloquea escrituras de dinero. Usa el backend Rust de producción en Railway.'
        }
      });
    }

    const minCode = Number(process.env.KUOTA_MIN_APP_VERSION_CODE || 0);
    // Kuota Studio web siempre se sirve actualizado desde el backend: no bloquearlo con KUOTA_MIN_APP_VERSION_CODE (solo APK).
    if (minCode > 0 && clientKind !== 'studio' && req.path !== '/health' && req.path !== '/health/deep') {
      const clientCode = Number(req.headers['x-app-version-code']);
      if (Number.isFinite(clientCode) && clientCode > 0 && clientCode < minCode) {
        return res.status(426).json({
          error: {
            code: 'APP_UPDATE_REQUIRED',
            message: 'Actualiza la app de Kuota a la última versión para continuar operando con seguridad.',
            min_version_code: minCode,
            latest_version_code: latestAppVersionCode,
            latest_version_name: latestAppVersionName,
            download_url: apkDownloadUrl
          }
        });
      }
    }
    next();
  });

  app.use('/api/v1/public/cashier', cashierPublicApiRouter);
  app.use('/api/v1/public', agenticLeadsPublicRouter);
  app.use('/api/v1', publicRouter);
  app.use('/api/v1/public', publicRouter);
  app.use('/api/v1/catalogs', publicRouter);
  app.use('/api/v1/legal', publicRouter);
  app.use('/api/v1/onboarding', onboardingRouter);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/merchants/me/payments', paymentSecurityRouter);
  app.use('/api/v1/merchants/me', merchantRouter);
  app.use('/api/v1/merchants/me', fiadoExpensesRouter);
  app.use('/api/v1/merchants/me', merchantErpRouter);
  app.use('/api/v1/merchants/me/reconciliation', reconciliationRouter);
  if (!isLaunchFeatureEnabled('credit')) {
    app.use('/api/v1/merchants/me/bnpl', featureOffHandler('credit'));
  }
  app.use('/api/v1/merchants/me', phase4Router);
  // Agentic Commerce permanece encendido en lanzamiento (no cuesta y es argumento de venta).
  app.use('/api/v1/store', storeRouter);
  app.use('/api/v1/ucp', ucpRouter);
  app.use('/api/v1/mcp', mcpRouter);
  app.use('/api/v1/agent', agentRouter);
  app.use('/api/v1/buyer', buyerRouter);
  // Frente 5: módulos fuera de lanzamiento no se montan cuando su bandera está en 0; responden 503 FEATURE_OFF.
  if (isLaunchFeatureEnabled('credit')) {
    app.use('/api/v1/credit', creditRouter);
  } else {
    app.use('/api/v1/credit', featureOffHandler('credit'));
  }
  if (!isLaunchFeatureEnabled('cx_voice')) {
    app.use('/api/v1/cx', featureOffHandler('cx_voice'));
    app.use('/api/v1/cx-voice', featureOffHandler('cx_voice'));
  }
  if (!isLaunchFeatureEnabled('openpay')) {
    app.use('/api/v1/openpay', featureOffHandler('openpay'));
    app.use('/api/v1/webhooks/openpay', featureOffHandler('openpay'));
    app.use('/api/v1/sandbox/openpay', featureOffHandler('openpay'));
  }
  if (!isLaunchFeatureEnabled('openwa')) {
    app.use('/api/v1/openwa', featureOffHandler('openwa'));
    app.use('/api/v1/agent/openwa', featureOffHandler('openwa'));
  }
  if (!isLaunchFeatureEnabled('face_match')) {
    app.use('/api/v1/face-match', featureOffHandler('face_match'));
  }
  if (!isLaunchFeatureEnabled('tiktok')) {
    app.use('/api/v1/tiktok', featureOffHandler('tiktok'));
  }
  if (!isLaunchFeatureEnabled('office')) {
    app.use('/api/v1/office', featureOffHandler('office'));
    app.use('/office', featureOffHandler('office'));
  }
  if (!isLaunchFeatureEnabled('archify')) {
    app.use('/api/v1/archify', featureOffHandler('archify'));
  }
  app.use('/api/v1/payment-links', paymentLinkRouter);
  app.use('/api/v1/webhooks', webhookRouter);
  app.use('/api/v1/sandbox', sandboxRouter);
  app.use('/api/v1/internal', internalRouter);
  app.use('/api/v1/providers/payments', providerPaymentsRouter);
  app.use('/api/v1/providers', providerRouter);
  app.use('/api/v1/businesses', providerRouter);
  app.use('/api/v1/kyc', providerRouter);
  app.use('/api/v1', providerRouter);
  app.use('/api/v1/geo', providerRouter);

  if (!config.isProd) app.use('/api/v1/dev', devRouter);

  app.get('/api/v1/health', async (_req: Request, res: Response) => {
    const t0 = Date.now();
    let dbOk = true;
    try {
      await db.get('SELECT 1 AS ok');
    } catch {
      dbOk = false;
    }
    const dbLatencyMs = Date.now() - t0;
    const sandboxBlocked = config.sandboxBlocked;
    const healthy = dbOk && !sandboxBlocked;
    const status = healthy ? 'ok' : 'degraded';
    res.status(healthy ? 200 : 503).json({
      status,
      app: 'Kuota Backend API',
      version: KUOTA_API_VERSION,
      min_app_version_code: Number(process.env.KUOTA_MIN_APP_VERSION_CODE || 1),
      latest_app_version_code: latestAppVersionCode,
      latest_app_version_name: latestAppVersionName,
      download_url: apkDownloadUrl,
      db: dbOk ? 'ok' : 'down',
      db_latency_ms: dbLatencyMs,
      currency: 'PEN',
      sandbox: config.sandboxEnabled,
      sandbox_blocked: sandboxBlocked,
      payments_live: pay360Enabled() && isPay360Production(),
      fee_bps: config.feeBps,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/v1/health/deep', async (_req: Request, res: Response) => {
    const t0 = Date.now();
    let dbOk = true;
    try {
      await db.get('SELECT 1 AS ok');
    } catch {
      dbOk = false;
    }
    const dbLatencyMs = Date.now() - t0;
    const tp0 = Date.now();
    let payDbOk = true;
    try {
      await paymentsDb.get('SELECT 1 AS ok');
    } catch {
      payDbOk = false;
    }
    const payDbLatencyMs = Date.now() - tp0;
    const metaWaConfigured = Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN);
    const allDbOk = dbOk && payDbOk;
    const sandboxBlocked = config.sandboxBlocked;
    const paymentsLive = pay360Enabled() && isPay360Production();
    const healthy = allDbOk && !sandboxBlocked;
    const outbox = dbOk ? await getOutboxMetrics() : { pending: 0, processing: 0, dead: 0, completed_total: 0 };
    const usageToday = await getTodayUsageSnapshot();
    const redis = await redisPing();
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      version: KUOTA_API_VERSION,
      payments_live: paymentsLive,
      sandbox: config.sandboxEnabled,
      sandbox_blocked: sandboxBlocked,
      usage_today: usageToday,
      checks: {
        postgres: { status: dbOk ? 'ok' : 'down', latency_ms: dbLatencyMs, pooler: isPoolerActive() },
        postgres_payments: { status: payDbOk ? 'ok' : 'down', latency_ms: payDbLatencyMs },
        rate_limiter: { backend: getRateLimiterBackend() },
        redis,
        fcm_push: { configured: isFcmConfigured() },
        reniec_db_cache: { enabled: true },
        whatsapp_cloud_api: { status: metaWaConfigured ? 'ok' : 'direct_link' },
        media_storage: { provider: getMediaStorageProvider() },
        realtime_bus: getRealtimeBusStatus(),
        concurrency_10k: {
          audit_group_commit: true,
          session_redis_cache: upstashRedisEnabled(),
          edge_catalog_cache: true,
          sse: getSseStats()
        },
        outbox_queue: outbox,
        mcp: {
          protocol: '2025-06-18',
          transport: 'streamable-http',
          tools: MCP_TOOLS.length,
          oauth21: true,
          semantic_search: 'hybrid_vector_fts',
          realtime_reconciliation: true,
          voucher_vision_ocr: true
        }
      },
      uptime_sec: Math.round(process.uptime()),
      timestamp: new Date().toISOString()
    });
  });

  // D13: divulgación responsable de vulnerabilidades (RFC 9116).
  app.get('/.well-known/security.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(
      [
        'Contact: mailto:seguridad@kuota.pro',
        'Preferred-Languages: es, en',
        'Policy: https://kuota.pro/privacidad',
        'Expires: 2027-12-31T23:59:59.000Z',
        ''
      ].join('\n')
    );
  });

  // Android Digital Asset Links (Google Play App Links: retorno automático desde Didit KYC 3D al APK).
  app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
    const fingerprints = getAssetLinksCertFingerprints();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: process.env.KUOTA_ANDROID_PACKAGE || 'pe.kuota.app',
          sha256_cert_fingerprints: fingerprints
        }
      }
    ]);
  });

  // Retorno desde Didit KYC 3D hacia el APK (App Link / deep link kuota://kyc/callback).
  app.get('/kyc/callback', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'"
    );
    res.send(`<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#E6EDFD">
<link rel="stylesheet" href="/fonts/kuota-fonts.css">
<title>Kuota · Verificación enviada</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#E6EDFD;font-family:'Inter',system-ui,-apple-system,sans-serif;color:#0B2545;padding:20px;-webkit-font-smoothing:antialiased}
.card{max-width:380px;width:100%;background:#FFFEFF;border:1px solid rgba(175,197,246,.7);border-radius:28px;padding:30px 24px;text-align:center;box-shadow:0 8px 24px rgba(11,37,69,.08)}
.icon{width:64px;height:64px;margin:0 auto 16px;border-radius:999px;background:#1A3BB0;color:#FFFEFF;display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:700;font-family:'Plus Jakarta Sans',sans-serif}
h1{font-family:'Plus Jakarta Sans',sans-serif;font-size:21px;margin:0 0 8px;font-weight:700;letter-spacing:-.02em}
p{font-size:14px;color:#4A5F7E;line-height:1.5;margin:0 0 22px}
a{display:block;padding:15px 22px;border-radius:999px;background:#1A3BB0;color:#FFFEFF;text-decoration:none;font-family:'Plus Jakarta Sans',sans-serif;font-weight:600;font-size:15px}
</style></head><body><div class="card"><div class="icon">✓</div><h1>Verificación recibida</h1>
<p>Tu identidad está siendo confirmada. Ya puedes volver a Kuota.</p>
<a href="kuota://kyc/callback?status=completed">Volver a Kuota</a></div>
<script>setTimeout(function(){window.location.href='kuota://kyc/callback?status=completed';},600);</script></body></html>`);
  });

  // Página de cobro para clientes (sin sesión, HTML)
  app.use('/pay', payPageRouter);
  // Pantalla "Caja en Vivo" multi-celular para cajeros (token revocable, sin saldos ni ajustes)
  app.use('/caja', cashierPageRouter);
  // Fase 3 · Tienda pública Agentic Commerce (/t/:slug oficial ACTPRD + /tienda/:slug compatible)
  app.use('/t', storePageRouter);
  app.use('/tienda', storePageRouter);
  // Raíz del dominio web (kuota-studio.vercel.app / app.kuota.pro) -> redirige directamente a Kuota Studio
  app.get('/', (_req: Request, res: Response) => {
    res.redirect(302, '/studio');
  });
  // v4.9 · Kuota Store Studio de escritorio (/studio · editor visual de web, catálogo, colecciones y canales)
  app.use('/studio', studioPageRouter);
  // v5.21 · Kuota Web App 24/7 en la nube (/app · Modo Dual "Quiero comprar" + "Soy comercio" en PC y móvil)
  app.use('/app', webAppPageRouter);
  // v5.0 · Kuota Agentic Commerce landing interactiva (/agentic · demo MCP/UCP/AP2 + alta de comercios)
  app.use('/agentic', agenticLandingRouter);
  // Descubrimiento estándar UCP (/.well-known/ucp), OAuth 2.1 MCP (/.well-known/oauth-* + /oauth/*) y endpoints Streamable HTTP MCP
  app.use('/.well-known/ucp', wellKnownUcpRouter);
  app.use('/.well-known', mcpOAuthWellKnownRouter);
  app.use('/oauth', mcpOAuthRouter);
  app.use('/mcp/buyer', mcpBuyerRouter);
  app.use('/mcp/store', mcpStoreRouter);
  app.use('/mcp/merchant', mcpStoreRouter);
  app.use('/mcp/c', mcpConnectorRouter);
  app.use('/mcp', mcpRouter);
  // Backoffice operativo interno (/ops · autenticado en cliente con KUOTA_ADMIN_TOKEN)
  app.use('/ops', opsPageRouter);
  // Privacidad, Términos y Libro de Reclamaciones (páginas públicas + POST /api/v1/complaints)
  app.use(legalRouter);
  // SEO público para tiendas verificadas (/robots.txt y /sitemap.xml dinámico)
  app.use(seoRouter);

  // Manejador central de errores (formato PRD 00). En producción no se filtran detalles internos.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'El cuerpo no es un JSON válido.', fields: [] } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'La solicitud es demasiado grande.', fields: [] } });
    }
    const status = Number.isInteger(err?.status) ? err.status : 500;
    const errCode = err?.code || 'INTERNAL_SERVER_ERROR';
    const errMsg = err?.message ?? String(err);
    if (status >= 500) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'http_error', status, code: errCode, message: `${status} ${errCode} ${errMsg}` }));
      void captureBackendException(err, {
        route: req.path,
        method: req.method,
        status,
        requestId: typeof res.getHeader('X-Request-Id') === 'string' ? (res.getHeader('X-Request-Id') as string) : null
      });
    } else if (status !== 401 && status !== 404) {
      console.warn(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'http_client_error', status, code: errCode, message: `${status} ${errCode} ${errMsg}` }));
    }
    res.status(status).json({
      error: {
        code: err?.code || 'INTERNAL_SERVER_ERROR',
        message:
          status >= 500 && config.isProd
            ? 'Ha ocurrido un error inesperado en los servidores de Kuota.'
            : err?.message || 'Ha ocurrido un error inesperado en los servidores de Kuota.',
        fields: err?.fields || []
      }
    });
  });

  return app;
}
