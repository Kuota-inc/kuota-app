import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { db, initDatabase, paymentsDb } from './db/database.js';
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
import { agenticLandingRouter, agenticLeadsPublicRouter } from './routes/agenticLandingPage.routes.js';
import { mcpRouter, mcpStoreRouter, ucpRouter, wellKnownUcpRouter } from './routes/agentProtocol.routes.js';
import { mcpOAuthRouter, mcpOAuthWellKnownRouter } from './routes/mcpOAuth.routes.js';
import { phase4Router } from './routes/phase4.routes.js';
import { assertProductionEnv, config, isAllowedOrigin } from './security/config.js';
import { rateLimit } from './security/guards.js';
import { httpCompression } from './security/compression.js';
import { requestTracing } from './security/observability.js';
import { serverErrorTracker } from './services/errorMonitor.service.js';
import { getRealtimeBusStatus } from './services/paymentEventsBus.js';
import { getOutboxMetrics } from './services/resilience.service.js';

export async function createApp() {
  assertProductionEnv(); // P0-9: falla antes de aceptar tráfico si faltan vars críticas
  await initDatabase();
  const app = express();
  app.disable('x-powered-by');
  // Detrás de un proxy/API Gateway, confiar solo en el primer salto para req.ip.
  // En Railway siempre hay un proxy delante: sin esto todas las peticiones comparten la IP del proxy
  // (los límites por IP se agotan para todos los usuarios a la vez y la bitácora registra IPs falsas).
  if (process.env.KUOTA_TRUST_PROXY === '1' || (process.env.RAILWAY_ENVIRONMENT && process.env.KUOTA_TRUST_PROXY !== '0')) app.set('trust proxy', 1);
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

  // Cuerpo crudo para verificar la firma de los webhooks; límite estricto 128kb global (HDR-05)
  // y 1500kb únicamente en rutas de subida de foto/avatar.
  const verifyRawBody = (req: Request, _res: Response, buf: Buffer) => {
    req.rawBody = Buffer.from(buf);
  };
  const strictJson = express.json({ limit: '128kb', verify: verifyRawBody });
  const mediaJson = express.json({ limit: '1500kb', verify: verifyRawBody });
  app.use((req, res, next) => {
    if (
      req.path.endsWith('/avatar') ||
      req.path.startsWith('/api/v1/store/me') ||
      req.path.startsWith('/api/v1/merchants/me/reconciliation') ||
      req.path.startsWith('/api/v1/agent/webhook') ||
      req.path === '/mcp/store' ||
      req.path === '/mcp/merchant' ||
      req.path === '/mcp' ||
      req.path === '/api/v1/mcp'
    ) {
      return mediaJson(req, res, next);
    }
    return strictJson(req, res, next);
  });

  app.use('/api/v1', rateLimit({ name: 'api', windowMs: 60_000, max: 600 }));

  // D6 / P0: versión mínima del APK forzada cuando se configura KUOTA_MIN_APP_VERSION_CODE (ej. rotación de pins TLS).
  const latestAppVersionCode = Number(process.env.KUOTA_LATEST_APP_VERSION_CODE || 31);
  const apkDownloadUrl =
    (process.env.KUOTA_APK_DOWNLOAD_URL || '').trim() || 'https://github.com/Kuota-inc/kuota-app/releases/latest';

  app.use('/api/v1', (req: Request, res: Response, next: NextFunction) => {
    const minCode = Number(process.env.KUOTA_MIN_APP_VERSION_CODE || 0);
    const clientKind = String(req.headers['x-kuota-client'] || '').toLowerCase();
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
  app.use('/api/v1/merchants/me', phase4Router);
  app.use('/api/v1/store', storeRouter);
  app.use('/api/v1/ucp', ucpRouter);
  app.use('/api/v1/mcp', mcpRouter);
  app.use('/api/v1/agent', agentRouter);
  app.use('/api/v1/buyer', buyerRouter);
  app.use('/api/v1/credit', creditRouter);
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
    const status = dbOk ? 'ok' : 'degraded';
    res.status(dbOk ? 200 : 503).json({
      status,
      app: 'Kuota Backend API',
      version: '5.5.0',
      min_app_version_code: Number(process.env.KUOTA_MIN_APP_VERSION_CODE || 1),
      latest_app_version_code: latestAppVersionCode,
      download_url: apkDownloadUrl,
      db: dbOk ? 'ok' : 'down',
      db_latency_ms: dbLatencyMs,
      currency: 'PEN',
      sandbox: config.sandboxEnabled,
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
    const openwaBase = String(process.env.OPENWA_BASE_URL || process.env.OPENWA_GATEWAY_URL || '').trim().replace(/\/+$/, '');
    let openwa: 'ok' | 'degraded' | 'not_configured' = 'not_configured';
    if (openwaBase) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2000);
        const r = await fetch(`${openwaBase}/health`, { signal: ctrl.signal }).catch(() => fetch(openwaBase, { signal: ctrl.signal }));
        clearTimeout(timer);
        openwa = r.status < 500 ? 'ok' : 'degraded';
      } catch {
        openwa = 'degraded';
      }
    }
    const allDbOk = dbOk && payDbOk;
    const outbox = dbOk ? await getOutboxMetrics() : { pending: 0, processing: 0, dead: 0, completed_total: 0 };
    res.status(allDbOk ? 200 : 503).json({
      status: allDbOk ? 'ok' : 'degraded',
      version: '5.5.0',
      checks: {
        postgres: { status: dbOk ? 'ok' : 'down', latency_ms: dbLatencyMs },
        postgres_payments: { status: payDbOk ? 'ok' : 'down', latency_ms: payDbLatencyMs },
        openwa_gateway: { status: openwa },
        realtime_bus: getRealtimeBusStatus(),
        outbox_queue: outbox,
        mcp: {
          protocol: '2025-06-18',
          transport: 'streamable-http',
          tools: 25,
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

  // Página de cobro para clientes (sin sesión, HTML)
  app.use('/pay', payPageRouter);
  // Pantalla "Caja en Vivo" multi-celular para cajeros (token revocable, sin saldos ni ajustes)
  app.use('/caja', cashierPageRouter);
  // Fase 3 · Tienda pública Agentic Commerce (/t/:slug oficial ACTPRD + /tienda/:slug compatible)
  app.use('/t', storePageRouter);
  app.use('/tienda', storePageRouter);
  // v4.9 · Kuota Store Studio de escritorio (/studio · editor visual de web, catálogo, colecciones y canales)
  app.use('/studio', studioPageRouter);
  // v5.0 · Kuota Agentic Commerce landing interactiva (/agentic · demo MCP/UCP/AP2 + alta de comercios)
  app.use('/agentic', agenticLandingRouter);
  // Descubrimiento estándar UCP (/.well-known/ucp), OAuth 2.1 MCP (/.well-known/oauth-* + /oauth/*) y endpoints Streamable HTTP MCP (/mcp/store con login + /mcp público)
  app.use('/.well-known/ucp', wellKnownUcpRouter);
  app.use('/.well-known', mcpOAuthWellKnownRouter);
  app.use('/oauth', mcpOAuthRouter);
  app.use('/mcp/store', mcpStoreRouter);
  app.use('/mcp/merchant', mcpStoreRouter);
  app.use('/mcp', mcpRouter);
  // Backoffice operativo interno (/ops · autenticado en cliente con KUOTA_ADMIN_TOKEN)
  app.use('/ops', opsPageRouter);
  // Privacidad, Términos y Libro de Reclamaciones (páginas públicas + POST /api/v1/complaints)
  app.use(legalRouter);
  // SEO público para tiendas verificadas (/robots.txt y /sitemap.xml dinámico)
  app.use(seoRouter);

  // Manejador central de errores (formato PRD 00). En producción no se filtran detalles internos.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'El cuerpo no es un JSON válido.', fields: [] } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'La solicitud es demasiado grande.', fields: [] } });
    }
    const status = Number.isInteger(err?.status) ? err.status : 500;
    console.error('[Error]', status, err?.code ?? '', err?.message ?? err);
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
