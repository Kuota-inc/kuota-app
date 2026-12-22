/**
 * Kuota v5.23 · Prueba de carga k6 para 10,000 usuarios simultáneos (staging / pre-producción).
 *
 * Requisitos:
 *   - Instalar k6: https://grafana.com/docs/k6/latest/set-up/install-k6/
 *   - Ejecutar contra un entorno con Vercel Pro + Neon Scale + Upstash Pay-as-you-go:
 *       k6 run -e BASE_URL=https://kuota-studio.vercel.app -e TARGET_VUS=10000 backend/scripts/k6-10k-concurrent.js
 *   - Prueba rápida local / humo (200 VUs):
 *       k6 run -e BASE_URL=https://kuota-studio.vercel.app -e TARGET_VUS=200 backend/scripts/k6-10k-concurrent.js
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'https://kuota-studio.vercel.app').replace(/\/+$/, '');
const TARGET_VUS = Number(__ENV.TARGET_VUS || 1000); // Subir gradualmente: 200 -> 1000 -> 5000 -> 10000

const cacheHitRate = new Rate('edge_or_304_hits');
const catalogLatency = new Trend('catalog_latency_ms', true);

export const options = {
  scenarios: {
    buyers_browsing: {
      executor: 'ramping-vus',
      startVUs: Math.max(10, Math.floor(TARGET_VUS * 0.05)),
      stages: [
        { duration: '1m', target: Math.floor(TARGET_VUS * 0.25) },
        { duration: '2m', target: Math.floor(TARGET_VUS * 0.65) },
        { duration: '3m', target: Math.floor(TARGET_VUS * 0.65) },
        { duration: '1m', target: 0 }
      ],
      exec: 'buyerNetworkFlow'
    },
    merchants_health_and_capabilities: {
      executor: 'ramping-vus',
      startVUs: Math.max(5, Math.floor(TARGET_VUS * 0.03)),
      stages: [
        { duration: '1m', target: Math.floor(TARGET_VUS * 0.15) },
        { duration: '2m', target: Math.floor(TARGET_VUS * 0.35) },
        { duration: '3m', target: Math.floor(TARGET_VUS * 0.35) },
        { duration: '1m', target: 0 }
      ],
      exec: 'merchantPollingFlow'
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500', 'p(99)<1200'],
    catalog_latency_ms: ['p(95)<350']
  }
};

export function buyerNetworkFlow() {
  const res1 = http.get(`${BASE_URL}/api/v1/buyer/network/stores`);
  catalogLatency.add(res1.timings.duration);
  check(res1, {
    'network/stores 200': (r) => r.status === 200,
    'has Cache-Control s-maxage': (r) => String(r.headers['Cache-Control'] || '').includes('s-maxage')
  });

  const etag = res1.headers['Etag'] || res1.headers['ETag'];
  if (etag) {
    const res304 = http.get(`${BASE_URL}/api/v1/buyer/network/stores`, {
      headers: { 'If-None-Match': etag }
    });
    cacheHitRate.add(res304.status === 304 || res304.headers['X-Vercel-Cache'] === 'HIT');
    check(res304, { 'network/stores ETag 304 or 200': (r) => r.status === 304 || r.status === 200 });
  }

  const dir = http.get(`${BASE_URL}/api/v1/store/public/directory`);
  check(dir, { 'public/directory 200': (r) => r.status === 200 });
  sleep(1 + Math.random() * 2);
}

export function merchantPollingFlow() {
  const cap = http.get(`${BASE_URL}/api/v1/onboarding/kyc-capabilities`);
  check(cap, { 'kyc-capabilities 200': (r) => r.status === 200 });

  const h = http.get(`${BASE_URL}/api/v1/health`);
  check(h, { 'health 200': (r) => r.status === 200 });
  sleep(2 + Math.random() * 3);
}
