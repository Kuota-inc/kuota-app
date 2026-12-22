//! Superficie 1 del Ecosistema Rust: Kuota Landing (`kuota.pro`) en SSR puro Axum
//! + Páginas legales Ley 29733 (`privacidad`, `terminos`) y Libro de Reclamaciones Virtual INDECOPI.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::State,
    http::StatusCode,
    response::{Html, IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::{
    domain::ComplaintRecord,
    format_soles,
    pricing::{compute_fees, DEFAULT_FEE_BPS, PLANS},
    KUOTA_API_VERSION, KUOTA_LEGAL_VERSION,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn page_shell(title: &str, body_html: &str) -> Html<String> {
    Html(format!(
        r#"<!doctype html>
<html lang="es-PE">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>{t}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <a href="/landing" class="brand-row" style="text-decoration:none;color:inherit;">
        <div class="brand-dot">K</div>
        <div>
          <div class="brand-name">kuota.pro</div>
          <div class="muted" style="font-size:11.5px;">Motor Full-Stack Rust v{v} · Perú</div>
        </div>
      </a>
      <nav class="row" style="flex-wrap:wrap;">
        <a class="btn btn-secondary btn-sm" href="/">App Comercio & Comprador</a>
        <a class="btn btn-secondary btn-sm" href="/#office">Office</a>
        <a class="btn btn-secondary btn-sm" href="/#contenido">Contenido</a>
        <a class="btn btn-secondary btn-sm" href="/#cx">CX Voice</a>
        <a class="btn btn-secondary btn-sm" href="/#archify">Archify</a>
        <a class="btn btn-primary btn-sm" href="/">Entrar →</a>
      </nav>
    </header>
    {body_html}
    <footer class="card-soft row-between" style="margin-top:24px;flex-wrap:wrap;gap:12px;font-size:12.5px;">
      <span class="muted">© 2026 Kuota Perú · Infraestructura financiera & Agentic Commerce en Rust</span>
      <div class="row">
        <a href="/landing/privacidad" style="color:#1A3BB0;font-weight:600;">Privacidad</a>
        <a href="/landing/terminos" style="color:#1A3BB0;font-weight:600;">Términos</a>
        <a href="/landing/libro-de-reclamaciones" style="color:#1A3BB0;font-weight:600;">Libro de Reclamaciones</a>
        <a href="/.well-known/ucp" style="color:#1A3BB0;font-weight:600;">UCP / MCP</a>
      </div>
    </footer>
  </div>
</body>
</html>"#,
        t = esc(title),
        v = KUOTA_API_VERSION
    ))
}

pub async fn ssr_landing_home(State(state): State<Arc<AppState>>) -> Html<String> {
    let (merchants, products) = {
        let st = state.store.read().await;
        (st.merchants.len(), st.products.values().filter(|p| p.active).count())
    };
    let sample_1000 = compute_fees(100_000, DEFAULT_FEE_BPS);
    let plans_html: String = PLANS
        .iter()
        .map(|p| {
            format!(
                r#"<div class="card stack" style="gap:8px;">
                    <div class="row-between">
                      <strong>{}</strong>
                      <span class="badge b-brand">{} / mes</span>
                    </div>
                    <div class="muted" style="font-size:13px;">{}</div>
                    <div style="font-size:12.5px;color:#0B2545;">Comisión KuotaPay: <strong>1% + IGV</strong> (mín. S/ 4.50 + IGV)</div>
                </div>"#,
                esc(p.name),
                if p.monthly_price_cents == 0 {
                    "S/ 0".to_string()
                } else {
                    format_soles(p.monthly_price_cents)
                },
                esc(p.tagline)
            )
        })
        .collect();

    let body = format!(
        r#"<div class="stack" style="gap:20px;">
        <section class="card-hero stack" style="gap:14px;">
          <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;align-self:flex-start;">2do Puesto Científica Founders 1G · 100% Rust</span>
          <h1 style="margin:0;font-size:34px;line-height:1.15;">Cobra sin regalar el 3.45% de tu venta. Convierte tus Yape y Plin en historial y ventas con IA.</h1>
          <p style="margin:0;max-width:700px;opacity:0.92;font-size:15.5px;">
            Validador antifraude en tiempo real para Yape/Plin, cobros KuotaPay (360 Pay) al 1% + IGV directo a tu CCI, boleta electrónica SUNAT automática y tienda conectada a WhatsApp y agentes de IA (MCP/UCP).
          </p>
          <div class="row" style="flex-wrap:wrap;">
            <a class="btn" style="background:#FFFEFF;color:#1A3BB0;font-weight:700;" href="/">Abrir Kuota App (WASM) →</a>
            <a class="btn" style="background:rgba(255,254,255,0.16);color:#FFFEFF;" href="/t/moda-gamarra">Ver Tienda Demo Gamarra ↗</a>
          </div>
          <div class="grid-3" style="margin-top:8px;">
            <div class="kpi-sub"><small>Ahorro por cada S/ 1,000 cobrados</small><strong class="tnum">{}</strong></div>
            <div class="kpi-sub"><small>Comercios & Catálogo activo</small><strong class="tnum">{} comercios · {} SKUs</strong></div>
            <div class="kpi-sub"><small>Capacidad en tiempo real</small><strong class="tnum">10,000+ SSE · 0% unsafe</strong></div>
          </div>
        </section>

        <section class="grid-3">
          <article class="card stack" style="gap:8px;">
            <span class="badge b-ok" style="align-self:flex-start;">0% comisión</span>
            <h3 style="margin:0;">Validador Yape & Plin</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Clasifica notificaciones reales de Yape, Plin, BCP, Interbank, BBVA y Scotiabank en tu celular (motor nativo Rust JNI), anuncia el monto por voz y bloquea capturas falsas.</p>
          </article>
          <article class="card stack" style="gap:8px;">
            <span class="badge b-brand" style="align-self:flex-start;">1% + IGV · Sin custodia</span>
            <h3 style="margin:0;">KuotaPay (360 Pay)</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Genera códigos y links de cobro con liquidación directa a tu CCI en 48 h hábiles y boleta electrónica SUNAT automática vía OSE.</p>
          </article>
          <article class="card stack" style="gap:8px;">
            <span class="badge b-brand" style="align-self:flex-start;">MCP + Rocki IA</span>
            <h3 style="margin:0;">Agentic Commerce Perú</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Tu catálogo disponible en WhatsApp Cloud API y asistentes de IA con límites duros de gasto, idempotencia de 5 min y cero recargas previas.</p>
          </article>
        </section>

        <section class="stack" style="gap:12px;">
          <h2 style="margin:0;font-size:22px;">Planes transparentes para MYPES</h2>
          <div class="grid-3">{plans_html}</div>
        </section>

        <section class="card stack" style="gap:10px;">
          <h2 style="margin:0;font-size:20px;">Equipo Fundador · Lima, Perú</h2>
          <div class="grid-3">
            <div class="card-soft"><strong>José Gonzales</strong><div class="muted" style="font-size:12.5px;">Co-founder & CTO · Arquitectura Rust, Android & IA</div></div>
            <div class="card-soft"><strong>Josué Lovatón</strong><div class="muted" style="font-size:12.5px;">Co-founder & CEO · Producto, Gamarra & Agentic Commerce</div></div>
            <div class="card-soft"><strong>Rolando Quiroz</strong><div class="muted" style="font-size:12.5px;">Co-founder · Crecimiento, Finanzas & Operaciones MYPE</div></div>
          </div>
        </section>
        </div>"#,
        format_soles(sample_1000.savings_vs_pos_cents),
        merchants,
        products
    );

    page_shell("Kuota Perú · Cobra con 1% + IGV, Validador Yape/Plin y Agentic Commerce", &body)
}

pub async fn ssr_libro_reclamaciones() -> Html<String> {
    let body = r#"<section class="card stack" style="max-width:720px;margin:0 auto;">
      <span class="badge b-brand" style="align-self:flex-start;">INDECOPI · D.S. N° 011-2011-PCM</span>
      <h1 style="margin:0;font-size:24px;">Libro de Reclamaciones Virtual — Kuota Perú</h1>
      <p class="muted" style="margin:0;font-size:13.5px;">Tu hoja de reclamación recibe un código correlativo verificable con sello HMAC-SHA256 y respuesta máxima en 15 días hábiles.</p>
      <form id="lr-form" class="stack">
        <div class="grid-2">
          <div class="field"><label>Nombre completo</label><input class="input" name="full_name" required /></div>
          <div class="field"><label>DNI / RUC / CE</label><input class="input" name="doc_number" required /></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>Correo electrónico</label><input class="input" type="email" name="email" required /></div>
          <div class="field"><label>Celular Perú</label><input class="input" name="phone" required /></div>
        </div>
        <div class="field">
          <label>Tipo</label>
          <select class="input" name="complaint_type">
            <option value="RECLAMO">Reclamo (disconformidad con el servicio)</option>
            <option value="QUEJA">Queja (malestar respecto a la atención)</option>
          </select>
        </div>
        <div class="field"><label>Detalle del reclamo o queja</label><textarea class="textarea" name="detail" required></textarea></div>
        <div class="field"><label>Pedido concreto</label><textarea class="textarea" name="request" required></textarea></div>
        <button class="btn btn-primary btn-lg" type="submit">Registrar hoja de reclamación →</button>
        <div id="lr-msg" class="card-soft" style="display:none;"></div>
      </form>
      <script>
        document.getElementById('lr-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = Object.fromEntries(new FormData(e.target).entries());
          const r = await fetch('/api/v1/public/complaints', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...fd, doc_type: 'DNI' })
          });
          const data = await r.json();
          const box = document.getElementById('lr-msg');
          box.style.display = 'block';
          if (r.ok) {
            box.innerHTML = '<strong>Hoja registrada: ' + data.sheet_number + '</strong><br/>Guarda este número como constancia oficial.';
            e.target.reset();
          } else {
            box.textContent = data?.error?.message || 'Error registrando reclamo.';
          }
        });
      </script>
    </section>"#;
    page_shell("Libro de Reclamaciones Virtual · Kuota Perú", body)
}

pub async fn ssr_privacidad() -> Html<String> {
    let body = format!(
        r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-ok" style="align-self:flex-start;">Ley N° 29733 · Versión {KUOTA_LEGAL_VERSION}</span>
      <h1 style="margin:0;font-size:24px;">Política de Privacidad y Protección de Datos Personales</h1>
      <p>Kuota trata los datos personales conforme a la Ley N° 29733 (LPDP Perú) y su Reglamento:</p>
      <ul>
        <li><strong>Minimización KYC:</strong> las imágenes de DNI y prueba de vida se procesan mediante Didit; Kuota no almacena selfies ni fotos de documentos de identidad.</li>
        <li><strong>Validador Yape/Plin:</strong> solo clasifica notificaciones de billeteras y bancos peruanos autorizados; nunca lee chats personales ni correos.</li>
        <li><strong>Transparencia IA:</strong> Rocki IA informa explícitamente en su primer mensaje que el usuario interactúa con un asistente automatizado.</li>
        <li><strong>Derechos ARCO:</strong> escribe a <code>privacidad@kuota.pro</code> para acceso, rectificación, cancelación u oposición.</li>
      </ul>
    </section>"#
    );
    page_shell("Política de Privacidad · Kuota Perú", &body)
}

pub async fn ssr_terminos() -> Html<String> {
    let body = format!(
        r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-brand" style="align-self:flex-start;">Versión {KUOTA_LEGAL_VERSION}</span>
      <h1 style="margin:0;font-size:24px;">Términos y Condiciones de Uso — Kuota Perú</h1>
      <ul>
        <li><strong>Cero custodia de fondos:</strong> Kuota es una plataforma tecnológica. Los pagos con KuotaPay se procesan vía 360 Pay con liquidación directa a la cuenta CCI del comercio en 48 horas hábiles.</li>
        <li><strong>Comisiones claras:</strong> Validador Yape/Plin al 0%. KuotaPay al 1% + IGV (mínimo S/ 4.50 + IGV por cobro).</li>
        <li><strong>Agentic Commerce Fase 1:</strong> toda compra iniciada por un comprador o agente MCP exige límites de gasto explícitos previos e idempotencia automática de 5 minutos.</li>
      </ul>
    </section>"#
    );
    page_shell("Términos y Condiciones · Kuota Perú", &body)
}

#[derive(Debug, Deserialize)]
pub struct CreateComplaintPayload {
    pub full_name: String,
    pub doc_type: Option<String>,
    pub doc_number: String,
    pub email: String,
    pub phone: String,
    pub complaint_type: Option<String>,
    pub detail: String,
    pub request: String,
}

pub async fn create_complaint(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateComplaintPayload>,
) -> Response {
    if payload.full_name.trim().len() < 3 || payload.detail.trim().len() < 8 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "COMPLAINT_INVALID",
            "Ingresa tu nombre completo y un detalle de al menos 8 caracteres.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    let rec = {
        let mut st = state.store.write().await;
        let seq = st.complaints.len() + 1;
        let sheet = format!("LR-2026-{seq:05}");
        let r = ComplaintRecord {
            sheet_number: sheet.clone(),
            full_name: payload.full_name.trim().to_string(),
            doc_type: payload.doc_type.unwrap_or_else(|| "DNI".into()),
            doc_number: payload.doc_number.trim().to_string(),
            email: payload.email.trim().to_string(),
            phone: payload.phone.trim().to_string(),
            complaint_type: payload
                .complaint_type
                .unwrap_or_else(|| "RECLAMO".into())
                .to_uppercase(),
            detail: payload.detail.trim().to_string(),
            request: payload.request.trim().to_string(),
            created_at: now_iso.clone(),
        };
        st.complaints.insert(0, r.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "PUBLIC",
            &r.doc_number,
            "COMPLAINT_REGISTERED",
            &sheet,
            now_iso,
        );
        r
    };

    (StatusCode::CREATED, Json(rec)).into_response()
}

pub async fn list_complaints(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let st = state.store.read().await;
    Json(json!({ "items": st.complaints }))
}
