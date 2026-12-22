// Kuota v4.3 · SEO público para tiendas Agentic Commerce: /robots.txt, /sitemap.xml dinámico y fuentes oficiales Kuota.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { db } from '../db/database.js';
import { requestOrigin } from './store.routes.js';

export const seoRouter = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(__dirname, '../../assets/fonts');
const BRAND_DIR = path.resolve(__dirname, '../../assets/brand');
const ALLOWED_FONTS = new Set([
  'plus-jakarta-sans-latin-500-normal.woff2',
  'plus-jakarta-sans-latin-600-normal.woff2',
  'plus-jakarta-sans-latin-700-normal.woff2',
  'plus-jakarta-sans-latin-800-normal.woff2',
  'inter-latin-400-normal.woff2',
  'inter-latin-500-normal.woff2',
  'inter-latin-600-normal.woff2',
  'inter-latin-700-normal.woff2'
]);
const ALLOWED_BRAND_FILES: Record<string, string> = {
  'favicon.ico': 'image/x-icon',
  'Group Logokuotasvg.svg': 'image/svg+xml; charset=utf-8',
  'isotipo.svg': 'image/svg+xml; charset=utf-8',
  'Kuotalogotiposvg.svg': 'image/svg+xml; charset=utf-8',
  'LogoKuota_.png': 'image/png',
  'KuotaLogotipo.png': 'image/png',
  'Kuotafly1_1.png': 'image/png',
  'KuotaFLy2.png': 'image/png',
  'Kuotafly3.png': 'image/png',
  'Kuotafly4.png': 'image/png',
  'plin-icon.png': 'image/png',
  'plin-qr.png': 'image/png',
  'rocki-agente.png': 'image/png',
  'rocki-celebrate.png': 'image/png',
  'rocki-fly.png': 'image/png',
  'rocki-kuotapay.png': 'image/png',
  'rocki-point.png': 'image/png',
  'rocki-productos.png': 'image/png',
  'rocki-ventas.png': 'image/png',
  'rocki-wave.png': 'image/png',
  'yape-full.png': 'image/png',
  'yape-icon.svg': 'image/svg+xml; charset=utf-8',
  'yape-logo.png': 'image/png',
  'yape-logo.svg': 'image/svg+xml; charset=utf-8',
  'yape-official.png': 'image/png'
};

const KUOTA_FONTS_CSS = [
  "@font-face{font-family:'Plus Jakarta Sans';font-style:normal;font-weight:500;font-display:swap;src:url('/fonts/plus-jakarta-sans-latin-500-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Plus Jakarta Sans';font-style:normal;font-weight:600;font-display:swap;src:url('/fonts/plus-jakarta-sans-latin-600-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Plus Jakarta Sans';font-style:normal;font-weight:700;font-display:swap;src:url('/fonts/plus-jakarta-sans-latin-700-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Plus Jakarta Sans';font-style:normal;font-weight:800;font-display:swap;src:url('/fonts/plus-jakarta-sans-latin-800-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Inter';font-style:normal;font-weight:400;font-display:swap;src:url('/fonts/inter-latin-400-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Inter';font-style:normal;font-weight:500;font-display:swap;src:url('/fonts/inter-latin-500-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Inter';font-style:normal;font-weight:600;font-display:swap;src:url('/fonts/inter-latin-600-normal.woff2') format('woff2');}",
  "@font-face{font-family:'Inter';font-style:normal;font-weight:700;font-display:swap;src:url('/fonts/inter-latin-700-normal.woff2') format('woff2');}"
].join('\n');

seoRouter.get('/fonts/kuota-fonts.css', (_req, res) => {
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(KUOTA_FONTS_CSS);
});

seoRouter.get('/fonts/:file', (req, res) => {
  const file = path.basename(String(req.params.file || ''));
  if (!ALLOWED_FONTS.has(file)) return res.status(404).end();
  const fullPath = path.join(FONTS_DIR, file);
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.setHeader('Content-Type', 'font/woff2');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(fullPath, { dotfiles: 'allow' });
});

seoRouter.get('/brand/:file', (req, res) => {
  const file = path.basename(String(req.params.file || ''));
  const contentType = ALLOWED_BRAND_FILES[file];
  if (!contentType) return res.status(404).end();
  const fullPath = path.join(BRAND_DIR, file);
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(fullPath, { dotfiles: 'allow' });
});

const KUOTA_ICON_FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="kuotaBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0b2545"/>
      <stop offset="100%" stop-color="#1a3bb0"/>
    </linearGradient>
  </defs>
  <rect x="20" y="20" width="472" height="472" rx="100" fill="url(#kuotaBg)"/>
  <path d="M126 232c0-74 58-132 130-132s130 58 130 132h-48c0-46-36-84-82-84s-82 38-82 84h-48zm0 48h48c0 46 36 84 82 84s82-38 82-84h48c0 74-58 132-130 132s-130-58-130-132z" fill="#ffffff"/>
</svg>`;

seoRouter.get('/kuota-icon.svg', (_req, res) => {
  const officialIso = path.join(BRAND_DIR, 'isotipo.svg');
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (fs.existsSync(officialIso)) return res.sendFile(officialIso, { dotfiles: 'allow' });
  res.send(KUOTA_ICON_FALLBACK_SVG);
});

seoRouter.get('/favicon.svg', (_req, res) => {
  const officialIso = path.join(BRAND_DIR, 'isotipo.svg');
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (fs.existsSync(officialIso)) return res.sendFile(officialIso, { dotfiles: 'allow' });
  res.send(KUOTA_ICON_FALLBACK_SVG);
});

seoRouter.get('/apple-touch-icon.png', (_req, res) => {
  const fullPath = path.join(BRAND_DIR, 'LogoKuota_.png');
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(fullPath, { dotfiles: 'allow' });
});

seoRouter.get('/favicon.ico', (_req, res) => {
  const icoPath = path.join(BRAND_DIR, 'favicon.ico');
  if (fs.existsSync(icoPath)) {
    res.setHeader('Content-Type', 'image/x-icon');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(icoPath, { dotfiles: 'allow' });
  }
  const pngPath = path.join(BRAND_DIR, 'LogoKuota_.png');
  if (!fs.existsSync(pngPath)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(pngPath, { dotfiles: 'allow' });
});

function xmlEscape(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

seoRouter.get('/robots.txt', (req, res) => {
  const origin = requestOrigin(req);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(
    [
      'User-agent: *',
      'Allow: /t/',
      'Allow: /tienda/',
      'Allow: /agentic',
      'Allow: /brand/',
      'Allow: /mcp',
      'Allow: /.well-known/ucp',
      'Allow: /.well-known/oauth-protected-resource',
      'Allow: /.well-known/oauth-authorization-server',
      'Disallow: /api/',
      'Disallow: /ops',
      'Disallow: /studio',
      'Disallow: /caja/',
      'Disallow: /pay/',
      `Sitemap: ${origin}/sitemap.xml`,
      ''
    ].join('\n')
  );
});

seoRouter.get('/sitemap.xml', async (req, res) => {
  const origin = requestOrigin(req);
  let rows: Array<{ slug: string; updated_at?: string | null }> = [];
  try {
    rows = (await db
      .prepare(
        `SELECT slug, updated_at
         FROM merchant_stores
         WHERE status = 'LIVE' OR (active = TRUE AND coalesce(status, 'LIVE') <> 'PAUSED')
         ORDER BY updated_at DESC
         LIMIT 500`
      )
      .all()) as Array<{ slug: string; updated_at?: string | null }>;
  } catch {
    rows = [];
  }

  const agenticUrl = `<url><loc>${xmlEscape(`${origin}/agentic`)}</loc><changefreq>weekly</changefreq></url>`;
  const urls =
    agenticUrl +
    rows
      .filter((r) => r.slug)
      .map((r) => {
        const loc = xmlEscape(`${origin}/t/${encodeURIComponent(r.slug)}`);
        const lastmod =
          r.updated_at && !Number.isNaN(Date.parse(String(r.updated_at)))
            ? `<lastmod>${new Date(String(r.updated_at)).toISOString().slice(0, 10)}</lastmod>`
            : '';
        return `<url><loc>${loc}</loc>${lastmod}<changefreq>daily</changefreq></url>`;
      })
      .join('');

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=600');
  res.send(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`
  );
});
