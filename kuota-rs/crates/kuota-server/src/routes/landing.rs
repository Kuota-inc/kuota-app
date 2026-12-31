//! Superficie `kuota-landing` (`kuota.pro`) 100 % Rust SSR — CERO JavaScript personalizado.
//! Incluye Home, Payments (calculadora 1% + IGV en servidor Rust), Rocki IA, Agentic Commerce,
//! Comprar con IA, Libro de Reclamaciones Virtual INDECOPI (POST puro en Rust), Privacidad y Términos.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse, Response},
    Form, Json,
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
          <div class="muted" style="font-size:11.5px;">100% Rust SSR v{v} · Perú</div>
        </div>
      </a>
      <nav class="row" style="flex-wrap:wrap;">
        <a class="btn btn-secondary btn-sm" href="/landing/payments">KuotaPay</a>
        <a class="btn btn-secondary btn-sm" href="/landing/rocki">Rocki IA</a>
        <a class="btn btn-secondary btn-sm" href="/landing/agentic">Agentic</a>
        <a class="btn btn-secondary btn-sm" href="/landing/comprar-con-ia">Comprar</a>
        <a class="btn btn-secondary btn-sm" href="/#studio">Studio</a>
        <a class="btn btn-secondary btn-sm" href="/#office">Office</a>
        <a class="btn btn-secondary btn-sm" href="/#growth">Growth</a>
        <a class="btn btn-secondary btn-sm" href="/#cx">CX</a>
        <a class="btn btn-secondary btn-sm" href="/#archify">Archify</a>
        <a class="btn btn-primary btn-sm" href="/">App WASM →</a>
      </nav>
    </header>
    {body_html}
    <footer class="card-soft row-between" style="margin-top:24px;flex-wrap:wrap;gap:12px;font-size:12.5px;">
      <span class="muted">© 2026 Kuota Perú · Ecosistema 100% Rust (Axum + Leptos WASM + Android JNI)</span>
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
          <span class="badge" style="background:rgba(255,254,255,0.18);color:#FFFEFF;align-self:flex-start;">2do Puesto Científica Founders 1G · 100% Rust · Cero JS</span>
          <h1 style="margin:0;font-size:34px;line-height:1.15;">Cobra sin regalar el 3.45% de tu venta. Convierte tus Yape y Plin en historial y ventas con IA.</h1>
          <p style="margin:0;max-width:700px;opacity:0.92;font-size:15.5px;">
            Validador antifraude en tiempo real para Yape/Plin (motor nativo Rust JNI en Android), cobros KuotaPay (360 Pay) al 1% + IGV directo a tu CCI, boleta SUNAT automática y tienda conectada a WhatsApp y agentes de IA.
          </p>
          <div class="row" style="flex-wrap:wrap;">
            <a class="btn" style="background:#FFFEFF;color:#1A3BB0;font-weight:700;" href="/">Abrir Kuota App (WASM) →</a>
            <a class="btn" style="background:rgba(255,254,255,0.16);color:#FFFEFF;" href="/landing/payments">Calcular mi ahorro vs POS ↗</a>
            <a class="btn" style="background:rgba(255,254,255,0.16);color:#FFFEFF;" href="/t/moda-gamarra">Ver Tienda Gamarra ↗</a>
          </div>
          <div class="grid-3" style="margin-top:8px;">
            <div class="kpi-sub"><small>Ahorro por cada S/ 1,000 cobrados</small><strong class="tnum">{}</strong></div>
            <div class="kpi-sub"><small>Comercios & Catálogo activo</small><strong class="tnum">{} comercios · {} SKUs</strong></div>
            <div class="kpi-sub"><small>Arquitectura unificada</small><strong class="tnum">100% Rust · 69 migraciones PG</strong></div>
          </div>
        </section>

        <section class="grid-3">
          <article class="card stack" style="gap:8px;">
            <span class="badge b-ok" style="align-self:flex-start;">0% comisión</span>
            <h3 style="margin:0;">Validador Yape & Plin</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Clasifica notificaciones reales de Yape, Plin, BCP, Interbank, BBVA y Scotiabank en código nativo Rust JNI, anuncia el monto por voz y bloquea capturas falsas.</p>
          </article>
          <article class="card stack" style="gap:8px;">
            <span class="badge b-brand" style="align-self:flex-start;">1% + IGV · Sin custodia</span>
            <h3 style="margin:0;">KuotaPay (360 Pay)</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Liquidación directa a tu CCI en 48 h hábiles con boleta electrónica SUNAT automática vía OSE.</p>
            <a href="/landing/payments" style="color:#1A3BB0;font-weight:700;font-size:13px;">Ver calculadora de ahorro →</a>
          </article>
          <article class="card stack" style="gap:8px;">
            <span class="badge b-brand" style="align-self:flex-start;">MCP + Rocki IA</span>
            <h3 style="margin:0;">Agentic Commerce Perú</h3>
            <p class="muted" style="margin:0;font-size:13.5px;">Tu catálogo en WhatsApp Cloud API y asistentes de IA con límites duros de gasto e idempotencia de 5 min.</p>
            <a href="/landing/agentic" style="color:#1A3BB0;font-weight:700;font-size:13px;">Explorar Agentic Commerce →</a>
          </article>
        </section>

        <section class="stack" style="gap:12px;">
          <h2 style="margin:0;font-size:22px;">Planes transparentes para MYPES</h2>
          <div class="grid-3">{plans_html}</div>
        </section>

        <section class="card stack" style="gap:10px;">
          <h2 style="margin:0;font-size:20px;">Equipo Fundador · Lima, Perú</h2>
          <div class="grid-3">
            <div class="card-soft"><strong>José Gonzales</strong><div class="muted" style="font-size:12.5px;">Co-founder & CTO · Arquitectura Rust, Android JNI & IA</div></div>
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

#[derive(Debug, Deserialize)]
pub struct PaymentsCalcQuery {
    pub monto: Option<f64>,
}

pub async fn ssr_landing_payments(Query(q): Query<PaymentsCalcQuery>) -> Html<String> {
    let monto_soles = q.monto.unwrap_or(1500.0).clamp(10.0, 200_000.0);
    let cents = (monto_soles * 100.0).round() as i64;
    let fees = compute_fees(cents, DEFAULT_FEE_BPS);
    let body = format!(
        r#"<section class="card stack" style="max-width:760px;margin:0 auto;">
      <span class="badge b-brand" style="align-self:flex-start;">KuotaPay · Calculadora 100% Rust (cero JS)</span>
      <h1 style="margin:0;font-size:28px;">Compara KuotaPay (1% + IGV) frente a POS tradicional (3.45% + IGV)</h1>
      <form method="GET" action="/landing/payments" class="row">
        <div class="field" style="flex:1;">
          <label>Monto de tu venta en Soles (S/)</label>
          <input class="input" type="number" step="0.50" min="10" max="200000" name="monto" value="{monto_soles:.2}" />
        </div>
        <button type="submit" class="btn btn-primary" style="margin-top:20px;">Calcular en Rust →</button>
      </form>
      <div class="grid-3">
        <div class="card-soft"><div class="muted" style="font-size:12px;">Comisión Kuota (base + IGV)</div><strong class="tnum" style="font-size:20px;color:#0B2545;">{}</strong></div>
        <div class="card-soft"><div class="muted" style="font-size:12px;">Recibes neto en tu CCI</div><strong class="tnum" style="font-size:20px;color:#1A3BB0;">{}</strong></div>
        <div class="card-soft"><div class="muted" style="font-size:12px;">Ahorras frente a POS 3.45%</div><strong class="tnum" style="font-size:20px;color:#047857;">{}</strong></div>
      </div>
      <a class="btn btn-primary btn-lg" href="/">Empezar a cobrar con KuotaPay →</a>
    </section>"#,
        format_soles(fees.total_fee_cents),
        format_soles(fees.net_cents),
        format_soles(fees.savings_vs_pos_cents)
    );
    page_shell("KuotaPay · Calculadora 1% + IGV vs POS Tradicional", &body)
}

pub async fn ssr_landing_rocki() -> Html<String> {
    let body = r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-ok" style="align-self:flex-start;">WhatsApp Business Cloud API v21 + Voz LiveKit</span>
      <h1 style="margin:0;font-size:28px;">Rocki IA — Tu vendedor y conciliador 24/7 en WhatsApp</h1>
      <p class="muted">Responde consultas de catálogo al instante, informa que es un asistente de IA en su primer mensaje (Ley 29733), genera links 360 Pay y envía cada comprobante recibido directo al Motor de Conciliación Bancaria con huella antifraude SHA-256.</p>
      <div class="grid-2">
        <div class="card-soft"><strong>Captura automática de vouchers</strong><div class="muted" style="font-size:13px;">Cruza códigos Yape/Plin y extractos BCP/BBVA/Interbank/Scotiabank en milisegundos.</div></div>
        <div class="card-soft"><strong>Escudo personal & horarios</strong><div class="muted" style="font-size:13px;">Nunca contesta a contactos personales ni fuera de tus reglas comerciales.</div></div>
      </div>
      <a class="btn btn-primary btn-lg" href="/">Probar Rocki IA en vivo →</a>
    </section>"#;
    page_shell("Rocki IA · Asistente WhatsApp & Voz de Kuota Perú", body)
}

pub async fn ssr_landing_agentic() -> Html<String> {
    let body = r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-brand" style="align-self:flex-start;">MCP JSON-RPC 2.0 + UCP /.well-known/ucp</span>
      <h1 style="margin:0;font-size:28px;">Agentic Commerce — Que los agentes de IA compren en tu tienda</h1>
      <p class="muted">Publica tu catálogo con Kuota Lens GS1 y deja que Claude, ChatGPT, Gemini o cualquier agente MCP busque tus productos, reserve stock atómicamente y emita órdenes de pago 360 Pay con límites duros de gasto e idempotencia automática de 5 minutos.</p>
      <div class="row">
        <a class="btn btn-primary" href="/.well-known/ucp">Ver manifiesto UCP ↗</a>
        <a class="btn btn-secondary" href="/#studio">Abrir Kuota Studio →</a>
      </div>
    </section>"#;
    page_shell("Agentic Commerce MCP / UCP · Kuota Perú", body)
}

pub async fn ssr_landing_comprar() -> Html<String> {
    let body = r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-ok" style="align-self:flex-start;">Modo Comprador · Cero recargas previas</span>
      <h1 style="margin:0;font-size:28px;">Compra con tu agente de IA bajo control total</h1>
      <p class="muted">Antes de tu primera compra defines tu tope mensual y máximo por orden. Ninguna IA puede pasarse de tu presupuesto, acumular más de 3 órdenes impagas ni emitir cobros duplicados. Pagas cada pedido directo vía 360 Pay.</p>
      <a class="btn btn-primary btn-lg" href="/">Entrar en modo "Quiero comprar" →</a>
    </section>"#;
    page_shell("Comprar con IA · Kuota Perú", body)
}

fn libro_form_html(confirmation: Option<&ComplaintRecord>, error: Option<&str>) -> String {
    let banner = if let Some(rec) = confirmation {
        format!(
            r#"<div class="card-soft" style="border-left:4px solid #047857;">
              <strong>✓ Hoja de reclamación registrada: {}</strong>
              <div class="muted" style="font-size:13px;">Guarda este número como constancia oficial (sellada con HMAC-SHA256 y persistida en PostgreSQL).</div>
            </div>"#,
            esc(&rec.sheet_number)
        )
    } else if let Some(msg) = error {
        format!(
            r#"<div class="card-soft" style="border-left:4px solid #B91C1C;color:#991B1B;"><strong>{}</strong></div>"#,
            esc(msg)
        )
    } else {
        String::new()
    };

    format!(
        r#"<section class="card stack" style="max-width:720px;margin:0 auto;">
      <span class="badge b-brand" style="align-self:flex-start;">INDECOPI · D.S. N° 011-2011-PCM · 100% Rust SSR</span>
      <h1 style="margin:0;font-size:24px;">Libro de Reclamaciones Virtual — Kuota Perú</h1>
      <p class="muted" style="margin:0;font-size:13.5px;">Tu hoja de reclamación recibe un código correlativo verificable con sello HMAC-SHA256 y respuesta máxima en 15 días hábiles.</p>
      {banner}
      <form method="POST" action="/landing/libro-de-reclamaciones" class="stack">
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
      </form>
    </section>"#
    )
}

pub async fn ssr_libro_reclamaciones() -> Html<String> {
    page_shell(
        "Libro de Reclamaciones Virtual · Kuota Perú",
        &libro_form_html(None, None),
    )
}

pub async fn ssr_submit_libro_reclamaciones(
    State(state): State<Arc<AppState>>,
    Form(payload): Form<CreateComplaintPayload>,
) -> Html<String> {
    match persist_complaint(&state, payload).await {
        Ok(rec) => page_shell(
            "Hoja Registrada · Libro de Reclamaciones Kuota",
            &libro_form_html(Some(&rec), None),
        ),
        Err(msg) => page_shell(
            "Libro de Reclamaciones Virtual · Kuota Perú",
            &libro_form_html(None, Some(&msg)),
        ),
    }
}

pub async fn ssr_privacidad() -> Html<String> {
    let body = format!(
        r#"<section class="card stack" style="max-width:780px;margin:0 auto;">
      <span class="badge b-ok" style="align-self:flex-start;">Ley N.° 29733 y D.S. N.° 016-2024-JUS · Versión {KUOTA_LEGAL_VERSION}</span>
      <h1 style="margin:0;font-size:24px;">Política de Privacidad y Protección de Datos Personales</h1>
      <p>Kuota trata los datos personales conforme a la Ley N.° 29733 (LPDP Perú), su Reglamento aprobado por D.S. N.° 016-2024-JUS y la Ley N.° 31814 (IA):</p>
      <ul>
        <li><strong>Minimización KYC y consentimiento biométrico separado (Art. 13.6):</strong> la verificación documental, prueba de vida 3D y cotejo facial se realiza por encargo especializado en <strong>Didit Identity</strong> previo consentimiento expreso e independiente. Cuando envías fotos desde el escáner OCR/DNI o está habilitado el pre-filtro efímero (<code>kuota-face-worker</code>), las imágenes se procesan únicamente en memoria RAM y se descartan al instante; <strong>Kuota jamás almacena fotos de DNI, selfies ni plantillas/embeddings biométricos</strong> en sus bases de datos, conservando únicamente estado, banda/metadatos no biométricos (máx. 180 días en evaluaciones técnicas) y huellas HMAC-SHA256.</li>
        <li><strong>Flujo transfronterizo de datos (Art. 15 / Art. 26 D.S. 016-2024-JUS):</strong> operamos infraestructura cloud cifrada TLS 1.3 / AES-256 con encargados internacionales sujetos a DPA: <strong>Railway Corp.</strong> (EE. UU. — región <code>iad</code>, servidor API Rust <code>kuota-server</code>, PostgreSQL 18 gestionado, bucket S3 <code>kuota-media</code> y servicio privado opcional <code>kuota-face-worker</code>), <strong>Vercel Inc.</strong> (EE. UU., portales web <code>kuota.pro</code>), <strong>Didit Identity</strong> (UE/EE. UU., verificación KYC), <strong>Google LLC</strong> (EE. UU., Gemini Vision OCR/Rocki IA sin entrenamiento con PII y Play Integrity), <strong>Meta Platforms</strong> (EE. UU., WhatsApp Cloud API), <strong>Resend Inc.</strong> (EE. UU., correos transaccionales) y <strong>Sentry</strong> (EE. UU., telemetría técnica sin PII). En Perú operan <strong>360 Pay</strong> y <strong>Decolecta</strong> (RENIEC/SUNAT).</li>
        <li><strong>Validador Yape/Plin:</strong> solo clasifica notificaciones de billeteras y bancos peruanos autorizados; nunca lee chats personales ni correos.</li>
        <li><strong>Transparencia IA (Ley N.° 31814):</strong> Rocki IA informa explícitamente en su primer mensaje que el usuario interactúa con un asistente automatizado.</li>
        <li><strong>Derechos ARCO, revocatoria biométrica y notificación de incidentes (48 h):</strong> ejerce acceso (máx. 20 días hábiles), rectificación, cancelación, eliminación de cuenta (máx. 10 días hábiles) o revocatoria biométrica (<code>DELETE /api/v1/merchants/me/biometric-consent</code>) desde la app (<em>Mi cuenta</em>) o escribiendo a <code>privacidad@kuota.pro</code>.</li>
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

async fn persist_complaint(
    state: &AppState,
    payload: CreateComplaintPayload,
) -> Result<ComplaintRecord, String> {
    if payload.full_name.trim().len() < 3 || payload.detail.trim().len() < 8 {
        return Err("Ingresa tu nombre completo y un detalle de al menos 8 caracteres.".into());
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
            status: "OPEN".into(),
            resolution_note: None,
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
    state.persist_doc("complaints", &rec.sheet_number, &rec).await;
    Ok(rec)
}

pub async fn create_complaint(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateComplaintPayload>,
) -> Response {
    match persist_complaint(&state, payload).await {
        Ok(rec) => (StatusCode::CREATED, Json(rec)).into_response(),
        Err(msg) => api_error(StatusCode::UNPROCESSABLE_ENTITY, "COMPLAINT_INVALID", msg),
    }
}

/// Lista del Libro de Reclamaciones: contiene datos personales, solo con token de administración.
pub async fn list_complaints(State(state): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    if let Err(res) = crate::security::require_admin(&state, &headers) {
        return res;
    }
    let st = state.store.read().await;
    Json(json!({ "items": st.complaints })).into_response()
}
