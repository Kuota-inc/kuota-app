// prepare_office_vercel.mjs — Empaqueta la Oficina Pokémon GBA completa en office-vercel/ lista para `vercel --prod`
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildCrmState } from './sync_crm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'office-vercel');
const PUB = path.join(OUT, 'public');

fs.mkdirSync(path.join(PUB, 'fonts'), { recursive: true });
fs.mkdirSync(path.join(PUB, 'renders'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'api'), { recursive: true });

for (const f of ['index.html', 'engine.js', 'sprites.js']) {
  fs.copyFileSync(path.join(ROOT, 'office', f), path.join(PUB, f));
}

const fontSrc = path.join(ROOT, 'engine/kuota-toon/fonts/vt323-latin-1.woff2');
if (fs.existsSync(fontSrc)) fs.copyFileSync(fontSrc, path.join(PUB, 'fonts/vt323-latin-1.woff2'));

const rendersRoot = path.join(ROOT, 'Videos_redes/Renders');
let coversCopied = 0;
const hasLocalRenders = fs.existsSync(rendersRoot);
if (hasLocalRenders) {
  for (const d of fs.readdirSync(rendersRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const cov = path.join(rendersRoot, d.name, 'cover-tiktok.jpg');
    if (fs.existsSync(cov)) {
      const dstDir = path.join(PUB, 'renders', d.name);
      fs.mkdirSync(dstDir, { recursive: true });
      fs.copyFileSync(cov, path.join(dstDir, 'cover-tiktok.jpg'));
      coversCopied++;
    }
  }
}

const snapPath = path.join(OUT, 'api/crm-snapshot.json');
const prevSnap = fs.existsSync(snapPath) ? JSON.parse(fs.readFileSync(snapPath, 'utf8')) : null;
const prevBySlug = new Map((prevSnap?.episodes || []).map((e) => [e.slug, e]));

const { state } = buildCrmState();
const cleanUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u.trim()) ? u.trim() : null);

const mergedEpisodes = (state.episodes || []).map((e) => {
  const prev = prevBySlug.get(e.slug);
  const preserveRender = !hasLocalRenders && prev?.hasRender;
  return {
    ...e,
    url: cleanUrl(e.url) || cleanUrl(prev?.url),
    hasRender: preserveRender ? true : e.hasRender,
    sizeMb: preserveRender ? (prev.sizeMb ?? e.sizeMb) : e.sizeMb,
    durationSec: preserveRender ? (prev.durationSec ?? e.durationSec) : e.durationSec,
    videoUrlLocal: null,
    contactSheetUrlLocal: null,
  };
});

const cleanState = {
  ...state,
  episodes: mergedEpisodes,
  summary: {
    ...(state.summary || {}),
    total: mergedEpisodes.length,
    rendered: mergedEpisodes.filter((e) => e.hasRender).length,
    covers: mergedEpisodes.filter((e) => e.hasCover).length,
    published: mergedEpisodes.filter((e) => e.status === 'Publicado').length,
    scheduled: mergedEpisodes.filter((e) => e.status !== 'Publicado' && Boolean(e.scheduledAtLima)).length,
  },
};
fs.writeFileSync(snapPath, JSON.stringify(cleanState, null, 2), 'utf8');
console.log(`✅ office-vercel preparado: index/engine/sprites + ${coversCopied} portadas 3:4 + crm-snapshot.json`);
