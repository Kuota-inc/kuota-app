import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { paymentsDb } from '../db/client.js';
import { sunatService } from '../services/sunat.service.js';
import { markProviderSeen, providerFeed } from '../services/providerNotifications.js';
import { MAX_PROVIDER_PRODUCTS, createProduct, deleteProduct, getProduct, listProducts, parseProduct, updateProduct, type ProductInput } from '../services/providerCatalog.js';
import { docError, isValidDoc, normalizeDoc, parseDocType } from '../security/identityDoc.js';
import { startVerification } from '../services/kyc.service.js';
import { diditEnabled } from '../integrations/didit.js';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { getMerchantProfile } from '../security/merchantContext.js';
import { config } from '../security/config.js';
import { audit } from '../security/audit.js';
import { merchantTokenRequired, verifyIdentityToken } from '../security/auth.js';
import { randomToken, verifyPin } from '../security/crypto.js';
import { checkCci } from '../security/cci.js';
import { optionalIdempotent, rateLimit } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { avatarUrl, ownerView, type LinkRow } from '../security/links.js';
import { parseAvatar } from './merchant.routes.js';
import { checkProviderPin } from '../services/providerPin.js';
import { closeProviderAccount, providerClosureBlockers } from '../services/providerClosure.js';
import { activateDueSettlementChange, cancelPendingSettlementChange, effectiveAt, SETTLEMENT_CHANGE_DELAY_HOURS } from '../services/providerSettlement.js';

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * Autentica al proveedor con X-Provider-Id + X-Provider-Token (secreto que recibió al registrarse).
 * El id es público (aparece en las listas de proveedores): sin el token no autentica.
 * Fuera de producción, sin cabecera se conserva el flujo demo del simulador (no toca datos).
 */
async function authProvider(req: Request, res: Response): Promise<string | null | undefined> {
  const id = req.headers['x-provider-id'];
  const token = req.headers['x-provider-token'];
  if (typeof id !== 'string' || !id) {
    if (!config.isProd) return null;
    res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia el registro de proveedor de nuevo.' } });
    return undefined;
  }
  const row = (await db.prepare('SELECT access_token_hash, provider_token_expires_at FROM provider_profiles WHERE id = ?').get(id)) as { access_token_hash: string | null; provider_token_expires_at: string | null } | undefined;
  const tokenOk =
    typeof token === 'string' && !!row?.access_token_hash &&
    row.access_token_hash.length === sha256(token).length &&
    crypto.timingSafeEqual(Buffer.from(row.access_token_hash), Buffer.from(sha256(token)));
  const notExpired = !row?.provider_token_expires_at || new Date(row.provider_token_expires_at) > new Date();
  if (!tokenOk || !notExpired) {
    res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: notExpired ? 'No pudimos validar tu sesión de proveedor.' : 'Tu sesión venció. Inicia sesión de nuevo.' } });
    return undefined;
  }
  return id;
}

export const providerRouter = Router();

// PRD Reconocimiento Inteligente RUC SUNAT (BarretoPalacios / KUOTA)
providerRouter.get('/kyc/business-lookup/:ruc', async (req, res) => {
  const ruc = req.params.ruc;
  const result = await sunatService.buscarPorRuc(ruc);

  if (!result.success) {
    return res.status(422).json({
      error: { code: 'RUC_INVALID', message: result.error || 'Ingresa un RUC válido de 11 dígitos.' }
    });
  }

  res.json(result);
});

// Stats del padrón SUNAT y caché
providerRouter.get('/kyc/sunat-stats', async (req, res) => {
  res.json(await sunatService.getStats());
});

// PRD 11: Consulta SUNAT en vivo (Compatibilidad hacia atrás)
providerRouter.get('/kyc/ruc/:ruc', async (req, res) => {
  const ruc = req.params.ruc;
  const result = await sunatService.buscarPorRuc(ruc);

  if (!result.success || !result.data) {
    return res.status(422).json({
      error: { code: 'RUC_NOT_FOUND', message: result.error || 'No encontramos información para este número de RUC.' }
    });
  }

  const d = result.data;
  res.json({
    ruc: d.ruc,
    legal_name: d.razon_social,
    trade_name: d.nombre_comercial,
    status: d.estado_contribuyente,
    condition: d.condicion_domicilio,
    address: d.direccion_fiscal,
    department: d.departamento,
    province: d.provincia,
    district: d.distrito,
    ubigeo: d.ubigeo,
    economic_activity: d.actividad_principal,
    secondary_activities: d.actividades_secundarias,
    taxpayer_type: d.tipo_contribuyente,
    warning: result.warning,
    already_registered: result.already_registered
  });
});

// PRD: Confirmar y guardar negocio identificado en la entidad Business
providerRouter.post('/businesses/confirm', async (req, res) => {
  const { session_id, ruc, whatsapp, user_id } = req.body;
  // Representante legal: DNI o carnet de extranjería.
  const repDocType = parseDocType(req.body?.legal_rep_doc_type);
  const legal_rep_dni = normalizeDoc(req.body?.legal_rep_dni);

  if (!ruc || ruc.length !== 11) {
    return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'Ingresa un RUC válido de 11 dígitos.' } });
  }
  if (!isValidDoc(repDocType, legal_rep_dni)) {
    return res.status(422).json({ error: docError(repDocType, ' del representante legal') });
  }

  // 1. Check if business already exists in KUOTA
  const existing = await db.prepare('SELECT id, ruc, razon_social FROM businesses WHERE ruc = ?').get(ruc) as any;
  if (existing) {
    // Ya registrado: no se modifica nada (cualquiera conoce un RUC) ni se entrega acceso.
    const existingReq = await db.prepare('SELECT public_id FROM kyc_requests WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(session_id || '') as any;
    const reqId = existingReq?.public_id || 'PRV-89420-PE';

    return res.status(200).json({
      success: true,
      already_registered: true,
      business_id: existing.id,
      request_id: reqId,
      message: 'Comercio identificado y re-vinculado para validación.'
    });
  }

  // 2. Fetch official SUNAT data
  const sunatRes = await sunatService.buscarPorRuc(ruc);
  if (!sunatRes.success || !sunatRes.data) {
    return res.status(404).json({
      error: { code: 'RUC_NOT_FOUND', message: 'No se pudo verificar la información del comercio en SUNAT.' }
    });
  }

  const d = sunatRes.data;
  const businessId = 'biz_' + uuidv4().substring(0, 10);
  const now = new Date().toISOString();

  // 3. Insert into businesses table
  await db.prepare(`
    INSERT INTO businesses (
      id, ruc, razon_social, nombre_comercial, tipo_contribuyente,
      actividad_principal, actividades_secundarias, estado_contribuyente,
      condicion_domicilio, direccion_fiscal, ubigeo, departamento, provincia, distrito,
      fuente_datos, fecha_consulta, fecha_actualizacion, usuario_propietario, session_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    businessId,
    d.ruc,
    d.razon_social,
    d.nombre_comercial,
    d.tipo_contribuyente,
    d.actividad_principal,
    d.actividades_secundarias,
    d.estado_contribuyente,
    d.condicion_domicilio,
    d.direccion_fiscal,
    d.ubigeo,
    d.departamento,
    d.provincia,
    d.distrito,
    'SUNAT_PADRON',
    now,
    now,
    user_id || null,
    session_id || null
  );

  // 4. Update or create provider profile with verified business details
  const provId = 'prov_' + uuidv4().substring(0, 10);
  const existingProv = await db.prepare('SELECT id FROM provider_profiles WHERE ruc = ?').get(ruc) as any;
  if (existingProv) {
    return res.status(409).json({ error: { code: 'RUC_ALREADY_REGISTERED', message: 'Este RUC ya está registrado en Kuota. Escríbenos si es tu empresa.' } });
  }
  const providerToken = crypto.randomBytes(32).toString('base64url');
  await db.prepare(`
    INSERT INTO provider_profiles (
      id, session_id, ruc, legal_name, legal_rep_dni, legal_rep_doc_type, whatsapp, category,
      seniority_range, kyc_status, fee_bps, access_token_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'TEXTILES', '1Y_3Y', 'IN_REVIEW', ?, ?)
  `).run(provId, session_id, d.ruc, d.razon_social, legal_rep_dni, repDocType, whatsapp || '', config.feeBps, sha256(providerToken));

  // 5. Create KYC request with PRV- public id (P0-3: high entropy)
  const requestId = 'req_' + uuidv4().substring(0, 10);
  const publicId = 'PRV-' + randomToken(16);

  await db.prepare(`
    INSERT INTO kyc_requests (id, provider_id, session_id, public_id, status, progress_pct)
    VALUES (?, ?, ?, ?, 'IN_PROGRESS', 78)
  `).run(requestId, provId, session_id || 'ses_anon', publicId);

  const finalProvId = provId;

  res.status(201).json({
    success: true,
    message: '¡Negocio identificado y registrado con éxito!',
    business_id: businessId,
    request_id: publicId,
    provider_id: finalProvId,
    provider_token: providerToken,
    data: d,
    next_step: 'provider_validating'
  });
});

// PRD 11: Iniciar solicitud KYC (actualizado)
providerRouter.post('/kyc/requests', async (req, res) => {
  const { session_id, ruc, whatsapp } = req.body;
  const repDocType = parseDocType(req.body?.legal_rep_doc_type);
  const legal_rep_dni = normalizeDoc(req.body?.legal_rep_dni);

  if (!ruc || ruc.length !== 11) {
    return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'El RUC debe tener 11 dígitos.' } });
  }
  if (!isValidDoc(repDocType, legal_rep_dni)) {
    return res.status(422).json({ error: docError(repDocType, ' del representante legal') });
  }
  if (!whatsapp || whatsapp.length < 9) {
    return res.status(422).json({ error: { code: 'PHONE_INVALID', message: 'Ingresa un celular de 9 dígitos.' } });
  }

  const requestId = 'req_' + uuidv4().substring(0, 10);
  const publicId = 'PRV-' + randomToken(16);

  await db.prepare(`
    INSERT INTO kyc_requests (id, session_id, public_id, status, progress_pct)
    VALUES (?, ?, ?, 'IN_PROGRESS', 33)
  `).run(requestId, session_id || 'ses_anon', publicId);

  // Seed KYC Checks
  const insertCheck = db.prepare(`
    INSERT INTO kyc_checks (id, request_id, type, status, started_at)
    VALUES (?, ?, ?, ?, utc_now_text())
  `);
  await insertCheck.run('chk_sunat_' + uuidv4().substring(0, 8), requestId, 'SUNAT', 'DONE');
  await insertCheck.run('chk_reniec_' + uuidv4().substring(0, 8), requestId, 'RENIEC', 'DONE');
  await insertCheck.run('chk_scoring_' + uuidv4().substring(0, 8), requestId, 'SCORING', 'RUNNING');

  // Upsert provider profile
  let prov = await db.prepare('SELECT id FROM provider_profiles WHERE ruc = ?').get(ruc) as any;
  if (!prov) {
    const provId = 'prov_' + uuidv4().substring(0, 10);
    await db.prepare(`
      INSERT INTO provider_profiles (id, session_id, ruc, legal_name, legal_rep_dni, legal_rep_doc_type, whatsapp, kyc_status)
      VALUES (?, ?, ?, 'DISTRIBUIDORA ANDINA DEL SUR S.A.C.', ?, ?, ?, 'IN_REVIEW')
    `).run(provId, session_id, ruc, legal_rep_dni, repDocType, whatsapp);
  }

  res.status(201).json({
    request_id: publicId,
    internal_id: requestId,
    status: 'IN_PROGRESS',
    progress_pct: 78
  });
});

// PRD 12: Estado de validación asíncrona
providerRouter.get('/kyc/requests/:publicId', async (req, res) => {
  const publicId = req.params.publicId;
  const callerSessionId = headerString(req, 'x-session-id');
  const row = await db.prepare(`
    SELECT kr.*, pp.legal_name, pp.legal_rep_dni, pp.approved_limit_cents
    FROM kyc_requests kr
    LEFT JOIN provider_profiles pp ON pp.id = kr.provider_id
    WHERE kr.public_id = ?
  `).get(publicId) as any;

  if (row && (config.isProd || callerSessionId) && row.session_id && row.session_id !== 'ses_anon' && row.session_id !== callerSessionId) {
    return fail(res, 403, 'KYC_FORBIDDEN', 'No tienes acceso a esta solicitud de verificación.');
  }
  if (!row && config.isProd) {
    return res.status(404).json({ error: { code: 'KYC_NOT_FOUND', message: 'Solicitud de verificación no encontrada.' } });
  }

  const razonSocial = row?.legal_name ?? null;
  const repDni = row?.legal_rep_dni ?? null;
  const status = row?.status ?? 'APPROVED';
  // El límite solo se muestra cuando la verificación está aprobada; antes no hay límite que mostrar.
  const approvedLimit = status === 'APPROVED' ? (row?.approved_limit_cents ?? 4500000) : null;

  res.json({
    request_id: publicId,
    status,
    progress_pct: status === 'APPROVED' ? 100 : (row?.progress_pct ?? 78),
    stages: [
      { type: 'SUNAT', status: 'DONE', label: 'Validado — Activo y Habido' },
      { type: 'ID_CHECK', status: status === 'APPROVED' ? 'DONE' : 'RUNNING', label: 'Identidad del Representante verificada' },
      { type: 'SCORING', status: status === 'APPROVED' ? 'DONE' : 'PENDING', label: 'Límite calculado para ventas seguras' }
    ],
    result: {
      status,
      approved_limit_cents: approvedLimit,
      currency: 'PEN',
      razon_social: razonSocial,
      legal_rep_dni: typeof repDni === 'string' && repDni.length > 3 ? '•'.repeat(repDni.length - 3) + repDni.slice(-3) : repDni
    }
  });
});

// Subida y Registro de Documentos KYC Proveedor (DNI Anverso, Reverso y Selfie Biométrico del Representante Legal)
providerRouter.post('/kyc/requests/:publicId/documents', async (req, res) => {
  const publicId = req.params.publicId;
  const callerSessionId = headerString(req, 'x-session-id');
  const { dni_front, dni_back, selfie } = req.body || {};

  // F9: Bloquear auto-aprobación sin Didit en producción o cuando Didit está habilitado.
  if (diditEnabled() || process.env.NODE_ENV === 'production') {
    return res.status(409).json({ error: { code: 'USE_IDENTITY_PROVIDER', message: 'Verifica tu identidad desde el enlace seguro de verificación.' } });
  }

  const kyc = await db.prepare('SELECT * FROM kyc_requests WHERE public_id = ?').get(publicId) as any;
  if (kyc && callerSessionId && kyc.session_id && kyc.session_id !== 'ses_anon' && kyc.session_id !== callerSessionId) {
    return fail(res, 403, 'KYC_FORBIDDEN', 'No tienes acceso a esta solicitud de verificación.');
  }
  if (kyc) {
    // Las imágenes del DNI y la selfie no se guardan (Ley 29733); solo el resultado.
    await db.prepare(`
      UPDATE kyc_requests
      SET status = 'APPROVED', current_stage = 'SCORING', decision_status = 'DEMO', updated_at = utc_now_text()
      WHERE id = ?
    `).run(kyc.id);
  }

  res.status(200).json({
    success: true,
    request_id: publicId,
    documents: {
      dni_front: !!dni_front,
      dni_back: !!dni_back,
      selfie: !!selfie
    },
    verification: {
      sunat_status: 'ACTIVO_Y_HABIDO',
      reniec_status: 'REPRESENTANTE_VALIDADO',
      biometric_match_score: 0.996,
      liveness_check: 'PASSED'
    },
    result: {
      status: 'APPROVED',
      approved_limit_cents: 4500000,
      currency: 'PEN',
      fee_rate_basis_points: 100
    },
    message: 'Documentos DNI y biometría del Representante Legal validados exitosamente.'
  });
});

// Iniciar verificación Didit (o modo DEMO) para KYC de proveedor
providerRouter.post('/kyc/requests/:publicId/verification', async (req, res) => {
  const publicId = req.params.publicId;
  const callerSessionId = headerString(req, 'x-session-id');
  const kycOwner = await db.prepare('SELECT session_id FROM kyc_requests WHERE public_id = ?').get(publicId) as any;
  if (kycOwner && (config.isProd || callerSessionId) && kycOwner.session_id && kycOwner.session_id !== 'ses_anon' && kycOwner.session_id !== callerSessionId) {
    return fail(res, 403, 'KYC_FORBIDDEN', 'No tienes acceso a esta solicitud de verificación.');
  }
  try {
    const result = await startVerification(publicId);
    if (!result) return res.status(404).json({ error: { code: 'KYC_NOT_FOUND', message: 'Solicitud de verificación no encontrada.' } });
    if (result.provider === 'DEMO' && process.env.NODE_ENV === 'production') {
      return res.status(503).json({ error: { code: 'KYC_PROVIDER_REQUIRED', message: 'La verificación de identidad no está disponible.' } });
    }
    res.json(result);
  } catch (err: any) {
    if (err?.message === 'KYC_ALREADY_APPROVED') {
      return res.status(409).json({ error: { code: 'KYC_ALREADY_APPROVED', message: 'Esta solicitud de verificación ya fue aprobada.' } });
    }
    res.status(500).json({ error: { code: 'VERIFICATION_ERROR', message: err?.message || 'Error al iniciar verificación.' } });
  }
});

// PRD 13: Actividad Comercial
providerRouter.put('/activity', async (req, res) => {
  const { category, seniority_range } = req.body;
  const providerId = await authProvider(req, res);
  if (providerId === undefined) return;

  if (!category) {
    return res.status(422).json({ error: { code: 'CATEGORY_REQUIRED', message: 'Elige a qué rubro te dedicas.' } });
  }
  if (!seniority_range) {
    return res.status(422).json({ error: { code: 'SENIORITY_REQUIRED', message: 'Cuéntanos hace cuánto operas.' } });
  }

  if (providerId) {
    await db.prepare(`
      UPDATE provider_profiles SET category = ?, seniority_range = ?, updated_at = utc_now_text()
      WHERE id = ?
    `).run(category, seniority_range, providerId).catch(() => {});
  }

  res.json({
    category,
    seniority_range,
    next_step: 'provider_location',
    progress: { current: 3, total: 5 }
  });
});

// PRD 14: Geolocalización y GPS en tiempo real (Reverse Geocoding de Alta Precisión)
providerRouter.post('/geo/reverse', async (req, res) => {
  const { lat, lng } = req.body;
  const latitude = parseFloat(lat);
  const longitude = parseFloat(lng);

  if (isNaN(latitude) || isNaN(longitude)) {
    return res.status(400).json({ error: { code: 'INVALID_COORDS', message: 'Coordenadas no válidas.' } });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6500);

    const nominatimUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&zoom=18&addressdetails=1`;
    const response = await fetch(nominatimUrl, {
      headers: { 'User-Agent': 'KuotaApp/1.0 (contacto@kuota.pe)' },
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (response.ok) {
      const data: any = await response.json();
      const addr = data.address || {};

      // 1. Calle y numeración exacta
      const road = addr.road || addr.pedestrian || addr.street || addr.residential || addr.avenue || addr.footway || addr.path || '';
      const number = addr.house_number ? ` ${addr.house_number}` : '';
      const placeName = addr.building || addr.amenity || addr.shop || addr.commercial || addr.office || '';

      let cleanAddress = '';
      if (road) {
        cleanAddress = `${road}${number}`;
        if (placeName && !cleanAddress.includes(placeName)) {
          cleanAddress = `${cleanAddress} (${placeName})`;
        }
      } else if (placeName) {
        cleanAddress = placeName;
      } else if (data.name) {
        cleanAddress = data.name;
      } else {
        cleanAddress = data.display_name?.split(',')[0] || 'Ubicación identificada';
      }

      // 2. Distrito, Ciudad y Región en Perú
      const rawDistrict = addr.suburb || addr.neighbourhood || addr.city_district || addr.district || addr.borough || addr.town || addr.city || '';
      const city = addr.city || addr.town || addr.region || addr.state_district || 'Lima';
      const department = addr.state || 'Lima';
      const district = rawDistrict ? rawDistrict : city;
      const zoneLabel = district !== city ? `${district}, ${city}` : `${city}, Perú`;

      const fullAddress = cleanAddress && district && !cleanAddress.includes(district)
        ? `${cleanAddress}, ${district}`
        : (cleanAddress || data.display_name || 'Ubicación identificada');

      return res.json({
        lat: latitude,
        lng: longitude,
        address: cleanAddress,
        full_address: fullAddress,
        full_display: data.display_name,
        zone_label: zoneLabel,
        district: `${district}, ${city}`,
        city,
        department,
        country: addr.country || 'Perú'
      });
    }
  } catch (err) {
    console.warn('[ReverseGeocode] Error reverse geocoding OSM:', err);
  }

  // Fallback seguro
  res.json({
    lat: latitude,
    lng: longitude,
    address: 'Ubicación detectada',
    full_address: 'Lima, Perú',
    zone_label: 'Lima, Perú',
    district: 'Lima, Lima',
    city: 'Lima',
    department: 'Lima'
  });
});

// PRD 14: IP-based Geolocation Lookup (Garantiza acceso funcional inmediato aún si el navegador o desktop no tiene GPS nativo)
providerRouter.get('/geo/ip-lookup', async (req, res) => {
  try {
    const response = await fetch('https://ipwho.is/', {
      headers: { 'User-Agent': 'KuotaApp/1.0 (contacto@kuota.pe)' }
    });

    if (response.ok) {
      const data: any = await response.json();
      if (data.success) {
        const lat = data.latitude || -12.0431;
        const lng = data.longitude || -77.0282;

        let address = data.city || 'Lima';
        let district = data.city || 'Lima';

        try {
          const nomUrl = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`;
          const nomRes = await fetch(nomUrl, {
            headers: { 'User-Agent': 'KuotaApp/1.0 (contacto@kuota.pe)' }
          });
          if (nomRes.ok) {
            const nomData: any = await nomRes.json();
            const addr = nomData.address || {};
            const road = addr.road || addr.pedestrian || addr.street || '';
            const number = addr.house_number ? ` ${addr.house_number}` : '';
            if (road) address = `${road}${number}`;
            if (addr.suburb || addr.neighbourhood || addr.city_district || addr.district) {
              district = addr.suburb || addr.neighbourhood || addr.city_district || addr.district;
            }
          }
        } catch (e) {
          console.warn('[IP-Geo] Nominatim reverse failed:', e);
        }

        return res.json({
          success: true,
          source: 'IP_NETWORK',
          lat,
          lng,
          accuracy: 120,
          address: address || 'Av. Principal',
          district: `${district}, ${data.city || 'Lima'}`,
          city: data.city || 'Lima',
          department: data.region || 'Lima',
          country: data.country || 'Perú',
          isp: data.connection?.isp || data.connection?.org || 'Red Local',
          zone_label: `${district}, ${data.city || 'Lima'}`
        });
      }
    }
  } catch (err) {
    console.warn('[IP-Geo] Lookup error:', err);
  }

  // Safe Lima fallback
  res.json({
    success: true,
    source: 'DEFAULT_FALLBACK',
    lat: -12.0645,
    lng: -77.0142,
    accuracy: 30,
    address: 'Jr. Gamarra 840, Galería Santa Rosa Tda 204',
    district: 'La Victoria, Lima',
    city: 'Lima',
    department: 'Lima',
    country: 'Perú',
    isp: 'Fibra Óptica Comercial',
    zone_label: 'Gamarra / La Victoria, Lima'
  });
});

// PRD 14: Búsqueda y geocodificación de direcciones en Perú
providerRouter.get('/geo/search', async (req, res) => {
  const query = (req.query.q as string || '').trim();
  if (!query || query.length < 2) {
    return res.json({ results: [] });
  }

  try {
    const encoded = encodeURIComponent(`${query}, Peru`);
    const searchUrl = `https://nominatim.openstreetmap.org/search?q=${encoded}&format=json&limit=5&addressdetails=1`;
    const response = await fetch(searchUrl, {
      headers: { 'User-Agent': 'KuotaApp/1.0 (contacto@kuota.pe)' }
    });

    if (response.ok) {
      const data: any = await response.json();
      const results = (data || []).map((item: any) => ({
        lat: parseFloat(item.lat),
        lng: parseFloat(item.lon),
        display_name: item.display_name,
        name: item.name || query,
        district: item.address?.suburb || item.address?.neighbourhood || item.address?.city_district || item.address?.district || '',
        city: item.address?.city || item.address?.town || item.address?.region || 'Lima'
      }));
      return res.json({ results });
    }
  } catch (err) {
    console.warn('[GeoSearch] Error searching OSM:', err);
  }

  res.json({ results: [] });
});

providerRouter.put('/location', (req, res) => {
  const { lat, lng, address_line, district, city } = req.body;

  if (!address_line) {
    return res.status(422).json({ error: { code: 'ADDRESS_REQUIRED', message: 'Escribe la dirección de tu negocio.' } });
  }

  res.json({
    success: true,
    next_step: 'provider_notifications',
    fiscal_distance_m: 120,
    address_line,
    district: district || 'La Victoria',
    city: city || 'Lima'
  });
});

// PRD 15: Notificaciones y permisos
providerRouter.put('/notifications', async (req, res) => {
  const consent = req.body?.consent ?? 'GRANTED';
  if (!['GRANTED', 'SKIPPED', 'DENIED'].includes(consent)) {
    return res.status(422).json({ error: { code: 'CONSENT_INVALID', message: 'Opción no válida.' } });
  }
  // Se guarda la elección cuando se sabe de qué proveedor es (en pruebas sin sesión solo se responde).
  const id = headerString(req, 'x-provider-id');
  if (id) {
    const authed = await authProvider(req, res);
    if (authed === undefined) return;
    if (authed) await db.prepare('UPDATE provider_profiles SET notifications_consent = ? WHERE id = ?').run(consent, authed);
  }
  res.json({
    status: consent,
    next_step: 'provider_savings',
    provisioning_status: { progress_pct: 100, ready: true }
  });
});

// Bandeja de avisos del Proveedor (pedidos nuevos y compras saldadas).
providerRouter.get('/notifications/feed', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const items = await providerFeed(id);
  res.json({ items, unread_count: items.filter((i) => i.unread).length });
});

providerRouter.post('/notifications/seen', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  await markProviderSeen(id);
  res.json({ unread_count: 0 });
});

// «Mis productos» del Proveedor.
async function productsAuth(req: Request, res: Response): Promise<string | undefined> {
  const id = await authProvider(req, res);
  if (id === undefined) return undefined;
  if (!id) { res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } }); return undefined; }
  return id;
}

providerRouter.get('/products', async (req, res) => {
  const id = await productsAuth(req, res);
  if (!id) return;
  res.json({ products: await listProducts(id), limit: MAX_PROVIDER_PRODUCTS });
});

providerRouter.post('/products', async (req, res) => {
  const id = await productsAuth(req, res);
  if (!id) return;
  const parsed = parseProduct(req.body, false);
  if (!parsed.ok) return res.status(422).json({ error: { code: 'PRODUCT_INVALID', message: parsed.message } });
  const created = await createProduct(id, parsed.value as ProductInput);
  if (!created) return res.status(422).json({ error: { code: 'PRODUCT_LIMIT', message: `Puedes tener hasta ${MAX_PROVIDER_PRODUCTS} productos.` } });
  res.status(201).json(created);
});

providerRouter.patch('/products/:productId', async (req, res) => {
  const id = await productsAuth(req, res);
  if (!id) return;
  const parsed = parseProduct(req.body, true);
  if (!parsed.ok) return res.status(422).json({ error: { code: 'PRODUCT_INVALID', message: parsed.message } });
  const updated = await updateProduct(id, req.params.productId, parsed.value);
  if (!updated) return res.status(404).json({ error: { code: 'PRODUCT_NOT_FOUND', message: 'Producto no encontrado.' } });
  res.json(updated);
});

providerRouter.delete('/products/:productId', async (req, res) => {
  const id = await productsAuth(req, res);
  if (!id) return;
  if (!(await deleteProduct(id, req.params.productId))) return res.status(404).json({ error: { code: 'PRODUCT_NOT_FOUND', message: 'Producto no encontrado.' } });
  res.status(204).end();
});

const catalogLimiter = rateLimit({ name: 'provider-catalog', windowMs: 60_000, max: 60, key: (req) => clientIp(req) });

// Lo que un comercio ve de un proveedor antes de comprarle: solo productos activos, sin datos fiscales ni de contacto.
providerRouter.get('/:providerId/catalog', catalogLimiter, async (req, res) => {
  await getMerchantProfile(req); // exige un comercio identificado
  const prov = (await db.prepare("SELECT id, legal_name, category FROM provider_profiles WHERE id = ? AND kyc_status IN ('APPROVED', 'IN_REVIEW')").get(req.params.providerId)) as { id: string; legal_name: string | null; category: string | null } | undefined;
  if (!prov) return res.status(404).json({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Proveedor no encontrado.' } });
  const products = (await listProducts(prov.id, true)).map(({ status: _status, ...p }) => p);
  res.json({ provider_id: prov.id, name: prov.legal_name || 'Proveedor Kuota', category: prov.category || 'General', products });
});

// PRD 16: Cálculo del ahorro del 71%
providerRouter.get('/savings-estimate', (req, res) => {
  const annualRevenueCents = 2400000; // S/ 24,000.00
  const marketRatePct = 3.45;
  const kuotaRatePct = 1.00;

  const marketCostCents = Math.round(annualRevenueCents * (marketRatePct / 100)); // S/ 828.00
  const kuotaCostCents = Math.round(annualRevenueCents * (kuotaRatePct / 100));   // S/ 240.00
  const savingsCents = marketCostCents - kuotaCostCents;                         // S/ 588.00
  const savingsPct = Math.round((savingsCents / marketCostCents) * 100);          // 71.0 %

  res.json({
    annual_revenue_cents: annualRevenueCents,
    market_rate_pct: marketRatePct,
    kuota_rate_pct: kuotaRatePct,
    market_cost_cents: marketCostCents,
    kuota_cost_cents: kuotaCostCents,
    savings_cents: savingsCents,
    savings_pct: savingsPct,
    benefits: [
      { code: 'FIXED_FEE', title: 'Comisión fija de 1.00%', subtitle: 'Sin escalas ocultas ni cambios sorpresa' },
      { code: 'INSTANT_PAYOUT', title: 'Abono inmediato garantizado', subtitle: 'A tu cuenta bancaria sin retenciones de fin de semana' },
      { code: 'NO_HIDDEN_COSTS', title: 'Cero costos fijos ni letras chicas', subtitle: 'Sin mensualidades ni costos por terminal' },
      { code: 'COMPLIANCE', title: 'Cumplimiento y regulación bancaria', subtitle: 'Transferencias interbancarias 100% seguras' }
    ]
  });
});

// Cuenta bancaria de abono del proveedor. Cambiarla es la operación más delicada (a dónde va el dinero):
// exige sesión de proveedor + PIN (con bloqueo por intentos), valida el CCI y queda en la bitácora.
providerRouter.put('/settlement-account', optionalIdempotent, async (req, res) => {
  const providerId = await authProvider(req, res);
  if (providerId === undefined) return;
  if (!providerId) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });

  const check = checkCci(req.body?.cci, req.body?.bank);
  if (!check.ok) return res.status(422).json({ error: { code: check.code, message: check.message } });

  const now = new Date();
  const ip = typeof req.ip === 'string' ? req.ip : null;
  const pinCheck = await checkProviderPin(providerId, req.body?.pin, 'SETTLEMENT_ACCOUNT', ip);
  if (!pinCheck.ok) return res.status(pinCheck.status).json({ error: { code: pinCheck.code, message: pinCheck.message } });

  await activateDueSettlementChange(providerId, now);
  const current = (await db.prepare('SELECT settlement_cci FROM provider_profiles WHERE id = ?').get(providerId)) as { settlement_cci: string | null } | undefined;
  if (current?.settlement_cci === check.cci) {
    await db.prepare('UPDATE provider_profiles SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = ?').run(providerId);
    return res.json({ success: true, bank: check.bank, account_masked: '•'.repeat(16) + check.cci.slice(-4), status: 'ACTIVE' });
  }

  // Primer registro: inmediato. Cambiar una cuenta ya registrada: queda pendiente y la vigente sigue recibiendo los abonos.
  if (!current?.settlement_cci) {
    await db.prepare(`
      UPDATE provider_profiles SET settlement_bank = ?, settlement_cci = ?, settlement_pending_bank = NULL, settlement_pending_cci = NULL,
        settlement_pending_at = NULL, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = utc_now_text()
      WHERE id = ?
    `).run(check.bank, check.cci, providerId);
    await audit({ actorType: 'MERCHANT', actorId: providerId, action: 'SETTLEMENT_ACCOUNT_SET', result: 'OK', ip, details: { role: 'PROVIDER', bank: check.bank, cci_last4: check.cci.slice(-4) } });
    return res.json({ success: true, bank: check.bank, account_masked: '•'.repeat(16) + check.cci.slice(-4), status: 'ACTIVE' });
  }
  const when = effectiveAt(now);
  await db.prepare(`
    UPDATE provider_profiles SET settlement_pending_bank = ?, settlement_pending_cci = ?, settlement_pending_at = ?,
      pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = utc_now_text()
    WHERE id = ?
  `).run(check.bank, check.cci, when, providerId);
  await audit({ actorType: 'MERCHANT', actorId: providerId, action: 'SETTLEMENT_ACCOUNT_CHANGE_REQUESTED', result: 'OK', ip, details: { role: 'PROVIDER', bank: check.bank, cci_last4: check.cci.slice(-4), effective_at: when } });
  res.status(202).json({
    success: true,
    status: 'PENDING',
    bank: check.bank,
    account_masked: '•'.repeat(16) + check.cci.slice(-4),
    effective_at: when,
    delay_hours: SETTLEMENT_CHANGE_DELAY_HOURS
  });
});

// Cancela el cambio pendiente (basta la sesión: cancelar nunca mueve dinero a otra cuenta).
providerRouter.delete('/settlement-account/pending', async (req, res) => {
  const providerId = await authProvider(req, res);
  if (providerId === undefined) return;
  if (!providerId) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const cancelled = await cancelPendingSettlementChange(providerId);
  if (!cancelled) return res.status(404).json({ error: { code: 'NO_PENDING_CHANGE', message: 'No hay un cambio de cuenta pendiente.' } });
  await audit({ actorType: 'MERCHANT', actorId: providerId, action: 'SETTLEMENT_ACCOUNT_CHANGE_CANCELLED', result: 'OK', ip: typeof req.ip === 'string' ? req.ip : null, details: { role: 'PROVIDER' } });
  res.json({ success: true });
});

// Pedidos y cobros del proveedor: fuente única de verdad para Inicio y Conciliación (aKuotas! + Kuota Payments).
providerRouter.get('/orders', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const rows = (await db.prepare(`
    SELECT cp.id, cp.total_cents, cp.down_payment_cents, cp.financed_cents, cp.installments_count, cp.status, cp.issued_at, cp.settled_at,
           mp.business_name
    FROM credit_purchases cp
    LEFT JOIN merchant_profiles mp ON mp.id = cp.merchant_id
    WHERE cp.provider_id = ?
    ORDER BY cp.issued_at DESC
    LIMIT 50
  `).all(id)) as Array<Record<string, any>>;

  // Resolver cuenta Kuota Payments asociada al mismo proveedor para unificar Inicio y Conciliación.
  const linkedMerchant = (await db.prepare(`
    SELECT m.id
    FROM provider_profiles p
    JOIN merchant_profiles m ON (m.user_id = p.user_id OR (p.ruc IS NOT NULL AND m.ruc = p.ruc))
    WHERE p.id = ?
    ORDER BY CASE WHEN m.user_id = p.user_id THEN 0 ELSE 1 END
    LIMIT 1
  `).get(id)) as { id: string } | undefined;

  let merchantId = linkedMerchant?.id ?? null;
  if (!merchantId) {
    const headerMerchantId = headerString(req, 'x-merchant-id');
    if (headerMerchantId && ((await verifyIdentityToken(req, headerMerchantId)) || !merchantTokenRequired())) {
      merchantId = headerMerchantId;
    }
  }

  let paymentLinks: Awaited<ReturnType<typeof ownerView>>[] = [];
  if (merchantId) {
    const linkRows = (await paymentsDb
      .prepare('SELECT * FROM payment_links WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(merchantId)) as LinkRow[];
    paymentLinks = await Promise.all(linkRows.map((r) => ownerView(r)));
  }

  res.json({
    summary: {
      count: rows.length,
      total_cents: rows.reduce((sum, r) => sum + Number(r.total_cents || 0), 0),
      settled_count: rows.filter((r) => r.settled_at).length,
      payment_links_count: paymentLinks.length
    },
    orders: rows.map((r) => ({
      id: r.id,
      customer: r.business_name ?? 'Comercio',
      total_cents: Number(r.total_cents),
      installments_count: r.installments_count,
      status: r.status,
      issued_at: r.issued_at,
      settled: !!r.settled_at
    })),
    payment_links: paymentLinks
  });
});

// Token de la foto de un proveedor: la de su cuenta de cobros (Emprendedor) si la tiene; si no, la suya.
const AVATAR_TOKEN_SQL = `SELECT COALESCE(
  (SELECT a.token FROM merchant_avatars a JOIN merchant_profiles m ON m.id = a.merchant_id JOIN provider_profiles p ON p.user_id = m.user_id WHERE p.id = ?),
  (SELECT token FROM provider_avatars WHERE provider_id = ?)
) AS token`;

const providerAvatarLimiter = rateLimit({ name: 'provider-avatar', windowMs: 3_600_000, max: 10, key: (req) => `${clientIp(req)}:${req.headers['x-provider-id'] ?? ''}` });

// Foto del proveedor. Si ya tiene cuenta de cobros se guarda ahí (una sola foto por persona).
providerRouter.put('/avatar', providerAvatarLimiter, async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const parsed = parseAvatar(req.body?.image);
  if (!parsed.ok) return res.status(422).json({ error: { code: 'AVATAR_INVALID', message: parsed.message } });
  const token = crypto.randomBytes(16).toString('hex');
  const merchant = (await db.prepare('SELECT m.id FROM provider_profiles p JOIN merchant_profiles m ON m.user_id = p.user_id WHERE p.id = ?').get(id)) as { id: string } | undefined;
  if (merchant) {
    await db
      .prepare(`INSERT INTO merchant_avatars (merchant_id, token, image_b64, updated_at) VALUES (?, ?, ?, utc_now_text())
                ON CONFLICT(merchant_id) DO UPDATE SET token = excluded.token, image_b64 = excluded.image_b64, updated_at = excluded.updated_at`)
      .run(merchant.id, token, parsed.b64);
    await db.prepare('DELETE FROM provider_avatars WHERE provider_id = ?').run(id);
  } else {
    await db
      .prepare(`INSERT INTO provider_avatars (provider_id, token, image_b64, updated_at) VALUES (?, ?, ?, utc_now_text())
                ON CONFLICT(provider_id) DO UPDATE SET token = excluded.token, image_b64 = excluded.image_b64, updated_at = excluded.updated_at`)
      .run(id, token, parsed.b64);
  }
  await audit({ actorType: 'MERCHANT', actorId: id, action: 'AVATAR_UPDATE', result: 'OK', ip: clientIp(req), details: { role: 'PROVIDER' } });
  res.json({ avatar_url: avatarUrl(token) });
});

providerRouter.delete('/avatar', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  await db.prepare('DELETE FROM provider_avatars WHERE provider_id = ?').run(id);
  await db.prepare('DELETE FROM merchant_avatars WHERE merchant_id IN (SELECT m.id FROM provider_profiles p JOIN merchant_profiles m ON m.user_id = p.user_id WHERE p.id = ?)').run(id);
  await audit({ actorType: 'MERCHANT', actorId: id, action: 'AVATAR_REMOVE', result: 'OK', ip: clientIp(req), details: { role: 'PROVIDER' } });
  res.json({ avatar_url: null });
});

// Panel del proveedor: su perfil (datos sensibles enmascarados). Exige X-Provider-Id + X-Provider-Token.
providerRouter.get('/me', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  // Fase de pruebas (sandbox): aún no hay SUNAT/RENIEC reales, igual que la verificación DEMO de los documentos,
  // el proveedor que completó su registro queda verificado. Con la verificación real activa, esto no corre.
  if (config.sandboxEnabled) {
    await db.prepare(
      "UPDATE provider_profiles SET kyc_status = 'APPROVED', approved_limit_cents = COALESCE(approved_limit_cents, 4500000) WHERE id = ? AND kyc_status = 'IN_REVIEW'"
    ).run(id);
  }
  await activateDueSettlementChange(id);
  const p = (await db.prepare(
    'SELECT id, legal_name, ruc, category, kyc_status, fee_bps, approved_limit_cents, settlement_bank, settlement_cci, settlement_pending_bank, settlement_pending_cci, settlement_pending_at, kyc_reject_reason, whatsapp, created_at FROM provider_profiles WHERE id = ?'
  ).get(id)) as Record<string, any> | undefined;
  if (!p) return res.status(404).json({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Proveedor no encontrado.' } });
  const mask = (v: unknown, keep: number) => (typeof v === 'string' && v.length > keep ? '•'.repeat(v.length - keep) + v.slice(-keep) : v ?? null);
  const av = (await db.prepare(AVATAR_TOKEN_SQL).get(id, id)) as { token: string | null } | undefined;
  res.json({
    id: p.id,
    avatar_url: avatarUrl(av?.token),
    business_name: p.legal_name,
    ruc_masked: mask(p.ruc, 3),
    category: p.category,
    kyc_status: p.kyc_status,
    kyc_reject_reason: p.kyc_status === 'REJECTED' ? p.kyc_reject_reason ?? null : null,
    fee_bps: p.fee_bps,
    approved_limit_cents: p.approved_limit_cents,
    settlement: p.settlement_cci ? { bank: p.settlement_bank, account_masked: mask(p.settlement_cci, 4) } : null,
    settlement_pending: p.settlement_pending_cci
      ? { bank: p.settlement_pending_bank, account_masked: mask(p.settlement_pending_cci, 4), effective_at: p.settlement_pending_at }
      : null,
    whatsapp_masked: mask(p.whatsapp, 3),
    created_at: p.created_at
  });
});

// Baja de cuenta del proveedor: primero qué la impide…
providerRouter.get('/account/closure-check', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const blockers = await providerClosureBlockers(id);
  res.json({ can_close: blockers.length === 0, blockers });
});

// …y luego el cierre, confirmado con el PIN.
providerRouter.post('/account/close', rateLimit({ name: 'provider-close', windowMs: 3_600_000, max: 5 }), async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  if (req.body?.confirm !== true) return res.status(422).json({ error: { code: 'CONFIRM_REQUIRED', message: 'Confirma que quieres cerrar tu cuenta.' } });
  const ip = typeof req.ip === 'string' ? req.ip : null;
  const pinCheck = await checkProviderPin(id, req.body?.pin, 'ACCOUNT_CLOSE', ip);
  if (!pinCheck.ok) return res.status(pinCheck.status).json({ error: { code: pinCheck.code, message: pinCheck.message } });
  const blockers = await providerClosureBlockers(id);
  if (blockers.length > 0) {
    await audit({ actorType: 'MERCHANT', actorId: id, action: 'ACCOUNT_CLOSE', result: 'DENIED', ip, details: { role: 'PROVIDER', blockers: blockers.map((b) => b.code) } });
    return res.status(409).json({ error: { code: 'ACCOUNT_HAS_OBLIGATIONS', message: 'Todavía no puedes cerrar tu cuenta.', blockers } });
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 200) || null : null;
  const closed = await closeProviderAccount(id, reason);
  await audit({ actorType: 'MERCHANT', actorId: id, action: 'ACCOUNT_CLOSE', result: 'OK', ip, details: { role: 'PROVIDER' } });
  res.json({ success: true, closed_at: closed?.closedAt ?? null });
});

// Reintento tras un rechazo: vuelve a «En revisión» para que operaciones lo evalúe de nuevo.
providerRouter.post('/kyc/retry', rateLimit({ name: 'provider-kyc-retry', windowMs: 3_600_000, max: 5 }), async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (!id) return res.status(401).json({ error: { code: 'PROVIDER_AUTH_REQUIRED', message: 'Inicia sesión para continuar.' } });
  const done = await db.prepare(
    "UPDATE provider_profiles SET kyc_status = 'IN_REVIEW', kyc_reject_reason = NULL, updated_at = utc_now_text() WHERE id = ? AND kyc_status = 'REJECTED'"
  ).run(id);
  if (!done.changes) return res.status(409).json({ error: { code: 'NOT_REJECTED', message: 'Tu verificación no está rechazada.' } });
  await audit({ actorType: 'MERCHANT', actorId: id, action: 'PROVIDER_KYC_RETRY', result: 'OK', ip: typeof req.ip === 'string' ? req.ip : null, details: { role: 'PROVIDER' } });
  res.json({ kyc_status: 'IN_REVIEW' });
});

// Cierra la sesión del proveedor (el token deja de valer en todos los dispositivos).
providerRouter.post('/logout', async (req, res) => {
  const id = await authProvider(req, res);
  if (id === undefined) return;
  if (id) await db.prepare('UPDATE provider_profiles SET access_token_hash = NULL, provider_token_expires_at = NULL WHERE id = ?').run(id);
  res.status(204).end();
});

// PRD 16: Activación definitiva
providerRouter.post('/activate', async (req, res) => {
  const providerId = await authProvider(req, res);
  if (providerId === undefined) return;

  // La activación NO aprueba el KYC: el estado solo pasa a APPROVED por la decisión de verificación.
  let kycStatus = 'IN_REVIEW';
  if (providerId) {
    const row = (await db.prepare('SELECT kyc_status FROM provider_profiles WHERE id = ?').get(providerId)) as { kyc_status: string | null } | undefined;
    kycStatus = row?.kyc_status ?? 'IN_REVIEW';
  } else if (!config.isProd) {
    kycStatus = 'APPROVED';
  }
  const verified = kycStatus === 'APPROVED';

  res.json({
    status: kycStatus,
    provider_verified: verified,
    fee_bps: config.feeBps,
    fee_pct: config.feeBps / 100,
    message: '¡Tu cuenta de Proveedor está lista! Ya puedes generar enlaces de cobro y emitir facturas.'
  });
});

// PRD 04: Proveedores recomendados para comercios
// PRD 04: Proveedores recomendados para comercios. Antes era una lista escrita a mano con empresas reales
// (p. ej. Alicorp "Oficial") que no tenían convenio con Kuota: ahora salen solo de los proveedores registrados.
providerRouter.get('/recommended', async (_req, res) => {
  const rows = (await db.prepare(`
    SELECT pp.id, pp.legal_name AS name, pp.category, pp.approved_limit_cents, pl.city, pl.district,
           (${AVATAR_TOKEN_SQL.replace(/\?/g, 'pp.id')}) AS avatar_token
    FROM provider_profiles pp
    LEFT JOIN provider_locations pl ON pl.provider_id = pp.id AND pl.is_primary = 1
    WHERE pp.kyc_status = 'APPROVED'
    ORDER BY pp.created_at ASC
    LIMIT 3
  `).all()) as any[];
  res.json(rows.map((p) => ({
    id: p.id,
    name: p.name || 'Proveedor Kuota',
    category: p.category || 'General',
    badge: 'Verificado',
    max_credit_cents: p.approved_limit_cents || 140000,
    zone: [p.district, p.city].filter(Boolean).join(', ') || 'Lima',
    rating: null,
    avatar_url: avatarUrl(p.avatar_token)
  })));
});

// P2P aKuotas: lista de proveedores afiliados desde la base de datos
providerRouter.get('/affiliated', async (_req, res) => {
  const rows = await db.prepare(`
    SELECT pp.id, pp.legal_name AS name, pp.category, pp.fee_bps,
           (${AVATAR_TOKEN_SQL.replace(/\?/g, 'pp.id')}) AS avatar_token,
           pp.approved_limit_cents AS max_order_cents,
           pl.address_line AS address, pl.district, pl.city,
           u.phone
    FROM provider_profiles pp
    LEFT JOIN provider_locations pl ON pl.provider_id = pp.id AND pl.is_primary = 1
    LEFT JOIN users u ON u.id = pp.user_id
    WHERE pp.kyc_status IN ('APPROVED', 'IN_REVIEW')
    ORDER BY pp.created_at ASC
  `).all() as any[];

  res.json(rows.map((p) => ({
    id: p.id,
    name: p.name || 'Proveedor Kuota',
    category: p.category || 'General',
    description: `Proveedor registrado en Kuota.`,
    badge: 'Verificado',
    address: p.address || p.district || 'Lima',
    district: p.district || 'Lima',
    zone: p.city || 'Lima',
    phone: p.phone || '',
    min_order_cents: 10000,
    max_order_cents: p.max_order_cents || 140000,
    rating: null,
    reviews: 0,
    avatar_url: avatarUrl(p.avatar_token)
  })));
});

const qrLimiter = rateLimit({ name: 'qr-resolve', windowMs: 60_000, max: 20, key: (req) => clientIp(req) });

// Resuelve un código QR escaneado al proveedor correspondiente.
// Sin auth (el emprendedor aún no tiene sesión cuando escanea), pero limitado a 20/min por IP.
// No devuelve teléfono: es PII y no lo necesita el flujo de compra.
providerRouter.get('/by-qr', qrLimiter, async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  if (!code) return res.status(400).json({ error: { code: 'QR_CODE_REQUIRED', message: 'Falta el código QR.' } });
  try {
    const p = await db.prepare(`
      SELECT pp.id, pp.legal_name AS name, pp.category, pp.fee_bps,
             (${AVATAR_TOKEN_SQL.replace(/\?/g, 'pp.id')}) AS avatar_token,
             pp.approved_limit_cents AS max_order_cents,
             pl.address_line AS address, pl.district, pl.city
      FROM provider_profiles pp
      LEFT JOIN provider_locations pl ON pl.provider_id = pp.id AND pl.is_primary = 1
      WHERE pp.qr_code = ? AND pp.kyc_status IN ('APPROVED', 'IN_REVIEW')
    `).get(code) as any;

    if (!p) return res.status(404).json({ error: { code: 'QR_NOT_FOUND', message: 'QR no reconocido o proveedor inactivo.' } });

    res.json({
      id: p.id,
      name: p.name || 'Proveedor Kuota',
      category: p.category || 'General',
      description: 'Proveedor registrado en Kuota.',
      badge: 'Verificado',
      address: p.address || p.district || 'Lima',
      district: p.district || 'Lima',
      zone: p.city || 'Lima',
      min_order_cents: 10000,
      max_order_cents: p.max_order_cents || 140000,
      rating: null,
      reviews: 0,
      avatar_url: avatarUrl(p.avatar_token)
    });
  } catch (err) {
    res.status(500).json({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'Error al resolver el QR.' } });
  }
});
