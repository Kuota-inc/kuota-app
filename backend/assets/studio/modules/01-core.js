  // ── Módulo 01: Core, Sesión HttpOnly, API, SSE, CSV, Modales y Verificación RUC ──
  const DEVICE_KEY = 'kuota.studio.device_id';
  const PAID_STATUSES = ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'];
  const VALID_VIEWS = new Set([
    'home',
    'products',
    'product_editor',
    'collections',
    'inventory',
    'orders',
    'refunds',
    'finances',
    'reconciliation',
    'customers',
    'marketing',
    'online_store',
    'mcp_agents',
    'sell_link',
    'settings'
  ]);

  const fmt = (c) =>
    'S/ ' +
    (Number(c || 0) / 100).toLocaleString('es-PE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const RING_CIRC = 50.265;
  function renderLetterLimitHtml(limitId, currentLen, maxLen) {
    const pct = Math.min(1, Math.max(0, currentLen / maxLen));
    const offset = (RING_CIRC * (1 - pct)).toFixed(2);
    const cls = currentLen > maxLen ? ' is-over' : pct >= 0.8 ? ' is-warn' : '';
    const rem = maxLen - currentLen;
    return (
      '<span class="letter-limit' + cls + '" id="' + esc(limitId) + '" aria-live="polite">' +
      '<span class="letter-count">' + (rem < 0 ? rem : currentLen + '/' + maxLen) + '</span>' +
      '<svg class="letter-ring" viewBox="0 0 20 20" aria-hidden="true">' +
      '<circle class="letter-ring-track" cx="10" cy="10" r="8" />' +
      '<circle class="letter-ring-fill" cx="10" cy="10" r="8" stroke-dasharray="' + RING_CIRC.toFixed(2) + '" stroke-dashoffset="' + offset + '" />' +
      '</svg></span>'
    );
  }

  function bindLetterLimit(inputId, limitId, maxLen) {
    const inp = document.getElementById(inputId);
    const wrap = document.getElementById(limitId);
    if (!inp || !wrap) return;
    const countEl = wrap.querySelector('.letter-count');
    const circle = wrap.querySelector('.letter-ring-fill');
    const update = () => {
      const len = (inp.value || '').length;
      const pct = Math.min(1, Math.max(0, len / maxLen));
      const rem = maxLen - len;
      if (countEl) countEl.textContent = rem < 0 ? String(rem) : len + '/' + maxLen;
      if (circle) circle.setAttribute('stroke-dashoffset', (RING_CIRC * (1 - pct)).toFixed(2));
      wrap.classList.toggle('is-over', len > maxLen);
      wrap.classList.toggle('is-warn', len <= maxLen && pct >= 0.8);
    };
    inp.addEventListener('input', update);
    update();
  }

  function mountOdometer(el, finalText) {
    if (!el) return;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      el.textContent = finalText;
      return;
    }
    const chars = Array.from(String(finalText));
    const digitIndices = [];
    let html = '<span class="odo-wrap" aria-label="' + esc(finalText) + '">';
    chars.forEach((ch, idx) => {
      if (/[0-9]/.test(ch)) {
        digitIndices.push({ idx, digit: Number(ch) });
        html +=
          '<span class="odo-slot" aria-hidden="true">' +
          '<span class="odo-strip odo-d-0" data-odo-target="' + ch + '">' +
          '<span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span>' +
          '</span></span>';
      } else {
        html += '<span class="odo-static" aria-hidden="true">' + esc(ch) + '</span>';
      }
    });
    html += '</span>';
    el.innerHTML = html;
    const strips = el.querySelectorAll('.odo-strip[data-odo-target]');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        strips.forEach((strip, i) => {
          const target = strip.getAttribute('data-odo-target') || '0';
          setTimeout(() => {
            strip.classList.remove('odo-d-0');
            strip.classList.add('odo-d-' + target);
          }, i * 32);
        });
      });
    });
  }

  /** Sanitiza HTML enriquecido en el cliente usando DOMParser antes de hidratar contenteditable. */
  function sanitizeRichClient(rawHtml) {
    if (!rawHtml || typeof rawHtml !== 'string') return '';
    try {
      const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
      const allowed = new Set(['B', 'STRONG', 'I', 'EM', 'S', 'STRIKE', 'U', 'P', 'BR', 'DIV', 'SPAN', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'A']);
      const walk = (node) => {
        const children = Array.from(node.childNodes);
        for (const child of children) {
          if (child.nodeType === Node.ELEMENT_NODE) {
            const tag = child.tagName;
            if (!allowed.has(tag)) {
              if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH'].includes(tag)) {
                child.remove();
              } else {
                walk(child);
                while (child.firstChild) node.insertBefore(child.firstChild, child);
                child.remove();
              }
              continue;
            }
            const attrs = Array.from(child.attributes);
            for (const a of attrs) {
              const name = a.name.toLowerCase();
              if (tag === 'A' && name === 'href' && /^https?:\/\//i.test(a.value.trim())) {
                child.setAttribute('target', '_blank');
                child.setAttribute('rel', 'noopener noreferrer');
              } else if (name === 'style') {
                const m = a.value.match(/text-align\s*:\s*(left|center|right)/i);
                if (m) child.setAttribute('style', 'text-align:' + m[1].toLowerCase());
                else child.removeAttribute('style');
              } else if (!(tag === 'A' && (name === 'target' || name === 'rel'))) {
                child.removeAttribute(a.name);
              }
            }
            walk(child);
          } else if (child.nodeType === Node.COMMENT_NODE) {
            child.remove();
          }
        }
      };
      walk(doc.body);
      return doc.body.innerHTML;
    } catch {
      return esc(rawHtml);
    }
  }

  /** Parser CSV RFC-4180 (soporta comas o punto y coma y campos entrecomillados). */
  function parseCsvText(rawText) {
    const text = String(rawText || '').replace(/^\uFEFF/, '');
    const firstLine = text.split(/\r?\n/)[0] || '';
    const semiCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const delim = semiCount > commaCount ? ';' : ',';
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(field.trim());
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field.trim());
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    row.push(field.trim());
    if (row.some((c) => c !== '')) rows.push(row);
    return rows;
  }

  /** Exportación CSV segura (BOM UTF-8 + protección CWE-1236 contra fórmulas en Excel). */
  function downloadCsvFile(filename, headers, rows) {
    const safeCell = (v) => {
      const raw = String(v ?? '');
      const clean = /^[\s]*[=+\-@\t\r]/.test(raw) ? "'" + raw : raw;
      return '"' + clean.replace(/"/g, '""') + '"';
    };
    const lines = [headers.map(safeCell).join(','), ...rows.map((r) => r.map(safeCell).join(','))];
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function getDeviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id || !/^studio-[A-Za-z0-9_-]{10,56}$/.test(id)) {
      id = 'studio-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  // Sesión de Studio: las credenciales reales viven en cookies HttpOnly; SameSite=Strict del navegador.
  // En memoria solo guardamos metadata no sensible (merchant_id y nombre de negocio).
  const SESSION_HINT_KEY = 'kuota.studio.has_session';

  function getSession() {
    return state.session && state.session.merchant_id ? state.session : null;
  }

  function hasStoredSessionHint() {
    try {
      return localStorage.getItem(SESSION_HINT_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setSessionMeta(meta) {
    state.session = meta && meta.merchant_id ? { merchant_id: meta.merchant_id, business_name: meta.business_name || null } : null;
    try {
      if (state.session) localStorage.setItem(SESSION_HINT_KEY, '1');
      else localStorage.removeItem(SESSION_HINT_KEY);
    } catch {
      /* storage bloqueado */
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
  }

  // Single-flight refresh token rotation usando la cookie HttpOnly kuota_st_rt.
  let refreshPromise = null;
  async function refreshSessionToken() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const res = await fetch('/api/v1/auth/token/refresh', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-Device-Id': getDeviceId(),
            'X-Kuota-Client': 'studio'
          },
          body: '{}'
        });
        if (!res.ok) return false;
        const data = await res.json().catch(() => null);
        if (!data || !data.identity_token) return false;
        if (data.merchant_id) {
          setSessionMeta({ merchant_id: data.merchant_id, business_name: state.session?.business_name || null });
        }
        return true;
      } catch {
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function expireSession(message) {
    stopSyncStream();
    setSessionMeta(null);
    state.storeData = null;
    state.dirty = false;
    state.mobileMenuOpen = false;
    render();
    if (message) showToast(message);
  }

  async function api(path, opts = {}, isRetry = false) {
    const headers = {
      'X-Device-Id': getDeviceId(),
      'X-Kuota-Client': 'studio',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {})
    };
    const res = await fetch('/api/v1' + path, { ...opts, credentials: 'same-origin', headers });
    const data = res.status === 204 ? null : await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = data && data.error && data.error.code;
      const canRefresh =
        res.status === 401 &&
        !isRetry &&
        path !== '/auth/sessions' &&
        path !== '/auth/token/refresh' &&
        path !== '/auth/me' &&
        code !== 'PIN_INVALID';
      if (canRefresh) {
        const refreshed = await refreshSessionToken();
        if (refreshed) return api(path, opts, true);
        expireSession('Tu sesión venció. Inicia sesión nuevamente.');
      }
      const err = new Error((data && data.error && data.error.message) || 'Error HTTP ' + res.status);
      err.status = res.status;
      err.code = code || null;
      err.data = data;
      throw err;
    }
    return data;
  }

  // Modal accesible in-app (reemplaza prompt() / confirm())
  let modalCleanup = null;
  function closeModal() {
    const host = document.getElementById('modalHost');
    if (host) host.innerHTML = '';
    if (modalCleanup) {
      modalCleanup();
      modalCleanup = null;
    }
  }

  function openModal(opts) {
    closeModal();
    const host = document.getElementById('modalHost');
    if (!host) return;
    host.innerHTML =
      '<div class="modal-backdrop" id="modalBackdrop" role="presentation">' +
      '<div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="modalTitle">' +
      '<h2 class="modal-title" id="modalTitle">' + esc(opts.title || '') + '</h2>' +
      (opts.desc ? '<p class="modal-desc">' + esc(opts.desc) + '</p>' : '') +
      '<div id="modalBody">' + (opts.bodyHtml || '') + '</div>' +
      '<div class="modal-foot" id="modalFoot"></div>' +
      '</div></div>';

    const foot = document.getElementById('modalFoot');
    const buttons = opts.buttons || [{ label: 'Cerrar', cls: 'btn btn-outline', onClick: closeModal }];
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = b.cls || 'btn btn-outline';
      btn.textContent = b.label;
      if (b.id) btn.id = b.id;
      if (b.disabled) btn.disabled = true;
      btn.addEventListener('click', () => b.onClick && b.onClick(btn));
      foot.appendChild(btn);
    });

    const onKey = (e) => {
      if (e.key === 'Escape') {
        closeModal();
        if (opts.onCancel) opts.onCancel();
      }
    };
    const onBg = (e) => {
      if (e.target && e.target.id === 'modalBackdrop') {
        closeModal();
        if (opts.onCancel) opts.onCancel();
      }
    };
    document.addEventListener('keydown', onKey);
    const bg = document.getElementById('modalBackdrop');
    if (bg) bg.addEventListener('click', onBg);
    modalCleanup = () => {
      document.removeEventListener('keydown', onKey);
    };
    const firstInput = host.querySelector('input, textarea, select, button');
    if (firstInput) firstInput.focus();
  }

  function confirmModal(title, desc, confirmLabel = 'Confirmar', danger = false) {
    return new Promise((resolve) => {
      openModal({
        title,
        desc,
        onCancel: () => resolve(false),
        buttons: [
          { label: 'Cancelar', cls: 'btn btn-outline', onClick: () => { closeModal(); resolve(false); } },
          { label: confirmLabel, cls: danger ? 'btn btn-danger' : 'btn btn-primary', onClick: () => { closeModal(); resolve(true); } }
        ]
      });
    });
  }

  function promptModal(title, desc, label, placeholder, defaultVal = '', inputType = 'text') {
    return new Promise((resolve) => {
      openModal({
        title,
        desc,
        bodyHtml:
          '<div class="field field-last"><label for="modalPromptInput">' + esc(label) + '</label>' +
          '<input class="input" id="modalPromptInput" type="' + esc(inputType) + '" placeholder="' + esc(placeholder || '') + '" value="' + esc(defaultVal) + '" /></div>',
        onCancel: () => resolve(null),
        buttons: [
          { label: 'Cancelar', cls: 'btn btn-outline', onClick: () => { closeModal(); resolve(null); } },
          {
            label: 'Aceptar',
            cls: 'btn btn-primary',
            onClick: () => {
              const val = (document.getElementById('modalPromptInput')?.value || '').trim();
              closeModal();
              resolve(val || null);
            }
          }
        ]
      });
      const inp = document.getElementById('modalPromptInput');
      if (inp) {
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const val = inp.value.trim();
            closeModal();
            resolve(val || null);
          }
        });
      }
    });
  }

  // Modal de verificación de RUC integrado en Kuota Studio (SUNAT lookup + formalización)
  function openRucVerificationModal() {
    let lookedUpRuc = null;
    openModal({
      title: 'Verifica tu RUC con SUNAT',
      desc: 'Valida tu RUC 10 o 20 directamente desde Kuota Studio para publicar tu tienda web, cobrar con 360 Pay y emitir boletas electrónicas automáticas.',
      bodyHtml:
        '<div class="field">' +
        '<label for="rucLookupInput">Número de RUC (11 dígitos)</label>' +
        '<div class="row-nowrap">' +
        '<input class="input" id="rucLookupInput" inputmode="numeric" maxlength="11" placeholder="10XXXXXXXXX o 20XXXXXXXXX" />' +
        '<button type="button" class="btn btn-outline btn-sm" id="btnLookupRuc">Consultar SUNAT</button>' +
        '</div></div>' +
        '<div id="rucLookupResult"></div>',
      buttons: [
        { label: 'Cancelar', cls: 'btn btn-outline', onClick: closeModal },
        {
          id: 'btnConfirmRucSave',
          label: 'Confirmar y formalizar',
          cls: 'btn btn-primary',
          disabled: true,
          onClick: async (btn) => {
            if (!lookedUpRuc) return;
            btn.disabled = true;
            btn.textContent = 'Validando…';
            try {
              const res = await api('/merchants/me/ruc', {
                method: 'POST',
                body: JSON.stringify({ ruc: lookedUpRuc })
              });
              closeModal();
              if (res && res.ruc_verified) {
                showToast('RUC verificado. Ya puedes publicar tu tienda online.');
              } else {
                showToast((res && res.message) || 'RUC enviado a revisión KYB. Te avisaremos al aprobarse.');
              }
              await loadStudioData();
            } catch (ex) {
              showToast(ex.message || 'No se pudo registrar el RUC.');
              btn.disabled = false;
              btn.textContent = 'Confirmar y formalizar';
            }
          }
        }
      ]
    });

    const inp = document.getElementById('rucLookupInput');
    const lookupBtn = document.getElementById('btnLookupRuc');
    const resBox = document.getElementById('rucLookupResult');
    if (inp) {
      inp.addEventListener('input', () => {
        inp.value = inp.value.replace(/\D/g, '').slice(0, 11);
        lookedUpRuc = null;
        const confirmBtn = document.getElementById('btnConfirmRucSave');
        if (confirmBtn) confirmBtn.disabled = true;
      });
    }
    if (lookupBtn) {
      lookupBtn.addEventListener('click', async () => {
        const ruc = (inp?.value || '').replace(/\D/g, '');
        if (ruc.length !== 11) {
          showToast('El RUC debe tener 11 dígitos.');
          inp?.focus();
          return;
        }
        lookupBtn.disabled = true;
        lookupBtn.textContent = 'Consultando…';
        if (resBox) resBox.innerHTML = '';
        try {
          const info = await api('/merchants/me/ruc/lookup/' + encodeURIComponent(ruc));
          lookedUpRuc = info.ruc || ruc;
          if (resBox) {
            resBox.innerHTML =
              '<div class="ruc-result-box"><strong>' + esc(info.razon_social || 'RUC encontrado') + '</strong>' +
              (info.direccion ? '<div>' + esc(info.direccion) + '</div>' : '') +
              '</div>';
          }
          const confirmBtn = document.getElementById('btnConfirmRucSave');
          if (confirmBtn) confirmBtn.disabled = false;
        } catch (ex) {
          if (resBox) resBox.innerHTML = '<div class="auth-err">' + esc(ex.message || 'No se encontró ese RUC en SUNAT.') + '</div>';
        } finally {
          lookupBtn.disabled = false;
          lookupBtn.textContent = 'Consultar SUNAT';
        }
      });
    }
  }

  // Estado global de Studio
  const state = {
    session: null,
    booting: true,
    view: 'home',
    catalogOpen: true,
    simpleMode: localStorage.getItem('kuota.studio.simple_mode') !== '0',
    mobileMenuOpen: false,
    loading: false,
    dirty: false,
    storeData: null,
    orders: [],
    ordersTotal: 0,
    ordersLimit: 25,
    ordersOffset: 0,
    ordersHasMore: false,
    orderSearch: '',
    orderStatusFilter: 'ALL',
    orderChannelFilter: 'ALL',
    refunds: [],
    analytics: null,
    analyticsDays: 30,
    paymentLinks: null,
    lastCreatedLink: null,
    mcpData: null,
    recData: null,
    customersData: null,
    billingData: null,
    lastCreatedMcpToken: null,
    editingProduct: null,
    draftPhotos: [],
    draftTags: [],
    draftCollections: [],
    draftSections: [],
    dirtyInventory: {},
    previewMode: 'desktop',
    previewBump: Date.now(),
    prodDensity: 'cozy',
    syncLive: false
  };

  function parseHash() {
    const raw = (window.location.hash || '').replace(/^#\/?/, '').trim();
    if (!raw) return { view: 'home', productId: null };
    if (raw === 'product/new') return { view: 'product_editor', productId: 'new' };
    if (raw.startsWith('product/')) {
      return { view: 'product_editor', productId: decodeURIComponent(raw.slice(8)) };
    }
    return { view: VALID_VIEWS.has(raw) ? raw : 'home', productId: null };
  }

  function setHash(view, productId = null) {
    const next =
      view === 'product_editor'
        ? productId
          ? '#product/' + encodeURIComponent(productId)
          : '#product/new'
        : '#' + view;
    if (window.location.hash !== next) {
      history.pushState(null, '', next);
    }
  }

  async function navigateTo(nextView, product = null) {
    if (state.dirty) {
      const ok = await confirmModal(
        'Tienes cambios sin guardar',
        'Si cambias de sección ahora, perderás las ediciones que no hayas guardado.',
        'Salir sin guardar',
        true
      );
      if (!ok) return;
      state.dirty = false;
    }
    state.mobileMenuOpen = false;
    if (nextView === 'product_editor') {
      openProductEditor(product, true);
      return;
    }
    state.view = VALID_VIEWS.has(nextView) ? nextView : 'home';
    if (state.view === 'online_store') {
      state.draftSections = JSON.parse(JSON.stringify(state.storeData?.store?.custom_sections || []));
    }
    setHash(state.view);
    render();
    if (state.view === 'finances' && !state.analytics) void loadAnalytics(state.analyticsDays);
    if (state.view === 'sell_link' && !state.paymentLinks) void loadPaymentLinksOverview();
    if (state.view === 'customers' && !state.customersData) void loadCustomers();
    if (state.view === 'settings' && !state.billingData) void loadBilling();
  }

  let syncAbort = null;
  let syncTimer = null;
  let syncPollTimer = null;
  let syncPollEtag = '';
  let syncBackoff = 1500;
  let syncLastVer = 0;

  function stopSyncStream() {
    clearTimeout(syncTimer);
    syncTimer = null;
    clearTimeout(syncPollTimer);
    syncPollTimer = null;
    if (syncAbort) {
      syncAbort.abort();
      syncAbort = null;
    }
    state.syncLive = false;
  }

  async function pollSyncStateOnce(intervalMs = 5000, retrySseAfter = 6) {
    if (!getSession() || document.hidden) return;
    try {
      const headers = { 'X-Device-Id': getDeviceId(), 'X-Kuota-Client': 'studio' };
      if (syncPollEtag) headers['If-None-Match'] = syncPollEtag;
      const res = await fetch('/api/v1/merchants/me/sync/state', {
        method: 'GET',
        credentials: 'same-origin',
        headers
      });
      if (res.status === 401 || res.status === 403) {
        const ok = await refreshSessionToken();
        if (!ok) {
          expireSession('Tu sesión venció o fue cerrada desde otro dispositivo.');
          return;
        }
      } else if (res.status === 304) {
        state.syncLive = true;
        updateSyncDot();
      } else if (res.ok) {
        const et = res.headers.get('ETag');
        if (et) syncPollEtag = et;
        const p = await res.json().catch(() => null);
        state.syncLive = true;
        updateSyncDot();
        const sv = Number((p && p.version) || 0);
        if (syncLastVer > 0 && sv > syncLastVer) refreshSilent('Sincronizado con tu app Kuota');
        syncLastVer = Math.max(syncLastVer, sv);
      }
    } catch {
      /* noop */
    }
    if (!getSession() || document.hidden) return;
    if (retrySseAfter <= 1) {
      syncPollTimer = setTimeout(() => void startSyncStream(false), intervalMs);
    } else {
      syncPollTimer = setTimeout(() => void pollSyncStateOnce(intervalMs, retrySseAfter - 1), intervalMs);
    }
  }

  function updateSyncDot() {
    const el = document.getElementById('syncStatusPill');
    if (!el) return;
    el.innerHTML =
      '<span class="sync-dot ' +
      (state.syncLive ? '' : 'wait') +
      '"></span>' +
      (state.syncLive ? 'Sincronizado en tiempo real' : 'Conectando sincronización…');
  }

  async function fetchOrdersPage() {
    const params = new URLSearchParams();
    params.set('limit', String(state.ordersLimit));
    params.set('offset', String(state.ordersOffset));
    if (state.orderStatusFilter !== 'ALL') params.set('status', state.orderStatusFilter);
    if (state.orderChannelFilter !== 'ALL') params.set('channel', state.orderChannelFilter);
    if (state.orderSearch.trim()) params.set('q', state.orderSearch.trim());
    const ordRes = await api('/store/me/orders?' + params.toString());
    state.orders = Array.isArray(ordRes && ordRes.items) ? ordRes.items : [];
    state.ordersTotal = Number(ordRes && ordRes.total !== undefined ? ordRes.total : state.orders.length);
    state.ordersHasMore = Boolean(ordRes && ordRes.has_more);
    return ordRes;
  }

  async function loadAnalytics(days = 30) {
    state.analyticsDays = days;
    try {
      state.analytics = await api('/store/me/analytics?days=' + encodeURIComponent(String(days)));
      if (state.view === 'finances') render();
    } catch {
      /* noop */
    }
  }

  async function loadPaymentLinksOverview() {
    try {
      state.paymentLinks = await api('/payment-links/overview');
      if (state.view === 'sell_link') render();
    } catch {
      /* noop */
    }
  }

  async function loadCustomers() {
    try {
      state.customersData = await api('/merchants/me/customers');
      if (state.view === 'customers') render();
    } catch {
      /* noop */
    }
  }

  async function loadBilling() {
    try {
      state.billingData = await api('/merchants/me/billing');
      if (state.view === 'settings') render();
    } catch {
      /* noop */
    }
  }

  async function refreshSilent(reasonMsg) {
    if (!getSession()) return;
    try {
      const [storeRes, ordRes, refRes, mcpRes, recRes] = await Promise.all([
        api('/store/me'),
        fetchOrdersPage().catch(() => null),
        api('/store/me/refunds').catch(() => ({ items: [] })),
        api('/store/me/mcp-connectors').catch(() => null),
        api('/merchants/me/reconciliation/overview').catch(() => null)
      ]);
      state.storeData = storeRes;
      if (ordRes) {
        state.orders = Array.isArray(ordRes.items) ? ordRes.items : [];
        state.ordersTotal = Number(ordRes.total ?? state.orders.length);
        state.ordersHasMore = Boolean(ordRes.has_more);
      }
      state.refunds = Array.isArray(refRes && refRes.items) ? refRes.items : [];
      if (mcpRes) state.mcpData = mcpRes;
      if (recRes) state.recData = recRes;
      state.previewBump = Date.now();
      const editingViews = ['product_editor', 'online_store', 'settings', 'marketing', 'reconciliation', 'inventory'];
      if (!editingViews.includes(state.view) && !state.dirty) {
        render();
      } else {
        updateSyncDot();
      }
      if (reasonMsg) showToast(reasonMsg);
    } catch {
      /* noop */
    }
  }

  async function startSyncStream(afterRefresh = false) {
    if (!getSession()) {
      stopSyncStream();
      return;
    }
    if (document.hidden) return;
    stopSyncStream();
    const ac = new AbortController();
    syncAbort = ac;
    let shouldReconnect = true;
    try {
      const res = await fetch('/api/v1/merchants/me/sync/stream', {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          Accept: 'text/event-stream',
          'X-Device-Id': getDeviceId(),
          'X-Kuota-Client': 'studio'
        },
        signal: ac.signal
      });
      if (res.status === 401 || res.status === 403) {
        shouldReconnect = false;
        if (!afterRefresh) {
          const ok = await refreshSessionToken();
          if (ok) {
            syncAbort = null;
            void startSyncStream(true);
            return;
          }
        }
        expireSession('Tu sesión venció o fue cerrada desde otro dispositivo.');
        return;
      }
      if (res.status === 429) {
        shouldReconnect = false;
        return;
      }
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}));
        const pollMs = Math.max(3000, Math.min(15000, Number(body && body.poll_interval_ms) || 5000));
        shouldReconnect = false;
        syncAbort = null;
        state.syncLive = true;
        updateSyncDot();
        syncPollTimer = setTimeout(() => void pollSyncStateOnce(pollMs, 6), pollMs);
        return;
      }
      if (!res.ok || !res.body) throw new Error('SSE ' + res.status);
      syncBackoff = 1500;
      state.syncLive = true;
      updateSyncDot();

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let evName = 'message';
      while (!ac.signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line) {
            evName = 'message';
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            evName = line.slice(6).trim();
            continue;
          }
          if (line.startsWith('data:')) {
            try {
              const p = JSON.parse(line.slice(5).trim());
              if (evName === 'connected') {
                const sv = Number((p && p.version) || 0);
                if (syncLastVer > 0 && sv > syncLastVer) refreshSilent('Sincronizado con tu app Kuota');
                syncLastVer = Math.max(syncLastVer, sv);
              } else if (evName === 'sync') {
                syncLastVer = Math.max(syncLastVer, Number((p && p.version) || 0));
                if (!p || p.source !== 'studio') {
                  const msg =
                    p && p.topic === 'orders'
                      ? 'Nuevo movimiento de pedido en vivo'
                      : p && p.topic === 'refunds'
                        ? 'Nueva solicitud o actualización de devolución'
                        : p && p.topic === 'sales'
                          ? 'Nueva venta registrada en tu app'
                          : 'Cambio sincronizado desde tu app móvil';
                  refreshSilent(msg);
                }
              }
            } catch {
              /* noop */
            }
          }
        }
      }
    } catch {
      if (ac.signal.aborted) return;
    } finally {
      if (syncAbort === ac) {
        syncAbort = null;
        state.syncLive = false;
        updateSyncDot();
        if (shouldReconnect && !document.hidden && getSession()) {
          const w = syncBackoff;
          syncBackoff = Math.min(20000, Math.round(syncBackoff * 1.6));
          syncTimer = setTimeout(() => startSyncStream(false), w);
        }
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopSyncStream();
    else if (getSession()) {
      syncBackoff = 1500;
      void startSyncStream(false);
    }
  });

  window.addEventListener('popstate', () => {
    if (!getSession()) return;
    const h = parseHash();
    state.dirty = false;
    state.mobileMenuOpen = false;
    if (h.view === 'product_editor') {
      const found =
        h.productId && h.productId !== 'new'
          ? (state.storeData?.catalog || []).find((x) => x.product_id === h.productId) || null
          : null;
      openProductEditor(found, false);
    } else {
      state.view = h.view;
      if (state.view === 'online_store') {
        state.draftSections = JSON.parse(JSON.stringify(state.storeData?.store?.custom_sections || []));
      }
      render();
    }
  });

  async function loadStudioData() {
    state.loading = true;
    render();
    try {
      const [storeRes, ordRes, refRes, mcpRes, recRes, analyticsRes, linksRes, custRes, billRes] = await Promise.all([
        api('/store/me'),
        fetchOrdersPage().catch(() => null),
        api('/store/me/refunds').catch(() => ({ items: [] })),
        api('/store/me/mcp-connectors').catch(() => null),
        api('/merchants/me/reconciliation/overview').catch(() => null),
        api('/store/me/analytics?days=' + state.analyticsDays).catch(() => null),
        api('/payment-links/overview').catch(() => null),
        api('/merchants/me/customers').catch(() => null),
        api('/merchants/me/billing').catch(() => null)
      ]);
      state.storeData = storeRes;
      state.draftSections = JSON.parse(JSON.stringify(storeRes?.store?.custom_sections || []));
      state.dirtyInventory = {};
      if (ordRes) {
        state.orders = Array.isArray(ordRes.items) ? ordRes.items : [];
        state.ordersTotal = Number(ordRes.total ?? state.orders.length);
        state.ordersHasMore = Boolean(ordRes.has_more);
      }
      state.refunds = Array.isArray(refRes && refRes.items) ? refRes.items : [];
      state.mcpData = mcpRes;
      state.recData = recRes;
      if (analyticsRes) state.analytics = analyticsRes;
      if (linksRes) state.paymentLinks = linksRes;
      if (custRes) state.customersData = custRes;
      if (billRes) state.billingData = billRes;
      const h = parseHash();
      if (h.view === 'product_editor') {
        const found =
          h.productId && h.productId !== 'new'
            ? (storeRes.catalog || []).find((x) => x.product_id === h.productId) || null
            : null;
        state.editingProduct = found;
        state.draftPhotos = found && Array.isArray(found.photos) ? [...found.photos] : [];
        state.draftTags = found && Array.isArray(found.tags) ? [...found.tags] : [];
        state.draftCollections = found && Array.isArray(found.collections) ? [...found.collections] : [];
        state.view = 'product_editor';
      } else {
        state.view = h.view;
      }
      if (!syncAbort && !syncTimer) void startSyncStream(false);
    } catch (e) {
      showToast(e.message);
    } finally {
      state.loading = false;
      render();
    }
  }

  function renderRucBanner(sd) {
    if (!sd || sd.is_formal) return '';
    return (
      '<div class="info-banner info-banner-warn" role="status">' +
      '<div class="row-between btn-full">' +
      '<div><strong>Requiere RUC verificado:</strong> Valida tu RUC con SUNAT para publicar tu tienda web, editar su diseño y cobrar con 360 Pay + boleta automática.</div>' +
      '<button type="button" class="btn btn-primary btn-sm" data-open-ruc="1">Verificar RUC ahora →</button>' +
      '</div></div>'
    );
  }
