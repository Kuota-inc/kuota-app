/* Kuota Storefront Pública (/t/:slug) · SPA ligero estático con CSP estricta (sin unsafe-inline) */
'use strict';

(function () {
  const dataEl = document.getElementById('kuota-store-data');
  if (!dataEl) return;
  let DATA;
  try {
    DATA = JSON.parse(dataEl.textContent || '{}');
  } catch {
    return;
  }

  const PRODUCTS = Array.isArray(DATA.products) ? DATA.products : [];
  const ALL_DIRECT = Array.isArray(DATA.directProducts) ? DATA.directProducts : PRODUCTS;
  const COLLECTIONS = Array.isArray(DATA.collections) ? DATA.collections : [];
  const DELIVERY = Array.isArray(DATA.delivery) ? DATA.delivery : [];
  const SLUG = String(DATA.slug || '');
  const SANDBOX = Boolean(DATA.sandbox);
  let customSections = Array.isArray(DATA.customSections) ? DATA.customSections : [];

  const cart = {};
  const selectedVariants = {};
  let activeCat = 'Todas';
  let activeCol = 'ALL';
  let query = '';
  const params = new URLSearchParams(window.location.search);
  let activeOrderId = params.get('order') || '';
  const directProductParam = params.get('p') || '';
  let pollTimer = null;

  const fmt = (c) => 'S/ ' + (Number(c || 0) / 100).toFixed(2);
  const escH = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  function closeModals() {
    clearTimeout(pollTimer);
    pollTimer = null;
    document.querySelectorAll('.modal-bg').forEach((m) => m.classList.remove('open'));
  }

  function getVariantSummary(pid) {
    const chosen = selectedVariants[pid];
    if (!chosen || typeof chosen !== 'object') return '';
    return Object.entries(chosen)
      .filter(([, val]) => Boolean(val))
      .map(([k, v]) => k + ': ' + v)
      .join(' · ');
  }

  function renderCustomSections(list) {
    const host = document.getElementById('customSectionsHost');
    if (!host) return;
    const rows = Array.isArray(list) ? list : [];
    if (!rows.length) {
      host.innerHTML = '';
      host.classList.add('hidden');
      return;
    }
    host.classList.remove('hidden');
    host.innerHTML = rows
      .map((sec) => {
        const items = Array.isArray(sec.items) ? sec.items : [];
        if (sec.kind === 'FAQ' && items.length) {
          return (
            '<section class="csec">' +
            '<h2 class="csec-title">' + escH(sec.title || 'Preguntas frecuentes') + '</h2>' +
            (sec.body ? '<p class="csec-body">' + escH(sec.body) + '</p>' : '') +
            '<div class="csec-faq">' +
            items
              .map(
                (it) =>
                  '<details><summary>' + escH(it.title || 'Pregunta') + '</summary>' +
                  '<p>' + escH(it.text || '') + '</p></details>'
              )
              .join('') +
            '</div></section>'
          );
        }
        if ((sec.kind === 'BENEFITS' || sec.kind === 'TESTIMONIALS') && items.length) {
          return (
            '<section class="csec">' +
            '<h2 class="csec-title">' + escH(sec.title || (sec.kind === 'TESTIMONIALS' ? 'Opiniones de clientes' : '¿Por qué comprar aquí?')) + '</h2>' +
            (sec.body ? '<p class="csec-body">' + escH(sec.body) + '</p>' : '') +
            '<div class="csec-grid">' +
            items
              .map(
                (it) =>
                  '<div class="csec-item">' +
                  (it.title ? '<div class="csec-item-t">' + escH(it.title) + '</div>' : '') +
                  (it.text ? '<p class="csec-item-p">' + escH(it.text) + '</p>' : '') +
                  '</div>'
              )
              .join('') +
            '</div></section>'
          );
        }
        return (
          '<section class="csec csec-banner">' +
          '<h2 class="csec-title">' + escH(sec.title || '') + '</h2>' +
          (sec.body ? '<p class="csec-body">' + escH(sec.body) + '</p>' : '') +
          '</section>'
        );
      })
      .join('');
  }

  function renderCollections() {
    const box = document.getElementById('colChips');
    if (!box) return;
    if (!COLLECTIONS.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    const items = [{ slug: 'ALL', name: 'Todas las colecciones' }, ...COLLECTIONS];
    box.innerHTML = items
      .map(
        (c) =>
          '<button type="button" class="chip ' + (c.slug === activeCol ? 'on' : '') + '" data-col="' + escH(c.slug) + '">' + escH(c.name) + '</button>'
      )
      .join('');
  }

  function renderCats() {
    const box = document.getElementById('catChips');
    if (!box) return;
    const cats = ['Todas', ...Array.from(new Set(PRODUCTS.map((p) => p.category || 'General')))];
    box.innerHTML = cats
      .map(
        (c) =>
          '<button type="button" class="chip ' + (c === activeCat ? 'on' : '') + '" data-cat="' + escH(c) + '">' + escH(c) + '</button>'
      )
      .join('');
  }

  function renderCatalog() {
    const q = query.trim().toLowerCase();
    const filtered = PRODUCTS.filter((p) => {
      if (activeCat !== 'Todas' && (p.category || 'General') !== activeCat) return false;
      if (activeCol !== 'ALL') {
        const cols = Array.isArray(p.collections) ? p.collections : [];
        const colObj = COLLECTIONS.find((c) => c.slug === activeCol);
        const colName = colObj ? String(colObj.name).toLowerCase() : '';
        if (!cols.some((x) => String(x).toLowerCase() === activeCol.toLowerCase() || (colName && String(x).toLowerCase() === colName))) {
          return false;
        }
      }
      if (q) {
        const hay = (p.name + ' ' + (p.description || '') + ' ' + (p.category || '') + ' ' + (p.tags || []).join(' ') + ' ' + (p.sku || '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const el = document.getElementById('catalog');
    if (!el) return;
    if (!filtered.length) {
      el.innerHTML = '<div class="card empty-card">No encontramos productos con ese filtro.</div>';
    } else {
      el.innerHTML = filtered
        .map((p) => {
          const qQty = cart[p.product_id] || 0;
          const out = p.available_stock !== null && p.available_stock <= 0;
          const stockTxt = p.available_stock === null ? 'Disponible' : out ? 'Agotado' : 'Stock: ' + p.available_stock;
          const hasSale = p.compare_at_price_cents && p.compare_at_price_cents > p.price_cents;
          const discPct = hasSale ? Math.round((1 - p.price_cents / p.compare_at_price_cents) * 100) : 0;
          const photo =
            p.photos && p.photos[0]
              ? '<img src="' + escH(p.photos[0]) + '" alt="' + escH(p.name) + '" loading="lazy" />'
              : escH(String(p.name || 'K').slice(0, 2).toUpperCase());
          const tagsHtml =
            p.tags && p.tags.length
              ? '<div class="ptags">' + p.tags.slice(0, 3).map((t) => '<span class="ptag">#' + escH(t) + '</span>').join('') + '</div>'
              : '';
          return (
            '<div class="card">' +
            '<div class="pimg" data-open="' + escH(p.product_id) + '">' + photo + (discPct > 0 ? '<span class="sale-badge">-' + discPct + '%</span>' : '') + '</div>' +
            '<div class="pbody"><div><div class="pcat">' + escH(p.category || 'General') + '</div>' +
            '<div class="pname" data-open="' + escH(p.product_id) + '">' + escH(p.name) + '</div>' +
            tagsHtml +
            '<div class="pstock ' + (out ? 'out' : '') + '">' + stockTxt + '</div></div>' +
            '<div class="row"><div class="price-wrap"><span class="price">' + fmt(p.price_cents) + '</span>' +
            (hasSale ? '<span class="price-old">' + fmt(p.compare_at_price_cents) + '</span>' : '') +
            '</div>' +
            (out
              ? '<button type="button" class="btn" disabled>Agotado</button>'
              : qQty > 0
                ? '<div class="qty-box"><button type="button" data-dec="' + escH(p.product_id) + '">−</button><span>' + qQty + '</span><button type="button" data-inc="' + escH(p.product_id) + '">+</button></div>'
                : '<button type="button" class="btn" data-inc="' + escH(p.product_id) + '">Agregar</button>') +
            '</div></div></div>'
          );
        })
        .join('');
    }

    let count = 0;
    let total = 0;
    for (const p of ALL_DIRECT) {
      const qty = cart[p.product_id] || 0;
      count += qty;
      total += qty * p.price_cents;
    }
    const cntEl = document.getElementById('cartCount');
    const totEl = document.getElementById('cartTotal');
    const barEl = document.getElementById('cartBar');
    if (cntEl) cntEl.textContent = String(count);
    if (totEl) totEl.textContent = fmt(total);
    if (barEl) barEl.classList.toggle('hidden', count <= 0);
  }

  function openProductW2(pid) {
    const p = ALL_DIRECT.find((x) => x.product_id === pid);
    if (!p) return;
    const out = p.available_stock !== null && p.available_stock <= 0;
    const photos = Array.isArray(p.photos) ? p.photos : [];
    const mainImg = photos[0] ? '<img id="w2MainImg" class="w2-main-img" src="' + escH(photos[0]) + '" alt="' + escH(p.name) + '" />' : '';
    const thumbs =
      photos.length > 1
        ? '<div class="thumbs">' +
          photos.map((u, idx) => '<img src="' + escH(u) + '" alt="Foto ' + (idx + 1) + '" class="' + (idx === 0 ? 'on' : '') + '" data-swap-img="' + escH(u) + '" />').join('') +
          '</div>'
        : '';
    const hasSale = p.compare_at_price_cents && p.compare_at_price_cents > p.price_cents;
    let variantsHtml = '';
    if (p.variants && p.variants.length) {
      if (!selectedVariants[p.product_id]) selectedVariants[p.product_id] = {};
      variantsHtml =
        '<div class="w2-meta">' +
        p.variants
          .map((v) => {
            const opts = Array.isArray(v.options) ? v.options : [];
            if (!opts.length) return '';
            if (!selectedVariants[p.product_id][v.name]) selectedVariants[p.product_id][v.name] = opts[0];
            const cur = selectedVariants[p.product_id][v.name];
            return (
              '<div style="margin-top:8px"><strong>' + escH(v.name) + ':</strong>' +
              '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">' +
              opts
                .map(
                  (opt) =>
                    '<button type="button" class="chip ' + (cur === opt ? 'on' : '') + '" data-variant-pick="' + escH(p.product_id) + '" data-variant-group="' + escH(v.name) + '" data-variant-val="' + escH(opt) + '">' + escH(opt) + '</button>'
                )
                .join('') +
              '</div></div>'
            );
          })
          .join('') +
        '</div>';
    }
    const tagsHtml =
      p.tags && p.tags.length
        ? '<div class="ptags my-8">' + p.tags.map((t) => '<span class="ptag">#' + escH(t) + '</span>').join('') + '</div>'
        : '';
    const metaSpecs = [
      p.sku ? 'SKU: ' + escH(p.sku) : '',
      p.weight_grams > 0 ? 'Peso: ' + (p.weight_unit === 'kg' ? (p.weight_grams / 1000).toFixed(2) + ' kg' : p.weight_grams + ' g') : ''
    ]
      .filter(Boolean)
      .join(' · ');
    const sanitizeRichDom = (rawHtml) => {
      try {
        const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
        const allowed = new Set(['B', 'STRONG', 'I', 'EM', 'S', 'STRIKE', 'U', 'P', 'BR', 'DIV', 'SPAN', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'A']);
        const walk = (node) => {
          Array.from(node.childNodes).forEach((ch) => {
            if (ch.nodeType === 1) {
              if (!allowed.has(ch.tagName)) {
                ch.replaceWith(...Array.from(ch.childNodes));
                return;
              }
              const href = ch.tagName === 'A' ? ch.getAttribute('href') || '' : '';
              Array.from(ch.attributes).forEach((a) => ch.removeAttribute(a.name));
              if (ch.tagName === 'A' && /^https?:\/\//i.test(href)) {
                ch.setAttribute('href', href);
                ch.setAttribute('target', '_blank');
                ch.setAttribute('rel', 'noopener noreferrer');
              }
              walk(ch);
            } else if (ch.nodeType !== 3) {
              ch.remove();
            }
          });
        };
        walk(doc.body);
        return doc.body.innerHTML;
      } catch {
        return escH(rawHtml || '');
      }
    };
    const descBlock = p.rich_description_html
      ? '<div class="w2-desc">' + sanitizeRichDom(p.rich_description_html) + '</div>'
      : '<p class="w2-desc">' + escH(p.description || 'Producto oficial con boleta electrónica automática.') + '</p>';

    const sheet = document.getElementById('productSheet');
    if (!sheet) return;
    sheet.innerHTML =
      '<div class="row"><h3>' + escH(p.name) + '</h3><button type="button" class="btn btn-ghost" data-close-modal="1">Cerrar</button></div>' +
      mainImg +
      thumbs +
      '<div class="price-wrap my-8"><span class="price price-lg">' + fmt(p.price_cents) + '</span>' +
      (hasSale ? '<span class="price-old price-old-lg">' + fmt(p.compare_at_price_cents) + '</span>' : '') +
      '<span class="w2-igv">IGV incluido</span></div>' +
      descBlock +
      variantsHtml +
      tagsHtml +
      (metaSpecs ? '<div class="w2-specs">' + metaSpecs + '</div>' : '') +
      '<p class="pstock ' + (out ? 'out' : '') + '">' + (p.available_stock === null ? 'Siempre disponible' : out ? 'Sin stock' : 'Stock disponible: ' + p.available_stock) + '</p>' +
      '<button type="button" class="btn btn-full btn-lg mt-10" ' + (out ? 'disabled' : 'data-add-modal="' + escH(p.product_id) + '"') + '>' + (out ? 'Agotado' : 'Agregar al carrito') + '</button>';
    document.getElementById('productModal')?.classList.add('open');
  }

  function renderCheckoutW3() {
    const sel = document.getElementById('deliverySelect');
    if (!sel) return;
    const methods = DELIVERY.length ? DELIVERY : [{ type: 'PICKUP', label: 'Recojo en tienda', fee_cents: 0, eta_text: '1-2 h' }];
    if (!sel.options.length) {
      sel.innerHTML = methods
        .map(
          (m) =>
            '<option value="' + escH(m.type) + '" data-fee="' + Number(m.fee_cents || 0) + '">' +
            escH(m.label) + ' · ' + (m.fee_cents ? fmt(m.fee_cents) : 'Gratis') + ' (' + escH(m.eta_text) + ')</option>'
        )
        .join('');
    }
    const chosenType = sel.value || methods[0].type;
    const chosen = methods.find((m) => m.type === chosenType) || methods[0];
    document.getElementById('addrWrap')?.classList.toggle('hidden', chosen.type === 'PICKUP');

    let sub = 0;
    const lines = [];
    for (const p of ALL_DIRECT) {
      const q = cart[p.product_id] || 0;
      if (!q) continue;
      sub += q * p.price_cents;
      const vLabel = getVariantSummary(p.product_id);
      lines.push('<div class="row checkout-line"><span>' + q + 'x ' + escH(p.name) + (vLabel ? ' (' + escH(vLabel) + ')' : '') + '</span><strong>' + fmt(q * p.price_cents) + '</strong></div>');
    }
    const ship = Number(chosen.fee_cents || 0);
    const itemsEl = document.getElementById('checkoutItems');
    if (itemsEl) itemsEl.innerHTML = lines.join('');
    const subEl = document.getElementById('sumSub');
    const shipEl = document.getElementById('sumShip');
    const totEl = document.getElementById('sumTotal');
    if (subEl) subEl.textContent = fmt(sub);
    if (shipEl) shipEl.textContent = ship ? fmt(ship) : 'Gratis';
    if (totEl) totEl.textContent = fmt(sub + ship);
  }

  async function loadOrderW4W5(orderId) {
    activeOrderId = orderId;
    const sheet = document.getElementById('orderSheet');
    let res;
    let data;
    try {
      res = await fetch('/api/v1/store/public/' + encodeURIComponent(SLUG) + '/orders/' + encodeURIComponent(orderId));
      data = await res.json().catch(() => ({}));
    } catch {
      if (sheet) {
        sheet.innerHTML =
          '<div class="row"><h3>No pudimos consultar tu pedido</h3><button type="button" class="btn btn-ghost" data-close-modal="1">Cerrar</button></div>' +
          '<p class="w2-desc">Verifica tu conexión a internet e inténtalo de nuevo.</p>';
      }
      document.getElementById('orderModal')?.classList.add('open');
      return;
    }
    if (!res.ok) {
      if (sheet) {
        sheet.innerHTML =
          '<div class="row"><h3>Pedido no encontrado</h3><button type="button" class="btn btn-ghost" data-close-modal="1">Cerrar</button></div>' +
          '<p class="w2-desc">' + escH((data && data.error && data.error.message) || 'No encontramos este pedido o el enlace venció.') + '</p>';
      }
      document.getElementById('orderModal')?.classList.add('open');
      return;
    }
    const o = data.order;
    const p = data.payment;
    const isPaid = ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(o.status);
    const isCancelled = ['CANCELLED', 'REJECTED', 'REFUNDED'].includes(o.status);

    let html = '<div class="row"><h3>Pedido ' + escH(o.id) + '</h3><button type="button" class="btn btn-ghost" data-close-modal="1">Cerrar</button></div>';
    if (!isPaid && !isCancelled && p) {
      html +=
        (SANDBOX ? '<span class="sbx-tag">Simulado · sandbox</span>' : '') +
        '<p class="w2-desc"><strong>Modo A · Apruébalo en tu banco:</strong> busca <strong>360pay</strong> en Pago de servicios de tu banco o Yapear Servicios e ingresa este código:</p>' +
        '<div class="pay-code">' + escH(p.payment_code) + '</div>' +
        '<div class="row pay-meta"><span>Monto: <strong>' + fmt(o.total_cents) + '</strong></span><span>Vence: ' +
        new Date(p.expires_at).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' }) +
        '</span></div>' +
        '<p class="pay-note">El estado cambia a «Pagado» automáticamente apenas 360 Pay confirme el pago.</p>' +
        '<div class="pay-actions">' +
        '<button type="button" class="btn btn-ghost btn-flex" data-copy-code="' + escH(p.payment_code) + '">Copiar código</button>' +
        (SANDBOX ? '<button type="button" class="btn btn-green btn-flex" data-sim-pay="' + escH(o.id) + '">Simular pago 360 Pay (Sandbox)</button>' : '') +
        '</div>';
    } else if (isPaid) {
      const steps = [
        { k: 'PAID', l: 'Pagado' },
        { k: 'ACCEPTED', l: 'Aceptado' },
        { k: 'SHIPPED', l: o.delivery_type === 'PICKUP' ? 'Listo' : 'En camino' },
        { k: 'DELIVERED', l: 'Entregado' }
      ];
      const idx = o.status === 'DELIVERED' || o.status === 'FULFILLED' ? 3 : o.status === 'SHIPPED' ? 2 : o.status === 'ACCEPTED' ? 1 : 0;
      html +=
        '<div class="paid-banner">✓ Pago confirmado vía 360 Pay · ' + fmt(o.total_cents) + '</div>' +
        '<div class="timeline">' + steps.map((s, i) => '<div class="step ' + (i <= idx ? 'done' : '') + '">' + s.l + '</div>').join('') + '</div>' +
        (o.delivery_code
          ? '<div class="del-code"><div class="del-code-k">TU CÓDIGO DE ENTREGA (muéstralo al recibir)</div><div class="del-code-v">' + escH(o.delivery_code) + '</div></div>'
          : '') +
        (o.boleta_number ? '<p class="pay-boleta"><strong>Boleta electrónica automática:</strong> ' + escH(o.boleta_number) + '</p>' : '') +
        '<p class="pay-meta">Entrega: ' + escH(o.delivery_type) + (o.delivery_eta ? ' · ' + escH(o.delivery_eta) : '') + '</p>';
    } else {
      html += '<div class="cancel-banner">Estado: ' + escH(o.status) + (o.rejection_reason ? ' · ' + escH(o.rejection_reason) : '') + '</div>';
    }

    if (sheet) sheet.innerHTML = html;
    document.getElementById('orderModal')?.classList.add('open');

    clearTimeout(pollTimer);
    if (!isPaid && !isCancelled) {
      pollTimer = setTimeout(() => loadOrderW4W5(orderId), 4000);
    }
  }

  async function submitOrder(method) {
    const items = Object.entries(cart)
      .filter(([, q]) => q > 0)
      .map(([product_id, qty]) => {
        const variant = getVariantSummary(product_id);
        return variant ? { product_id, qty, variant } : { product_id, qty };
      });
    if (!items.length) return;
    const buyer_name = (document.getElementById('buyerName')?.value || 'Cliente Web').trim();
    const buyer_phone = (document.getElementById('buyerPhone')?.value || '').trim();
    const delivery_type = document.getElementById('deliverySelect')?.value || 'PICKUP';
    const delivery_address = (document.getElementById('deliveryAddress')?.value || '').trim();
    const errEl = document.getElementById('checkoutErr');
    if (errEl) errEl.textContent = '';

    const res = await fetch('/api/v1/store/public/' + encodeURIComponent(SLUG) + '/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items,
        buyer_name,
        buyer_phone,
        delivery_type,
        delivery_address,
        payment_method: method,
        channel: method === 'YAPE_PLIN' ? 'WHATSAPP' : 'WEB'
      })
    });
    const data = await res.json();
    if (!res.ok) {
      if (errEl) errEl.textContent = (data.error && data.error.message) || 'No pudimos crear el pedido.';
      return;
    }
    for (const k of Object.keys(cart)) delete cart[k];
    renderCatalog();
    closeModals();
    if (method === 'YAPE_PLIN' && data.whatsapp_url) {
      const safeWa = /^https:\/\/(wa\.me|api\.whatsapp\.com)\//i.test(String(data.whatsapp_url)) ? String(data.whatsapp_url) : '';
      if (safeWa) {
        const win = window.open(safeWa, '_blank', 'noopener');
        const sheet = document.getElementById('orderSheet');
        if (sheet) {
          sheet.innerHTML =
            '<div class="row"><h3>Pedido ' + escH(data.id || '') + ' listo</h3><button type="button" class="btn btn-ghost" data-close-modal="1">Cerrar</button></div>' +
            '<p class="w2-desc">' + (win ? 'Abrimos WhatsApp en una nueva pestaña.' : 'Tu navegador bloqueó la ventana emergente.') + ' Pulsa abajo para confirmar tu pedido por WhatsApp con el comercio:</p>' +
            '<div class="pay-actions"><a class="btn btn-green btn-full" href="' + escH(safeWa) + '" target="_blank" rel="noopener noreferrer">Abrir WhatsApp para pagar ↗</a></div>';
        }
        document.getElementById('orderModal')?.classList.add('open');
      }
    } else {
      history.replaceState(null, '', '?order=' + encodeURIComponent(data.id));
      await loadOrderW4W5(data.id);
    }
  }

  document.addEventListener('click', async (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-cat],[data-col],[data-density],[data-variant-pick],[data-inc],[data-dec],[data-open],[data-close-modal],[data-swap-img],[data-add-modal],[data-copy-code],[data-sim-pay]') : null;
    if (!t) return;
    if (t.hasAttribute('data-close-modal')) {
      closeModals();
      return;
    }
    const vPid = t.getAttribute('data-variant-pick');
    if (vPid) {
      const grp = t.getAttribute('data-variant-group') || '';
      const val = t.getAttribute('data-variant-val') || '';
      if (grp && val) {
        if (!selectedVariants[vPid]) selectedVariants[vPid] = {};
        selectedVariants[vPid][grp] = val;
        t.parentElement?.querySelectorAll('[data-variant-pick]').forEach((b) => {
          b.classList.toggle('on', b === t);
        });
      }
      return;
    }
    const swapUrl = t.getAttribute('data-swap-img');
    if (swapUrl) {
      const main = document.getElementById('w2MainImg');
      if (main) main.setAttribute('src', swapUrl);
      t.parentElement?.querySelectorAll('img').forEach((i) => i.classList.remove('on'));
      t.classList.add('on');
      return;
    }
    const addModalPid = t.getAttribute('data-add-modal');
    if (addModalPid) {
      cart[addModalPid] = Math.min(50, (cart[addModalPid] || 0) + 1);
      renderCatalog();
      closeModals();
      return;
    }
    const copyCode = t.getAttribute('data-copy-code');
    if (copyCode && navigator.clipboard) {
      navigator.clipboard.writeText(copyCode);
      t.textContent = 'Código copiado';
      return;
    }
    const simOrderId = t.getAttribute('data-sim-pay');
    if (simOrderId) {
      t.setAttribute('disabled', 'disabled');
      try {
        const simRes = await fetch('/api/v1/sandbox/360pay/pay-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_id: simOrderId, method: 'YAPE' })
        });
        if (!simRes.ok) {
          const errData = await simRes.json().catch(() => ({}));
          t.removeAttribute('disabled');
          t.textContent = (errData && errData.error && errData.error.message) || 'Reintentar pago Sandbox';
          return;
        }
        await loadOrderW4W5(simOrderId);
      } catch {
        t.removeAttribute('disabled');
        t.textContent = 'Sin conexión · Reintentar';
      }
      return;
    }

    const cat = t.getAttribute('data-cat');
    const col = t.getAttribute('data-col');
    const dens = t.getAttribute('data-density');
    const inc = t.getAttribute('data-inc');
    const dec = t.getAttribute('data-dec');
    const openPid = t.getAttribute('data-open');
    if (cat) { activeCat = cat; renderCats(); renderCatalog(); }
    if (col) { activeCol = col; renderCollections(); renderCatalog(); }
    if (dens) {
      const isCompact = dens === 'compact';
      document.getElementById('catalog')?.classList.toggle('is-compact', isCompact);
      document.querySelectorAll('[data-density]').forEach((o) => {
        o.classList.toggle('on', o.getAttribute('data-density') === dens);
      });
    }
    if (inc) { cart[inc] = Math.min(50, (cart[inc] || 0) + 1); renderCatalog(); }
    if (dec) { cart[dec] = Math.max(0, (cart[dec] || 0) - 1); if (!cart[dec]) delete cart[dec]; renderCatalog(); }
    if (openPid) openProductW2(openPid);
  });

  document.getElementById('searchInput')?.addEventListener('input', (e) => {
    query = e.target.value || '';
    renderCatalog();
  });
  document.getElementById('deliverySelect')?.addEventListener('change', renderCheckoutW3);
  document.getElementById('openCartBtn')?.addEventListener('click', () => {
    renderCheckoutW3();
    document.getElementById('checkoutModal')?.classList.add('open');
  });
  document.getElementById('createOrderBtn')?.addEventListener('click', () => submitOrder('PAY360_COUPON'));
  document.getElementById('waOrderBtn')?.addEventListener('click', () => submitOrder('YAPE_PLIN'));

  renderCollections();
  renderCats();
  renderCatalog();
  renderCustomSections(customSections);
  if (activeOrderId) loadOrderW4W5(activeOrderId);
  else if (directProductParam) openProductW2(directProductParam);

  // Vista previa en tiempo real desde Kuota Studio (same-origin postMessage, sin guardar en producción)
  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin || !ev.data || ev.data.type !== 'kuota_studio_preview') return;
    const p = ev.data.payload || {};
    const root = document.documentElement;
    if (/^#[0-9a-fA-F]{6}$/.test(String(p.theme_color || ''))) root.style.setProperty('--accent', p.theme_color);
    if (/^#[0-9a-fA-F]{6}$/.test(String(p.accent_color || ''))) root.style.setProperty('--accent2', p.accent_color);
    if (/^#[0-9a-fA-F]{6}$/.test(String(p.bg_color || ''))) root.style.setProperty('--bg', p.bg_color);
    const rMap = { SM: '8px', MD: '12px', FULL: '999px' };
    if (rMap[p.button_radius]) root.style.setProperty('--btn-r', rMap[p.button_radius]);
    const fMap = {
      PLUS_JAKARTA: "'Plus Jakarta Sans', system-ui, -apple-system, 'Segoe UI', sans-serif",
      INTER: "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",
      PLAYFAIR: "Georgia, 'Playfair Display', 'Times New Roman', serif",
      SPACE_GROTESK: "'Space Grotesk', system-ui, -apple-system, sans-serif",
      SYSTEM: "system-ui, -apple-system, 'Segoe UI', sans-serif"
    };
    if (fMap[p.font_family]) root.style.setProperty('--font-body', fMap[p.font_family]);

    if (typeof p.layout_style === 'string') {
      document.body.classList.remove('layout-grid', 'layout-editorial', 'layout-minimal', 'layout-catalog');
      document.body.classList.add('layout-' + p.layout_style.toLowerCase());
    }

    const h1 = document.querySelector('header h1');
    if (h1 && typeof p.hero_title === 'string') {
      if (!h1.getAttribute('data-default')) h1.setAttribute('data-default', h1.textContent || 'Tienda Kuota');
      h1.textContent = p.hero_title.trim() || h1.getAttribute('data-default') || 'Tienda Kuota';
    }
    const sub = document.querySelector('header .sub');
    if (sub && typeof p.hero_subtitle === 'string') {
      sub.textContent = p.hero_subtitle.trim() || 'Catálogo oficial · Precios en soles con IGV incluido';
    }
    const hdr = document.querySelector('.store-header');
    if (hdr && typeof p.banner_url === 'string') {
      const b = p.banner_url.trim();
      if (/^https?:\/\//i.test(b)) {
        hdr.classList.add('has-banner');
        hdr.style.backgroundImage = "linear-gradient(rgba(0,36,139,.72), rgba(11,37,69,.78)), url('" + b.replace(/'/g, '%27') + "')";
      } else {
        hdr.classList.remove('has-banner');
        hdr.style.backgroundImage = '';
      }
    }
    let ann = document.querySelector('.announce');
    if (p.announcement_enabled && typeof p.announcement_bar === 'string' && p.announcement_bar.trim()) {
      if (!ann) {
        ann = document.createElement('div');
        ann.className = 'announce';
        document.body.insertBefore(ann, document.body.firstChild);
      }
      ann.textContent = p.announcement_bar.trim();
      ann.classList.remove('hidden');
    } else if (ann) {
      ann.classList.add('hidden');
    }
    const wa = document.querySelector('.wa-pill');
    if (wa && typeof p.show_whatsapp_fab === 'boolean') wa.classList.toggle('hidden', !p.show_whatsapp_fab);
    const ag = document.querySelector('.agent-bar');
    if (ag && typeof p.show_agent_badge === 'boolean') ag.classList.toggle('hidden', !p.show_agent_badge);
    if (Array.isArray(p.custom_sections)) {
      customSections = p.custom_sections;
      renderCustomSections(customSections);
    }
  });
})();
