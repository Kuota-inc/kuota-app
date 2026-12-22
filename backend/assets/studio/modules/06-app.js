  // ── Módulo 06: Auth Gate, Shell Responsive (Drawer), Bindings Completos y Arranque por Cookie HttpOnly ──

  // Un equipo desvinculado ya no deja al usuario sin salida: se le ofrece re-vincular este navegador con
  // el mismo PIN y una confirmación explícita. Nunca se rota el device_id a escondidas.
  async function relinkThisBrowser(phone, pin) {
    const err = document.getElementById('authErr');
    const relinkBtn = document.getElementById('authRelinkBtn');
    const ok = await confirmModal(
      'Vincular este navegador de nuevo',
      'Este navegador fue desvinculado de tu cuenta. Si eres tú, lo volvemos a vincular con tu PIN. Si no reconoces este equipo, cancela y cambia tu PIN.',
      'Vincular de nuevo'
    );
    if (!ok) return;
    if (relinkBtn) {
      relinkBtn.disabled = true;
      relinkBtn.textContent = 'Vinculando…';
    }
    if (err) err.textContent = '';
    try {
      const data = await api('/auth/sessions/relink', {
        method: 'POST',
        body: JSON.stringify({
          phone,
          pin,
          device_id: getDeviceId(),
          device_label: 'Kuota Studio Desktop',
          confirm_relink: true
        })
      });
      if (!data || !data.merchant_id || !data.identity_token) {
        throw new Error('Esta cuenta no tiene un perfil de comercio habilitado para Kuota Studio.');
      }
      setSessionMeta({ merchant_id: data.merchant_id, business_name: null });
      await loadStudioData();
    } catch (ex) {
      if (err) err.textContent = ex.message || 'No se pudo volver a vincular este navegador.';
      if (relinkBtn) {
        relinkBtn.disabled = false;
        relinkBtn.textContent = 'Vincular este navegador de nuevo';
      }
    }
  }

  function renderAuth() {
    document.getElementById('root').innerHTML =
      '<main class="auth-shell">' +
      '<form id="loginForm" class="auth-card" novalidate>' +
      '<div class="brand-row">' +
      '<img class="brand-logo-lg" src="/brand/KuotaLogotipo.png" alt="Kuota" />' +
      '<span class="brand-sub">Estudio Web (PC)</span>' +
      '</div>' +
      '<div class="mobile-app-hint">' +
      '<span>Kuota Studio está diseñado para computadora. Si estás en tu celular, opera ventas y compras desde la app.</span>' +
      '<a class="mobile-app-cta" href="/app">Abrir Kuota App →</a>' +
      '</div>' +
      '<h1 class="auth-title">Personaliza tu Tienda Agéntica</h1>' +
      '<p class="auth-sub">Inicia sesión con tu cuenta de comercio Kuota para editar tu web, productos, colecciones, inventario y diseño visual desde computadora.</p>' +
      '<div class="field">' +
      '<label for="authPhone">Celular registrado (9 dígitos)</label>' +
      '<input class="input" id="authPhone" name="phone" type="tel" autocomplete="tel" placeholder="9XXXXXXXX" maxlength="9" inputmode="numeric" pattern="[0-9]{9}" required />' +
      '</div>' +
      '<div class="field">' +
      '<label for="authPin">PIN de acceso (6 dígitos)</label>' +
      '<div class="input-pw-wrap">' +
      '<input class="input" id="authPin" name="pin" type="password" autocomplete="current-password" placeholder="••••••" minlength="6" maxlength="6" inputmode="numeric" pattern="[0-9]{6}" required />' +
      '<button type="button" class="pw-toggle" id="btnTogglePin" aria-label="Mostrar PIN" aria-pressed="false">' +
      '<svg class="nav-ico" viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>' +
      '</button>' +
      '</div>' +
      '</div>' +
      '<div id="authErr" class="auth-err" role="alert" aria-live="polite"></div>' +
      '<button class="btn btn-primary auth-submit" type="submit" id="authBtn">Entrar a Kuota Studio →</button>' +
      '<button class="btn btn-outline auth-relink" type="button" id="authRelinkBtn" hidden>Vincular este navegador de nuevo</button>' +
      '<div class="auth-links">' +
      '<a href="/agentic">Crear tienda en Kuota</a>' +
      '<a href="mailto:hola@kuota.pro?subject=Ayuda%20Kuota%20Studio">¿Olvidaste tu PIN o necesitas ayuda?</a>' +
      '</div>' +
      '</form>' +
      '<footer class="auth-foot">' +
      '<a href="/agentic">Kuota Agentic</a>' +
      '<a href="/legal/terminos">Términos</a>' +
      '<a href="/legal/privacidad">Privacidad</a>' +
      '<a href="/libro-de-reclamaciones">Libro de Reclamaciones</a>' +
      '</footer>' +
      '</main>';

    const phoneEl = document.getElementById('authPhone');
    const pinEl = document.getElementById('authPin');
    const togglePin = document.getElementById('btnTogglePin');
    if (phoneEl) {
      phoneEl.addEventListener('input', () => {
        const digits = phoneEl.value.replace(/\D/g, '');
        phoneEl.value = digits.length > 9 && digits.startsWith('51') ? digits.slice(2, 11) : digits.slice(0, 9);
      });
    }
    if (pinEl) {
      pinEl.addEventListener('input', () => {
        pinEl.value = pinEl.value.replace(/\D/g, '').slice(0, 6);
      });
    }
    if (togglePin && pinEl) {
      togglePin.addEventListener('click', () => {
        const visible = pinEl.type === 'text';
        pinEl.type = visible ? 'password' : 'text';
        togglePin.setAttribute('aria-pressed', String(!visible));
        togglePin.setAttribute('aria-label', visible ? 'Mostrar PIN' : 'Ocultar PIN');
      });
    }

    document.getElementById('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const phone = (phoneEl?.value || '').replace(/\D/g, '').slice(-9);
      const pin = (pinEl?.value || '').trim();
      const btn = document.getElementById('authBtn');
      const err = document.getElementById('authErr');
      err.textContent = '';
      if (phone.length !== 9) {
        err.textContent = 'Ingresa tu celular peruano de 9 dígitos (empieza con 9).';
        phoneEl?.focus();
        return;
      }
      if (!/^\d{6}$/.test(pin)) {
        err.textContent = 'Ingresa tu PIN de seguridad de 6 dígitos.';
        pinEl?.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Verificando…';
      const relinkBtn = document.getElementById('authRelinkBtn');
      if (relinkBtn) relinkBtn.hidden = true;
      try {
        const data = await api('/auth/sessions', {
          method: 'POST',
          body: JSON.stringify({ phone, pin, device_id: getDeviceId(), device_label: 'Kuota Studio Desktop' })
        });
        if (!data || !data.merchant_id || !data.identity_token) {
          throw new Error('Esta cuenta no tiene un perfil de comercio habilitado para Kuota Studio.');
        }
        setSessionMeta({ merchant_id: data.merchant_id, business_name: null });
        await loadStudioData();
      } catch (ex) {
        err.textContent = ex.message || 'No se pudo iniciar sesión.';
        btn.disabled = false;
        btn.textContent = 'Entrar a Kuota Studio →';
        // Equipo desvinculado: el backend responde 409 DEVICE_RELINK_REQUIRED (o 403 DEVICE_REVOKED en
        // clientes viejos). Ofrecemos re-vincular explícitamente en lugar de dejar la puerta cerrada.
        if (relinkBtn && (ex.code === 'DEVICE_RELINK_REQUIRED' || ex.code === 'DEVICE_REVOKED')) {
          relinkBtn.hidden = false;
          relinkBtn.onclick = () => relinkThisBrowser(phone, pin);
        }
      }
    });
  }

  function toggleMobileDrawer(open) {
    state.mobileMenuOpen = Boolean(open);
    const sb = document.getElementById('studioSidebar');
    const bg = document.getElementById('sbBackdrop');
    if (sb) sb.classList.toggle('open', state.mobileMenuOpen);
    if (bg) bg.classList.toggle('open', state.mobileMenuOpen);
  }

  function render() {
    if (state.booting) {
      document.getElementById('root').innerHTML = '<main class="auth-shell"><div class="loading-box">Verificando sesión segura…</div></main>';
      return;
    }
    const sess = getSession();
    if (!sess) return renderAuth();
    const sd = state.storeData;
    const st = sd?.store;
    const slugLabel = st?.slug || sd?.suggested_slug || 'mi-tienda';
    const merchantName = sd?.merchant_name || sess.business_name || 'Comercio Kuota';
    const initials =
      merchantName
        .split(/\s+/)
        .map((w) => w[0])
        .join('')
        .slice(0, 2)
        .toUpperCase() || 'KS';
    const isCatalogView = ['products', 'product_editor', 'collections', 'inventory', 'orders', 'refunds'].includes(state.view);
    const activeMcpCount = (state.mcpData?.connectors || []).filter((c) => c.status === 'ACTIVE').length;
    const pendingRefunds = Number(sd?.pending_refunds_count || 0);

    let mainHtml = '<div class="loading-box">Cargando tu estudio…</div>';
    if (sd) {
      if (state.view === 'home') mainHtml = renderHome(sd);
      else if (state.view === 'products') mainHtml = renderProducts(sd);
      else if (state.view === 'product_editor') mainHtml = renderProductEditor(sd);
      else if (state.view === 'collections') mainHtml = renderCollections(sd);
      else if (state.view === 'inventory') mainHtml = renderInventory(sd);
      else if (state.view === 'orders') mainHtml = renderOrders();
      else if (state.view === 'refunds') mainHtml = renderRefunds();
      else if (state.view === 'finances') mainHtml = renderFinances(sd);
      else if (state.view === 'reconciliation') mainHtml = renderReconciliation();
      else if (state.view === 'customers') mainHtml = renderCustomers();
      else if (state.view === 'marketing') mainHtml = renderMarketing(sd);
      else if (state.view === 'online_store') mainHtml = renderOnlineStore(sd);
      else if (state.view === 'mcp_agents') mainHtml = renderMcpAgents();
      else if (state.view === 'sell_link') mainHtml = renderSellLink(sd);
      else if (state.view === 'settings') mainHtml = renderSettings(sd);
    }

    document.getElementById('root').innerHTML =
      '<div class="app">' +
      '<div class="sb-backdrop ' + (state.mobileMenuOpen ? 'open' : '') + '" id="sbBackdrop"></div>' +
      '<aside class="sidebar ' + (state.mobileMenuOpen ? 'open' : '') + '" id="studioSidebar">' +
      '<div class="sb-head"><img class="brand-logo-sm" src="/brand/KuotaLogotipo.png" alt="Kuota" /><span class="brand-sub">Studio</span>' +
      '<button type="button" class="sb-close" id="btnMenuClose" aria-label="Cerrar menú">×</button></div>' +
      '<div class="sb-store-wrap">' +
      '<button type="button" class="sb-store" id="btnCopyStoreUrl" title="Copiar enlace de tu tienda">' +
      '<span class="sb-store-left"><span class="status-dot ' + (st?.status === 'LIVE' ? '' : 'draft') + '"></span><span class="sb-store-slug">' + esc(slugLabel) + '</span></span>' +
      '<span class="sb-store-caret">⇅</span>' +
      '</button></div>' +
      '<nav class="sb-nav" aria-label="Navegación principal">' +
      '<button type="button" class="nav-item ' + (state.view === 'home' ? 'active' : '') + '" data-nav="home"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z"/></svg>Inicio</span></button>' +
      '<button type="button" class="nav-item ' + (isCatalogView ? 'active' : '') + '" id="btnToggleCatalog" aria-expanded="' + String(state.catalogOpen) + '">' +
      '<span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>Catálogo</span>' +
      '<span class="nav-chev" id="catalogChev">' + (state.catalogOpen ? '⌃' : '⌄') + '</span>' +
      '</button>' +
      '<div class="nav-sub ' + (state.catalogOpen ? '' : 'hidden') + '" id="catalogSubNav">' +
      '<button type="button" class="nav-item ' + (['products', 'product_editor'].includes(state.view) ? 'active' : '') + '" data-nav="products">Productos</button>' +
      (state.simpleMode
        ? ''
        : '<button type="button" class="nav-item ' + (state.view === 'collections' ? 'active' : '') + '" data-nav="collections">Colecciones</button>' +
          '<button type="button" class="nav-item ' + (state.view === 'inventory' ? 'active' : '') + '" data-nav="inventory">Inventario</button>') +
      '<button type="button" class="nav-item ' + (state.view === 'orders' ? 'active' : '') + '" data-nav="orders"><span>Pedidos</span>' + (sd?.stats?.awaiting_accept_count ? '<span class="pill pill-purple">' + sd.stats.awaiting_accept_count + '</span>' : '') + '</button>' +
      (state.simpleMode
        ? ''
        : '<button type="button" class="nav-item ' + (state.view === 'refunds' ? 'active' : '') + '" data-nav="refunds"><span>Devoluciones</span>' + (pendingRefunds ? '<span class="pill pill-amber">' + pendingRefunds + '</span>' : '') + '</button>') +
      '</div>' +
      (state.simpleMode
        ? ''
        : '<button type="button" class="nav-item ' + (state.view === 'finances' ? 'active' : '') + '" data-nav="finances"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v10M9.5 10c0-1 1.1-1.5 2.5-1.5s2.5.6 2.5 1.7-1 1.5-2.5 1.8-2.5.8-2.5 1.8 1.1 1.7 2.5 1.7 2.5-.6 2.5-1.5"/></svg>Finanzas</span></button>' +
          '<button type="button" class="nav-item ' + (state.view === 'reconciliation' ? 'active' : '') + '" data-nav="reconciliation"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M9 12l2 2 4-4"/><rect x="3" y="4" width="18" height="16" rx="2"/></svg>Conciliación</span>' + (state.recData?.summary?.duplicate_alerts_count ? '<span class="pill pill-red">' + state.recData.summary.duplicate_alerts_count + '</span>' : '') + '</button>' +
          '<button type="button" class="nav-item ' + (state.view === 'customers' ? 'active' : '') + '" data-nav="customers"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/></svg>Clientes</span></button>' +
          '<button type="button" class="nav-item ' + (state.view === 'marketing' ? 'active' : '') + '" data-nav="marketing"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M3 11l18-5v12L3 13v-2z"/><path d="M7 14v5"/></svg>Marketing y SEO</span></button>') +
      '<div class="sb-sec">Canales de venta</div>' +
      '<div class="nav-row-wrap">' +
      '<button type="button" class="nav-item ' + (state.view === 'online_store' ? 'active' : '') + '" data-nav="online_store"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M3 9l1-5h16l1 5"/><path d="M4 9v11h16V9"/><path d="M9 20v-6h6v6"/></svg>Tienda Online</span></button>' +
      (sd?.storefront_url
        ? '<a class="eye-btn" href="' + esc(sd.storefront_url) + '" target="_blank" rel="noopener" title="Abrir tienda en vivo" aria-label="Abrir tienda en vivo"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></a>'
        : '') +
      '</div>' +
      '<button type="button" class="nav-item ' + (state.view === 'mcp_agents' ? 'active' : '') + '" data-nav="mcp_agents"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="12" rx="3"/><path d="M9 20h6M12 16v4M9 10h.01M15 10h.01"/></svg>Agentes IA · MCP</span>' + (activeMcpCount ? '<span class="pill pill-purple">' + activeMcpCount + '</span>' : '') + '</button>' +
      '<button type="button" class="nav-item ' + (state.view === 'sell_link' ? 'active' : '') + '" data-nav="sell_link"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.1 0l2.8-2.8a5 5 0 0 0-7.1-7.1L11 4.9"/><path d="M14 11a5 5 0 0 0-7.1 0L4.1 13.8a5 5 0 1 0 7.1 7.1L13 19.1"/></svg>Cobrar con Link</span></button>' +
      '<button type="button" class="nav-item btn-toggle-simple" id="btnToggleSimpleMode"><span class="nav-left">' + (state.simpleMode ? '+ Ver opciones avanzadas' : '− Vista simplificada') + '</span></button>' +
      '</nav>' +
      '<div class="sb-foot">' +
      '<button type="button" class="nav-item ' + (state.view === 'settings' ? 'active' : '') + '" data-nav="settings"><span class="nav-left"><svg class="nav-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"/></svg>Configuración</span></button>' +
      '</div></aside>' +
      '<div class="main">' +
      '<header class="topbar">' +
      '<div class="topbar-left">' +
      '<button type="button" class="menu-toggle" id="btnMenuToggle" aria-label="Abrir menú"><svg class="nav-ico" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' +
      (st?.status === 'LIVE' ? '<span class="pill pill-green">Tienda en línea</span>' : '<span class="pill pill-amber">Borrador / Pausada</span>') +
      '<span class="sync-badge" id="syncStatusPill"><span class="sync-dot ' + (state.syncLive ? '' : 'wait') + '"></span>' + (state.syncLive ? 'Sincronizado en tiempo real' : 'Conectando sincronización…') + '</span>' +
      '</div>' +
      '<div class="topbar-right">' +
      '<a class="btn btn-outline btn-sm" href="/agentic/sandbox" target="_blank" rel="noopener">Sandbox ↗</a>' +
      (sd?.storefront_url ? '<a class="btn btn-outline btn-sm" href="' + esc(sd.storefront_url) + '" target="_blank" rel="noopener">Ver web ↗</a>' : '') +
      '<div class="avatar-pill"><span class="avatar-sq">' + esc(initials) + '</span><span>' + esc(merchantName.slice(0, 24)) + '</span></div>' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnLogout">Salir</button>' +
      '</div></header>' +
      '<main class="content">' + mainHtml + '</main>' +
      '</div></div>';

    const prog = document.getElementById('homeProgressFill');
    if (prog) prog.style.width = (prog.getAttribute('data-pct') || '0') + '%';

    bindEvents();
  }

  function bindEvents() {
    // Drawer móvil/tablet y modo vista simplificada (v5.8)
    document.getElementById('btnMenuToggle')?.addEventListener('click', () => toggleMobileDrawer(true));
    document.getElementById('btnMenuClose')?.addEventListener('click', () => toggleMobileDrawer(false));
    document.getElementById('sbBackdrop')?.addEventListener('click', () => toggleMobileDrawer(false));
    document.getElementById('btnToggleSimpleMode')?.addEventListener('click', () => {
      state.simpleMode = !state.simpleMode;
      try { localStorage.setItem('kuota.studio.simple_mode', state.simpleMode ? '1' : '0'); } catch {}
      render();
    });

    // Verificación de RUC integrada
    document.querySelectorAll('[data-open-ruc]').forEach((b) => {
      b.addEventListener('click', () => openRucVerificationModal());
    });

    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        void navigateTo(el.getAttribute('data-nav'));
      });
    });

    // Toggle accordion sin destruir formularios abiertos
    const toggleCat = document.getElementById('btnToggleCatalog');
    if (toggleCat) {
      toggleCat.addEventListener('click', () => {
        state.catalogOpen = !state.catalogOpen;
        toggleCat.setAttribute('aria-expanded', String(state.catalogOpen));
        const sub = document.getElementById('catalogSubNav');
        const chev = document.getElementById('catalogChev');
        if (sub) sub.classList.toggle('hidden', !state.catalogOpen);
        if (chev) chev.textContent = state.catalogOpen ? '⌃' : '⌄';
      });
    }

    const copyStore = document.getElementById('btnCopyStoreUrl');
    if (copyStore) {
      copyStore.addEventListener('click', () => {
        const u = state.storeData?.storefront_url;
        if (u && navigator.clipboard) {
          navigator.clipboard.writeText(u);
          showToast('Enlace copiado: ' + u);
        } else {
          void navigateTo('settings');
        }
      });
    }

    const logoutBtn = document.getElementById('btnLogout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        stopSyncStream();
        await api('/auth/sessions/studio-logout', { method: 'POST', body: '{}' }).catch(() => {});
        setSessionMeta(null);
        state.storeData = null;
        state.dirty = false;
        render();
      });
    }

    document.querySelectorAll('[data-copy]').forEach((b) => {
      b.addEventListener('click', () => {
        const val = b.getAttribute('data-copy');
        if (val && navigator.clipboard) {
          navigator.clipboard.writeText(val);
          if (!b.dataset.origLabel) b.dataset.origLabel = b.textContent || 'Copiar';
          b.textContent = '✓ Copiado';
          b.classList.add('is-copied');
          clearTimeout(Number(b.dataset.copyTimer || 0));
          b.dataset.copyTimer = String(
            setTimeout(() => {
              b.textContent = b.dataset.origLabel || 'Copiar';
              b.classList.remove('is-copied');
            }, 1600)
          );
          showToast('Copiado al portapapeles');
        }
      });
    });

    // Densidad de tabla de productos (Cómodo / Compacto)
    document.querySelectorAll('[data-prod-density]').forEach((b) => {
      b.addEventListener('click', () => {
        const mode = b.getAttribute('data-prod-density') === 'compact' ? 'compact' : 'cozy';
        state.prodDensity = mode;
        const tbl = document.getElementById('prodTable');
        if (tbl) tbl.classList.toggle('table-compact', mode === 'compact');
        document.querySelectorAll('[data-prod-density]').forEach((o) => {
          o.classList.toggle('active', o.getAttribute('data-prod-density') === mode);
        });
      });
    });

    // Letter Limit Rings (Producto + SEO)
    bindLetterLimit('peTitle', 'peTitleLimit', 120);
    bindLetterLimit('mkSeoTitle', 'mkSeoTitleLimit', 90);
    bindLetterLimit('mkSeoDesc', 'mkSeoDescLimit', 200);

    // Slug Claim live sanitizer + preview
    const slugInp = document.getElementById('stSlug');
    if (slugInp) {
      slugInp.addEventListener('input', () => {
        const clean = slugInp.value
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+/, '')
          .slice(0, 48);
        if (slugInp.value !== clean) slugInp.value = clean;
        const fullUrl = window.location.origin + '/t/' + (clean || 'tu-tienda');
        const prev = document.getElementById('stSlugPreview');
        if (prev) prev.textContent = fullUrl;
        const copyBtn = document.getElementById('btnCopySlugClaim');
        if (copyBtn) copyBtn.setAttribute('data-copy', fullUrl);
      });
    }

    ['productEditorForm', 'themeEditorForm', 'settingsEditorForm', 'marketingEditorForm'].forEach((id) => {
      const form = document.getElementById(id);
      if (form) {
        form.addEventListener('input', () => { state.dirty = true; });
        form.addEventListener('change', () => { state.dirty = true; });
      }
    });

    // Products list + Export CSV + Bulk CSV Import
    document.getElementById('btnNewProd')?.addEventListener('click', () => openProductEditor(null));
    document.getElementById('btnImportCsv')?.addEventListener('click', openCsvImportModal);
    document.getElementById('btnExportProductsCsv')?.addEventListener('click', () => {
      const items = state.storeData?.catalog || [];
      downloadCsvFile(
        'kuota-productos.csv',
        ['Nombre', 'Precio_PEN', 'Precio_Anterior', 'Stock', 'Categoria', 'SKU', 'Estado', 'Colecciones', 'Tags'],
        items.map((p) => [
          p.name,
          (Number(p.price_cents || 0) / 100).toFixed(2),
          p.compare_at_price_cents ? (Number(p.compare_at_price_cents) / 100).toFixed(2) : '',
          p.stock === null ? '' : p.stock,
          p.category || 'General',
          p.sku || '',
          p.status || 'PUBLISHED',
          (p.collections || []).join('; '),
          (p.tags || []).join('; ')
        ])
      );
      showToast('Catálogo exportado en CSV');
    });

    document.querySelectorAll('[data-edit-prod]').forEach((b) => {
      b.addEventListener('click', () => {
        const pid = b.getAttribute('data-edit-prod');
        const found = (state.storeData?.catalog || []).find((x) => x.product_id === pid);
        if (found) openProductEditor(found);
      });
    });
    document.querySelectorAll('[data-dup-prod]').forEach((b) => {
      b.addEventListener('click', () => {
        const pid = b.getAttribute('data-dup-prod');
        const found = (state.storeData?.catalog || []).find((x) => x.product_id === pid);
        if (!found) return;
        const copy = {
          ...found,
          product_id: undefined,
          name: found.name + ' (Copia)',
          sku: found.sku ? found.sku + '-2' : null
        };
        state.editingProduct = null;
        state.draftPhotos = Array.isArray(copy.photos) ? [...copy.photos] : [];
        state.draftTags = Array.isArray(copy.tags) ? [...copy.tags] : [];
        state.draftCollections = Array.isArray(copy.collections) ? [...copy.collections] : [];
        state.view = 'product_editor';
        setHash('product_editor', null);
        render();
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
        setVal('peTitle', copy.name);
        setVal('pePrice', (copy.price_cents / 100).toFixed(2));
        if (copy.compare_at_price_cents) setVal('peComparePrice', (copy.compare_at_price_cents / 100).toFixed(2));
        setVal('peSku', copy.sku || '');
        setVal('peCategory', copy.category || 'General');
        if (copy.stock !== null && copy.stock !== undefined) setVal('peStock', String(copy.stock));
        if (Array.isArray(copy.variants) && copy.variants.length) {
          setVal('peVariants', copy.variants.map((v) => v.name + ': ' + (v.options || []).join(', ')).join('\n'));
        }
        setVal('peStatus', copy.status || 'PUBLISHED');
        setChk('peHidden', copy.hidden_from_storefront);
        setChk('peAgentExcluded', copy.agent_excluded);
        const isKg = copy.weight_unit === 'kg';
        setVal('peWeightUnit', isKg ? 'kg' : 'g');
        if (copy.weight_grams) setVal('peWeight', String(isKg ? Number(copy.weight_grams) / 1000 : Number(copy.weight_grams)));
        const rt = document.getElementById('peRichEditor');
        if (rt) rt.innerHTML = sanitizeRichClient(copy.rich_description_html || esc(copy.description || ''));
        state.dirty = true;
        showToast('Borrador duplicado listo para guardar');
      });
    });
    document.querySelectorAll('[data-del-prod]').forEach((b) => {
      b.addEventListener('click', async () => {
        const pid = b.getAttribute('data-del-prod');
        const pname = b.getAttribute('data-del-name') || 'este producto';
        const ok = await confirmModal('Eliminar producto', '¿Eliminar "' + pname + '" del catálogo y de tu app móvil?', 'Eliminar', true);
        if (!ok) return;
        try {
          await api('/store/me/products/' + encodeURIComponent(pid), { method: 'DELETE' });
          showToast('Producto eliminado en Studio y app móvil');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });
    const prodSearch = document.getElementById('prodSearch');
    if (prodSearch) {
      prodSearch.addEventListener('input', () => {
        const q = prodSearch.value.trim().toLowerCase();
        document.querySelectorAll('#prodTbody tr[data-search]').forEach((tr) => {
          tr.classList.toggle('hidden', Boolean(q && !tr.getAttribute('data-search').includes(q)));
        });
      });
    }

    // Product editor bindings (Selection/Range moderno + Sugerir descripción + Drag&Drop S3)
    const richEditorEl = document.getElementById('peRichEditor');
    document.querySelectorAll('.rt-btn[data-cmd]').forEach((b) => {
      b.addEventListener('click', () => {
        applyRichFormat(richEditorEl, b.getAttribute('data-cmd'), b.getAttribute('data-val') || null);
      });
    });
    const rtLink = document.getElementById('rtLinkBtn');
    if (rtLink) {
      rtLink.addEventListener('click', async () => {
        const u = await promptModal('Insertar enlace', 'Pega una dirección web HTTPS para el texto seleccionado.', 'URL HTTPS', 'https://...');
        if (u && /^https?:\/\//i.test(u)) {
          applyRichFormat(richEditorEl, 'createLink', u.trim());
        }
      });
    }
    const btnSuggest = document.getElementById('btnSuggestDesc');
    if (btnSuggest) {
      btnSuggest.addEventListener('click', async () => {
        const title = (document.getElementById('peTitle')?.value || '').trim();
        const cat = (document.getElementById('peCategory')?.value || 'General').trim();
        const priceNum = Number(document.getElementById('pePrice')?.value || 0);
        btnSuggest.disabled = true;
        try {
          let suggestion = '';
          if (state.editingProduct && state.editingProduct.product_id) {
            const r = await api('/store/me/products/' + encodeURIComponent(state.editingProduct.product_id) + '/suggest-description', {
              method: 'POST',
              body: JSON.stringify({ category: cat })
            });
            suggestion = r?.suggestion || '';
          } else {
            if (!title) {
              showToast('Escribe primero el título del producto.');
              return;
            }
            const biz = state.storeData?.store?.title || state.storeData?.merchant_name || 'nuestra tienda';
            suggestion =
              title + ' de ' + biz + ' (' + cat + '). ' +
              (priceNum > 0 ? 'Precio final S/ ' + priceNum.toFixed(2) + ' con IGV y boleta electrónica automática. ' : 'Con IGV y boleta electrónica automática. ') +
              'Disponible para recojo en tienda o delivery coordinado.';
          }
          if (suggestion && richEditorEl) {
            richEditorEl.innerHTML = '<p>' + esc(suggestion) + '</p>';
            state.dirty = true;
            showToast('Descripción sugerida aplicada');
          }
        } catch (ex) {
          showToast(ex.message || 'No se pudo generar la sugerencia');
        } finally {
          btnSuggest.disabled = false;
        }
      });
    }

    const weightUnitEl = document.getElementById('peWeightUnit');
    if (weightUnitEl) {
      weightUnitEl.addEventListener('change', () => {
        const wInp = document.getElementById('peWeight');
        if (wInp) wInp.step = weightUnitEl.value === 'kg' ? '0.01' : '1';
      });
    }

    const btnAddUrl = document.getElementById('btnAddMediaUrl');
    if (btnAddUrl) {
      btnAddUrl.addEventListener('click', async () => {
        const u = await promptModal('Agregar imagen desde URL', 'Ingresa la dirección HTTPS pública de la foto.', 'URL de la imagen', 'https://...');
        if (u && /^https?:\/\//i.test(u.trim())) {
          state.draftPhotos = [...state.draftPhotos, u.trim()].slice(0, 8);
          state.dirty = true;
          syncMediaGalleryDom();
        }
      });
    }
    bindMediaGalleryEvents();

    const addTagFn = () => {
      const inp = document.getElementById('peTagInput');
      if (!inp) return;
      const raw = inp.value.split(',').map((t) => t.trim()).filter(Boolean);
      if (!raw.length) return;
      state.draftTags = Array.from(new Set([...state.draftTags, ...raw])).slice(0, 20);
      inp.value = '';
      state.dirty = true;
      syncTagsDom();
    };
    document.getElementById('btnAddTag')?.addEventListener('click', addTagFn);
    document.getElementById('peTagInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addTagFn();
      }
    });
    syncTagsDom();

    const btnSaveProd = document.getElementById('btnSaveProduct');
    if (btnSaveProd) {
      btnSaveProd.addEventListener('click', async () => {
        btnSaveProd.disabled = true;
        try {
          const name = document.getElementById('peTitle').value.trim();
          const price = Number(document.getElementById('pePrice').value);
          const compareRaw = document.getElementById('peComparePrice').value;
          const richHtml = richEditorEl ? sanitizeRichClient(richEditorEl.innerHTML) : '';
          const plainDesc = richEditorEl ? (richEditorEl.textContent || '').trim() : '';
          const sku = document.getElementById('peSku').value.trim();
          const status = document.getElementById('peStatus').value;
          const hidden = document.getElementById('peHidden').checked;
          const category = document.getElementById('peCategory').value.trim() || 'General';
          const stockRaw = document.getElementById('peStock').value;
          const weightVal = Number(document.getElementById('peWeight').value || 0);
          const weightUnit = document.getElementById('peWeightUnit').value === 'kg' ? 'kg' : 'g';
          const weightGrams = weightUnit === 'kg' ? Math.round(weightVal * 1000) : Math.round(weightVal);
          const agentExcluded = document.getElementById('peAgentExcluded').checked;
          const selectedCols = Array.from(document.querySelectorAll('.pe-col-cb:checked')).map((cb) => cb.value);
          const variants = document
            .getElementById('peVariants')
            .value.split('\n')
            .map((line) => {
              const parts = line.split(':');
              if (parts.length < 2) return null;
              const vName = parts[0].trim();
              const opts = parts.slice(1).join(':').split(',').map((o) => o.trim()).filter(Boolean);
              return vName && opts.length ? { name: vName, options: opts } : null;
            })
            .filter(Boolean);

          const payload = {
            name,
            price_cents: Math.round(price * 100),
            compare_at_price_cents: compareRaw ? Math.round(Number(compareRaw) * 100) : null,
            description: plainDesc,
            rich_description_html: richHtml,
            photos: state.draftPhotos,
            category,
            collections: selectedCols,
            tags: state.draftTags,
            variants,
            stock: stockRaw === '' ? null : Number(stockRaw),
            status,
            visible: status === 'PUBLISHED',
            hidden_from_storefront: hidden,
            weight_grams: weightGrams,
            weight_unit: weightUnit,
            sku: sku || null,
            agent_excluded: agentExcluded
          };

          if (state.editingProduct) {
            await api('/store/me/products/' + encodeURIComponent(state.editingProduct.product_id), { method: 'PUT', body: JSON.stringify(payload) });
            showToast('Producto actualizado');
          } else {
            await api('/store/me/products', { method: 'POST', body: JSON.stringify(payload) });
            showToast('Producto creado');
          }
          state.dirty = false;
          state.view = 'products';
          setHash('products');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
          btnSaveProd.disabled = false;
        }
      });
    }

    // Collections
    const colForm = document.getElementById('colForm');
    if (colForm) {
      colForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/store/me/collections', {
            method: 'POST',
            body: JSON.stringify({
              name: document.getElementById('colName').value.trim(),
              description: document.getElementById('colDesc').value.trim(),
              image_url: document.getElementById('colImg').value.trim() || null
            })
          });
          showToast('Colección creada');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    }
    document.querySelectorAll('[data-del-col]').forEach((b) => {
      b.addEventListener('click', async () => {
        const cname = b.getAttribute('data-del-col-name') || 'esta colección';
        const ok = await confirmModal('Eliminar colección', '¿Eliminar "' + cname + '"? Los productos seguirán en tu catálogo.', 'Eliminar', true);
        if (!ok) return;
        try {
          await api('/store/me/collections/' + encodeURIComponent(b.getAttribute('data-del-col')), { method: 'DELETE' });
          showToast('Colección eliminada');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });

    // Inventory: tracking de cambios masivos ("Guardar todo") + guardado por fila + Exportar CSV
    const updateBulkInvBtn = () => {
      const n = Object.keys(state.dirtyInventory || {}).length;
      const btn = document.getElementById('btnSaveAllInv');
      if (btn) {
        btn.disabled = n === 0;
        btn.textContent = n > 0 ? 'Guardar todo (' + n + ')' : 'Guardar todo';
      }
    };
    document.querySelectorAll('[data-inv-input]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const pid = inp.getAttribute('data-inv-input');
        const prod = (state.storeData?.catalog || []).find((x) => x.product_id === pid);
        const orig = prod && prod.stock !== null && prod.stock !== undefined ? String(prod.stock) : '';
        if (inp.value.trim() !== orig) {
          state.dirtyInventory[pid] = inp.value.trim() === '' ? null : Number(inp.value.trim());
          inp.classList.add('is-dirty');
        } else {
          delete state.dirtyInventory[pid];
          inp.classList.remove('is-dirty');
        }
        updateBulkInvBtn();
      });
    });
    const btnSaveAllInv = document.getElementById('btnSaveAllInv');
    if (btnSaveAllInv) {
      btnSaveAllInv.addEventListener('click', async () => {
        const updates = Object.entries(state.dirtyInventory || {}).map(([product_id, stock]) => ({ product_id, stock }));
        if (!updates.length) return;
        btnSaveAllInv.disabled = true;
        btnSaveAllInv.textContent = 'Guardando…';
        try {
          const r = await api('/store/me/inventory/bulk', {
            method: 'PUT',
            body: JSON.stringify({ updates })
          });
          state.dirtyInventory = {};
          showToast('Stock actualizado en ' + (r.updated || updates.length) + ' productos');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
          updateBulkInvBtn();
        }
      });
    }
    document.getElementById('btnExportInvCsv')?.addEventListener('click', () => {
      const items = state.storeData?.catalog || [];
      downloadCsvFile(
        'kuota-inventario.csv',
        ['Producto', 'SKU', 'Reservado', 'Disponible', 'Stock_Total'],
        items.map((p) => [p.name, p.sku || '', Number(p.reserved_stock || 0), p.available_stock === null ? 'Ilimitado' : p.available_stock, p.stock === null ? 'Ilimitado' : p.stock])
      );
      showToast('Inventario exportado en CSV');
    });
    document.querySelectorAll('[data-save-inv]').forEach((b) => {
      b.addEventListener('click', async () => {
        const pid = b.getAttribute('data-save-inv');
        const raw = document.getElementById('inv-' + pid).value;
        try {
          await api('/store/me/products/' + encodeURIComponent(pid), {
            method: 'PUT',
            body: JSON.stringify({ stock: raw === '' ? null : Number(raw) })
          });
          delete state.dirtyInventory[pid];
          showToast('Stock actualizado');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });

    // Orders: búsqueda, filtros, paginación real y Exportar CSV
    const reloadOrdersView = async () => {
      try {
        await fetchOrdersPage();
        render();
      } catch (ex) {
        showToast(ex.message);
      }
    };
    document.getElementById('btnRefreshOrders')?.addEventListener('click', reloadOrdersView);
    document.getElementById('btnExportOrdersCsv')?.addEventListener('click', () => {
      downloadCsvFile(
        'kuota-pedidos.csv',
        ['ID', 'Fecha', 'Comprador', 'Celular', 'Canal', 'Estado', 'Total_PEN', 'Boleta', 'Entrega'],
        (state.orders || []).map((o) => [
          o.id,
          o.created_at || '',
          o.buyer_name || 'Cliente',
          o.buyer_phone || '',
          o.channel || '',
          o.status || '',
          (Number(o.total_cents || 0) / 100).toFixed(2),
          o.boleta_number || '',
          o.delivery_type || ''
        ])
      );
      showToast('Pedidos exportados en CSV');
    });
    document.querySelectorAll('[data-ord-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.orderStatusFilter = b.getAttribute('data-ord-filter') || 'ALL';
        state.ordersOffset = 0;
        void reloadOrdersView();
      });
    });
    const ordChSel = document.getElementById('ordChannelFilter');
    if (ordChSel) {
      ordChSel.addEventListener('change', () => {
        state.orderChannelFilter = ordChSel.value || 'ALL';
        state.ordersOffset = 0;
        void reloadOrdersView();
      });
    }
    const ordSearchInp = document.getElementById('ordSearchInput');
    if (ordSearchInp) {
      let ordSearchTimer = null;
      ordSearchInp.addEventListener('input', () => {
        state.orderSearch = ordSearchInp.value;
        state.ordersOffset = 0;
        clearTimeout(ordSearchTimer);
        ordSearchTimer = setTimeout(() => void reloadOrdersView(), 320);
      });
    }
    document.getElementById('btnOrdPrev')?.addEventListener('click', () => {
      state.ordersOffset = Math.max(0, state.ordersOffset - state.ordersLimit);
      void reloadOrdersView();
    });
    document.getElementById('btnOrdNext')?.addEventListener('click', () => {
      if (!state.ordersHasMore) return;
      state.ordersOffset += state.ordersLimit;
      void reloadOrdersView();
    });
    document.querySelectorAll('[data-ord-detail]').forEach((b) => {
      b.addEventListener('click', () => {
        const oid = b.getAttribute('data-ord-detail');
        const found = (state.orders || []).find((o) => o.id === oid);
        if (found) showOrderDetailModal(found);
      });
    });
    document.querySelectorAll('[data-ord-act]').forEach((b) => {
      b.addEventListener('click', async () => {
        const act = b.getAttribute('data-ord-act');
        const oid = b.getAttribute('data-ord-id');
        try {
          let body = {};
          if (act === 'deliver') {
            const code = await promptModal('Validar entrega', 'Pide al comprador su código de entrega de 6 caracteres.', 'Código de entrega', 'ABC123');
            if (!code) return;
            body = { delivery_code: code.trim().toUpperCase() };
          } else if (act === 'reject') {
            const reason = await promptModal('Rechazar pedido', 'Indica el motivo del rechazo para notificar al comprador.', 'Motivo', 'Sin stock disponible', 'Sin disponibilidad');
            if (!reason) return;
            body = { reason };
          }
          await api('/store/me/orders/' + encodeURIComponent(oid) + '/' + act, { method: 'POST', body: JSON.stringify(body) });
          showToast('Pedido actualizado');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });

    // Customers CSV export
    document.getElementById('btnExportCustomersCsv')?.addEventListener('click', () => {
      const rows = computeCustomerRows();
      downloadCsvFile(
        'kuota-clientes.csv',
        ['Nombre', 'Celular', 'Pedidos_Pagados', 'Pedidos_Totales', 'Total_Comprado_PEN'],
        rows.map((c) => [c.name, c.phone, c.paidOrders, c.totalOrders, (Number(c.spent || 0) / 100).toFixed(2)])
      );
      showToast('Clientes exportados en CSV');
    });

    // Finances range selector
    document.querySelectorAll('[data-fin-days]').forEach((b) => {
      b.addEventListener('click', () => {
        const d = Number(b.getAttribute('data-fin-days') || 30);
        void loadAnalytics(d);
      });
    });

    // Refunds
    document.getElementById('btnRefreshRefunds')?.addEventListener('click', loadStudioData);
    document.querySelectorAll('[data-ref-act]').forEach((b) => {
      b.addEventListener('click', async () => {
        const decision = b.getAttribute('data-ref-act');
        const refId = b.getAttribute('data-ref-id');
        const ordId = b.getAttribute('data-ref-order');
        if (decision === 'REJECT') {
          const reason = await promptModal('Rechazar devolución', 'Indica el motivo por el cual no aplica la devolución.', 'Respuesta al cliente', 'Fuera de política de 7 días');
          if (!reason) return;
          try {
            await api('/store/me/orders/' + encodeURIComponent(ordId) + '/refunds/' + encodeURIComponent(refId) + '/resolve', {
              method: 'POST',
              body: JSON.stringify({ decision: 'REJECT', response: reason })
            });
            showToast('Devolución rechazada');
            await loadStudioData();
          } catch (ex) {
            showToast(ex.message);
          }
          return;
        }
        openModal({
          title: 'Aprobar devolución y emitir Nota de Crédito',
          desc: 'Registra la constancia de tu devolución (Yape o transferencia). Kuota generará la Nota de Crédito NC01 automáticamente.',
          bodyHtml:
            '<div class="field"><label for="refChannel">Canal de devolución</label><select class="select" id="refChannel"><option value="YAPE">Yape</option><option value="TRANSFER">Transferencia bancaria</option></select></div>' +
            '<div class="field"><label for="refProof">Número de operación / constancia</label><input class="input" id="refProof" placeholder="Ej. OP-9283741" /></div>' +
            '<div class="field field-last"><label for="refResp">Nota para el cliente (opcional)</label><input class="input" id="refResp" value="Devolución completada con constancia" /></div>',
          buttons: [
            { label: 'Cancelar', cls: 'btn btn-outline', onClick: closeModal },
            {
              label: 'Confirmar devolución',
              cls: 'btn btn-primary',
              onClick: async (btn) => {
                const proofRef = (document.getElementById('refProof')?.value || '').trim();
                const proofChannel = document.getElementById('refChannel')?.value || 'YAPE';
                const response = (document.getElementById('refResp')?.value || '').trim();
                if (proofRef.length < 3) {
                  showToast('Ingresa el número de operación (mín. 3 caracteres)');
                  return;
                }
                btn.disabled = true;
                try {
                  const res = await api('/store/me/orders/' + encodeURIComponent(ordId) + '/refunds/' + encodeURIComponent(refId) + '/resolve', {
                    method: 'POST',
                    body: JSON.stringify({ decision: 'APPROVE', proof_channel: proofChannel, proof_ref: proofRef, response })
                  });
                  closeModal();
                  showToast('Reembolso aprobado · ' + (res.credit_note_number || 'NC emitida'));
                  await loadStudioData();
                } catch (ex) {
                  showToast(ex.message);
                  btn.disabled = false;
                }
              }
            }
          ]
        });
      });
    });

    // KPI Vertical Slot Odometer (tabular-nums, respeta prefers-reduced-motion)
    document.querySelectorAll('[data-count-pen], [data-count-int]').forEach((el) => {
      const isPen = el.hasAttribute('data-count-pen');
      const target = Number(el.getAttribute(isPen ? 'data-count-pen' : 'data-count-int') || 0);
      if (!Number.isFinite(target)) return;
      const formatted = isPen ? fmt(target) : String(target);
      if (target <= 0) {
        el.textContent = formatted;
        return;
      }
      mountOdometer(el, formatted);
    });

    // Agentic Workflow Blueprint Simulator (Thinking Sphere + Live Tool Rail)
    const simBox = document.getElementById('agentSimBox');
    let simTimers = [];
    function runAgentSim() {
      simTimers.forEach(clearTimeout);
      simTimers = [];
      if (!simBox) return;
      const firstProd = (state.storeData?.catalog || [])[0];
      const pName = firstProd ? firstProd.name : 'Producto de tu catálogo';
      const pPrice = firstProd ? fmt(firstProd.price_cents) : 'S/ 89.00';
      const stName = state.storeData?.store?.title || state.storeData?.merchant_name || 'Tu tienda Kuota';
      const slugName = state.storeData?.store?.slug || 'tu-tienda';
      simBox.innerHTML =
        '<div class="agent-bp">' +
        '<div class="agent-bp-head">' +
        '<div class="agent-bp-brand">' +
        '<div class="agent-orb" id="simOrb" aria-hidden="true"><span class="agent-orb-core"></span></div>' +
        '<div><div class="agent-bp-title">Agente de Compras · UCP + MCP</div><div class="agent-bp-sub">Ejecución en vivo contra /t/' + esc(slugName) + '</div></div>' +
        '</div>' +
        '<span class="agent-status-pill" id="simStatusPill"><span class="agent-status-dot"></span><span id="simStatusTxt">Ejecutando…</span></span>' +
        '</div>' +
        '<div class="agent-rail" id="simRail"></div>' +
        '</div>';

      const steps = [
        {
          delay: 140,
          chip: 'intent://buyer',
          lat: '0.1s',
          status: 'Analizando pedido…',
          body: 'Cliente solicita <strong>' + esc(pName) + '</strong> con entrega hoy en Lima.'
        },
        {
          delay: 820,
          chip: 'mcp://catalog.search',
          lat: '184ms',
          status: 'Verificando stock MCP…',
          body: '<strong>' + esc(stName) + '</strong> confirma stock real de <strong>' + esc(pName) + '</strong> a <strong>' + esc(pPrice) + '</strong> (IGV incluido).'
        },
        {
          delay: 1620,
          chip: 'ucp://checkout.create',
          lat: '240ms',
          status: 'Emitiendo código 360 Pay…',
          body: 'Sesión UCP creada sin custodia · Link de pago Yape/Plin/tarjeta enviado al comprador.'
        },
        {
          delay: 2480,
          chip: 'sunat://boleta.settled',
          lat: '✓ 420ms',
          status: 'Pedido liquidado',
          done: true,
          body: 'Pago confirmado · Boleta electrónica emitida · Stock descontado al instante en tu app Kuota.'
        }
      ];

      steps.forEach((st) => {
        simTimers.push(
          setTimeout(() => {
            const rail = document.getElementById('simRail');
            if (!rail) return;
            const node = document.createElement('div');
            node.className = 'agent-step' + (st.done ? ' step-done' : '');
            node.innerHTML =
              '<div class="agent-step-top"><span class="agent-tool-chip">' + esc(st.chip) + '</span><span class="agent-step-lat">' + esc(st.lat) + '</span></div>' +
              '<div class="agent-step-body">' + st.body + '</div>';
            rail.appendChild(node);
            const pillTxt = document.getElementById('simStatusTxt');
            const pill = document.getElementById('simStatusPill');
            const orb = document.getElementById('simOrb');
            if (pillTxt) pillTxt.textContent = st.status;
            if (st.done) {
              if (pill) pill.classList.add('ok');
              if (orb) orb.classList.add('settled');
            }
          }, st.delay)
        );
      });
    }
    if (simBox) {
      runAgentSim();
      document.getElementById('btnReplaySim')?.addEventListener('click', runAgentSim);
    }

    // Theme Customizer + Custom Sections + real-time postMessage preview
    const themeForm = document.getElementById('themeEditorForm');
    if (themeForm) {
      themeForm.addEventListener('input', pushLiveThemePreview);
      themeForm.addEventListener('change', pushLiveThemePreview);
      document.getElementById('previewIframe')?.addEventListener('load', pushLiveThemePreview);
    }
    bindCustomSectionsEvents();
    document.getElementById('btnAddCustomSection')?.addEventListener('click', () => {
      readCustomSectionsFromDom();
      if (state.draftSections.length >= 8) {
        showToast('Máximo 8 secciones personalizadas.');
        return;
      }
      state.draftSections.push({
        id: 'sec_' + Date.now().toString(36),
        kind: 'BENEFITS',
        title: '¿Por qué comprar en nuestra tienda?',
        body: '',
        items: [
          { title: 'Envío rápido', text: 'Despachos el mismo día en Lima Metropolitana' },
          { title: 'Pago verificado', text: 'Aceptamos Yape, Plin y tarjetas con boleta automática' }
        ]
      });
      state.dirty = true;
      syncCustomSectionsDom();
    });

    document.getElementById('thBannerFile')?.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      showToast('Subiendo banner…');
      try {
        const url = await uploadHostedImage(f, 1400);
        const inp = document.getElementById('thBanner');
        if (inp) inp.value = url;
        state.dirty = true;
        pushLiveThemePreview();
        showToast('Banner alojado en Kuota');
      } catch (ex) {
        showToast(ex.message);
      }
    });
    document.getElementById('btnPresetKuota')?.addEventListener('click', () => {
      const map = { thColor: '#1A3BB0', thAccent: '#0B2545', thBg: '#E6EDFD' };
      Object.keys(map).forEach((k) => {
        const inp = document.getElementById(k);
        const lbl = document.getElementById(k + 'Val');
        if (inp) inp.value = map[k];
        if (lbl) lbl.textContent = map[k];
      });
      state.dirty = true;
      pushLiveThemePreview();
      showToast('Paleta oficial Kuota aplicada en vista previa. Guarda para publicar.');
    });
    ['thColor', 'thAccent', 'thBg'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => {
          const lbl = document.getElementById(id + 'Val');
          if (lbl) lbl.textContent = el.value;
        });
      }
    });
    const prevDesk = document.getElementById('btnPrevDesk');
    const prevMob = document.getElementById('btnPrevMob');
    const applyPreviewMode = (mode) => {
      state.previewMode = mode;
      const ifr = document.getElementById('previewIframe');
      if (ifr) ifr.classList.toggle('mobile', mode === 'mobile');
      if (prevDesk) {
        prevDesk.classList.toggle('btn-primary', mode === 'desktop');
        prevDesk.classList.toggle('btn-outline', mode !== 'desktop');
      }
      if (prevMob) {
        prevMob.classList.toggle('btn-primary', mode === 'mobile');
        prevMob.classList.toggle('btn-outline', mode !== 'mobile');
      }
    };
    prevDesk?.addEventListener('click', () => applyPreviewMode('desktop'));
    prevMob?.addEventListener('click', () => applyPreviewMode('mobile'));

    const btnSaveTheme = document.getElementById('btnSaveTheme');
    if (btnSaveTheme) {
      btnSaveTheme.addEventListener('click', async () => {
        btnSaveTheme.disabled = true;
        try {
          await api('/store/me', { method: 'PUT', body: JSON.stringify(collectThemeDraft()) });
          state.dirty = false;
          state.previewBump = Date.now();
          showToast('Diseño web guardado y publicado en vivo');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
          btnSaveTheme.disabled = false;
        }
      });
    }

    // Marketing & SEO
    document.getElementById('btnSaveMarketing')?.addEventListener('click', async () => {
      try {
        await api('/store/me', {
          method: 'PUT',
          body: JSON.stringify({
            seo_title: document.getElementById('mkSeoTitle').value.trim(),
            seo_description: document.getElementById('mkSeoDesc').value.trim(),
            agents_mode: document.getElementById('mkAgentsMode').value,
            agent_max_order_cents: Math.round(Number(document.getElementById('mkMaxOrder').value || 2000) * 100)
          })
        });
        state.dirty = false;
        showToast('SEO y configuración de agentes IA guardados');
        await loadStudioData();
      } catch (ex) {
        showToast(ex.message);
      }
    });

    // Cobrar con Link 360 Pay (cotización en vivo, creación con step-up PIN si aplica, emisión y cancelación)
    document.getElementById('btnRefreshLinks')?.addEventListener('click', () => void loadPaymentLinksOverview());
    const plAmountEl = document.getElementById('plAmount');
    if (plAmountEl) {
      let quoteTimer = null;
      plAmountEl.addEventListener('input', () => {
        clearTimeout(quoteTimer);
        const pen = Number(plAmountEl.value || 0);
        const cents = Math.round(pen * 100);
        if (!Number.isFinite(cents) || cents < 1000) {
          const qa = document.getElementById('plQAmount');
          const qf = document.getElementById('plQFee');
          const qn = document.getElementById('plQNet');
          if (qa) qa.textContent = 'S/ 0.00';
          if (qf) qf.textContent = 'S/ 0.00';
          if (qn) qn.textContent = 'S/ 0.00';
          return;
        }
        quoteTimer = setTimeout(async () => {
          try {
            const q = await api('/payment-links/quote', { method: 'POST', body: JSON.stringify({ amount_cents: cents }) });
            const qa = document.getElementById('plQAmount');
            const qf = document.getElementById('plQFee');
            const qn = document.getElementById('plQNet');
            if (qa) qa.textContent = fmt(q.amount_cents);
            if (qf) qf.textContent = fmt(q.fee_cents);
            if (qn) qn.textContent = fmt(q.net_cents);
          } catch {
            /* noop */
          }
        }, 220);
      });
    }
    const createPayLinkForm = document.getElementById('createPayLinkForm');
    if (createPayLinkForm) {
      createPayLinkForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const amountCents = Math.round(Number(document.getElementById('plAmount')?.value || 0) * 100);
        const concept = (document.getElementById('plConcept')?.value || '').trim();
        const custName = (document.getElementById('plCustName')?.value || '').trim();
        const custPhone = (document.getElementById('plCustPhone')?.value || '').replace(/\D/g, '').slice(-9);
        if (!Number.isFinite(amountCents) || amountCents < 1000) {
          showToast('El monto mínimo por link 360 Pay es S/ 10.00');
          return;
        }
        if (!concept) {
          showToast('Ingresa el concepto del cobro');
          return;
        }
        const btn = document.getElementById('btnCreatePayLink');
        if (btn) {
          btn.disabled = true;
          btn.textContent = 'Generando link…';
        }
        try {
          const idempKey = 'stpl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
          let draft;
          try {
            draft = await api('/payment-links', {
              method: 'POST',
              headers: { 'Idempotency-Key': idempKey },
              body: JSON.stringify({ amount_cents: amountCents, concept })
            });
          } catch (ex) {
            if (ex && ex.code === 'STEP_UP_REQUIRED') {
              const stepInfo = ex.data && ex.data.error && ex.data.error.step_up;
              const pin = await promptModal(
                'Confirmación de seguridad (PIN)',
                (stepInfo && stepInfo.summary) || 'Confirma este link de cobro de ' + fmt(amountCents) + ' con tu PIN de 6 dígitos.',
                'PIN de seguridad (6 dígitos)',
                '••••••',
                '',
                'password'
              );
              if (!pin || !/^\d{6}$/.test(pin)) {
                showToast('Operación cancelada');
                return;
              }
              const grant = await api('/auth/step-up', {
                method: 'POST',
                body: JSON.stringify({
                  pin,
                  action: (stepInfo && stepInfo.action) || 'CREATE_LINK',
                  params: (stepInfo && stepInfo.params) || { amount_cents: amountCents }
                })
              });
              draft = await api('/payment-links', {
                method: 'POST',
                headers: {
                  'Idempotency-Key': idempKey + '_su',
                  'X-Step-Up-Token': grant.step_up_token
                },
                body: JSON.stringify({ amount_cents: amountCents, concept })
              });
            } else {
              throw ex;
            }
          }

          if (draft && draft.id && (custName || custPhone)) {
            await api('/payment-links/' + encodeURIComponent(draft.id) + '/customer', {
              method: 'PATCH',
              body: JSON.stringify({
                customer_name: custName || null,
                customer_phone: custPhone.length === 9 ? '+51' + custPhone : null
              })
            }).catch(() => {});
          }

          let issued = draft;
          if (draft && draft.id && draft.status === 'DRAFT') {
            issued = await api('/payment-links/' + encodeURIComponent(draft.id) + '/issue', {
              method: 'POST',
              body: '{}'
            });
          }
          state.lastCreatedLink = issued;
          showToast('Link de cobro 360 Pay emitido y activo');
          await loadPaymentLinksOverview();
        } catch (ex) {
          showToast(ex.message || 'No se pudo generar el link de cobro');
        } finally {
          if (btn) {
            btn.disabled = false;
            btn.textContent = 'Generar y activar link de cobro →';
          }
        }
      });
    }
    document.querySelectorAll('[data-cancel-link]').forEach((b) => {
      b.addEventListener('click', async () => {
        const lid = b.getAttribute('data-cancel-link');
        const ok = await confirmModal('Cancelar link de cobro', '¿Anular este link de pago 360 Pay? El cliente ya no podrá pagarlo.', 'Anular link', true);
        if (!ok) return;
        try {
          await api('/payment-links/' + encodeURIComponent(lid) + '/cancel', { method: 'POST', body: '{}' });
          showToast('Link cancelado');
          await loadPaymentLinksOverview();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });

    // Settings + Logo Upload + Delivery Methods editor
    document.getElementById('stLogoFile')?.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      showToast('Subiendo logo…');
      try {
        const url = await uploadHostedImage(f, 512);
        const inp = document.getElementById('stLogo');
        if (inp) inp.value = url;
        state.dirty = true;
        showToast('Logo alojado en Kuota');
      } catch (ex) {
        showToast(ex.message);
      }
    });
    document.getElementById('btnSaveSettings')?.addEventListener('click', async () => {
      try {
        await api('/store/me', {
          method: 'PUT',
          body: JSON.stringify({
            title: document.getElementById('stTitle').value.trim(),
            slug: document.getElementById('stSlug').value.trim(),
            tagline: document.getElementById('stTagline').value.trim(),
            logo_url: document.getElementById('stLogo').value.trim(),
            whatsapp_phone: document.getElementById('stWa').value.trim(),
            schedule_text: document.getElementById('stSched').value.trim(),
            return_window_days: Number(document.getElementById('stRetDays').value || 7),
            return_policy_text: document.getElementById('stRetPolicy').value.trim()
          })
        });
        state.dirty = false;
        showToast('Configuración guardada');
        await loadStudioData();
      } catch (ex) {
        showToast(ex.message);
      }
    });
    const btnSaveDel = document.getElementById('btnSaveDelivery');
    if (btnSaveDel) {
      btnSaveDel.addEventListener('click', async () => {
        const cards = Array.from(document.querySelectorAll('.del-card[data-del-type]'));
        const methods = cards.map((card) => {
          const type = card.getAttribute('data-del-type');
          const active = Boolean(card.querySelector('.del-active')?.checked);
          const label = (card.querySelector('.del-label')?.value || '').trim();
          const feePen = Number(card.querySelector('.del-fee')?.value || 0);
          const etaText = (card.querySelector('.del-eta')?.value || '').trim();
          const zonesRaw = (card.querySelector('.del-zones')?.value || '').trim();
          return {
            type,
            active,
            label,
            fee_cents: type === 'PICKUP' ? 0 : Math.max(0, Math.round(feePen * 100)),
            eta_text: etaText,
            zones: zonesRaw ? zonesRaw.split(',').map((z) => z.trim()).filter(Boolean) : []
          };
        });
        if (!methods.some((m) => m.active)) {
          showToast('Mantén al menos un método de entrega activo.');
          return;
        }
        btnSaveDel.disabled = true;
        try {
          await api('/store/me/delivery', { method: 'PUT', body: JSON.stringify({ methods }) });
          state.dirty = false;
          showToast('Métodos de entrega actualizados');
          await loadStudioData();
        } catch (ex) {
          showToast(ex.message);
          btnSaveDel.disabled = false;
        }
      });
    }
    document.getElementById('btnPauseStore')?.addEventListener('click', async () => {
      try {
        await api('/store/me/pause', { method: 'POST' });
        showToast('Tienda pausada');
        await loadStudioData();
      } catch (ex) {
        showToast(ex.message);
      }
    });
    document.getElementById('btnPublishStore')?.addEventListener('click', async () => {
      try {
        await api('/store/me/publish', { method: 'POST' });
        showToast('Tienda publicada en vivo');
        await loadStudioData();
      } catch (ex) {
        showToast(ex.message);
      }
    });
    document.getElementById('btnSaveBilling')?.addEventListener('click', async () => {
      const btn = document.getElementById('btnSaveBilling');
      if (btn) btn.disabled = true;
      try {
        const body = {
          billing_series: (document.getElementById('stBilSeries')?.value || 'B001').trim().toUpperCase(),
          billing_email: (document.getElementById('stBilEmail')?.value || '').trim(),
          billing_enabled: Boolean(document.getElementById('stBilEnabled')?.checked)
        };
        const oseUrl = (document.getElementById('stOseUrl')?.value || '').trim();
        const oseToken = (document.getElementById('stOseToken')?.value || '').trim();
        const oseProv = (document.getElementById('stOseProvider')?.value || 'NUBEFACT').trim();
        if (oseUrl || oseToken) {
          body.ose_provider = oseProv;
          body.ose_api_url = oseUrl;
          if (oseToken) body.ose_api_token = oseToken;
        }
        state.billingData = await api('/merchants/me/billing', { method: 'PUT', body: JSON.stringify(body) });
        state.dirty = false;
        showToast('Configuración SUNAT / OSE guardada');
        render();
      } catch (ex) {
        showToast(ex.message);
        if (btn) btn.disabled = false;
      }
    });
    document.getElementById('btnClearOse')?.addEventListener('click', async () => {
      const ok = await confirmModal('Desconectar OSE propio', '¿Quitar tu URL y token OSE propio? Seguirás usando el emisor configurado por defecto en Kuota.', 'Desconectar', true);
      if (!ok) return;
      try {
        state.billingData = await api('/merchants/me/billing', { method: 'PUT', body: JSON.stringify({ clear_ose: true }) });
        showToast('OSE propio desconectado');
        render();
      } catch (ex) {
        showToast(ex.message);
      }
    });

    // Centro de Control MCP / OAuth 2.1
    document.getElementById('btnRefreshMcp')?.addEventListener('click', async () => {
      try {
        state.mcpData = await api('/store/me/mcp-connectors');
        render();
        showToast('Sesiones MCP actualizadas');
      } catch (ex) {
        showToast(ex.message);
      }
    });
    document.querySelectorAll('[data-revoke-mcp]').forEach((b) => {
      b.addEventListener('click', async () => {
        const cid = b.getAttribute('data-revoke-mcp');
        const cname = b.getAttribute('data-revoke-name') || 'este agente';
        const ok = await confirmModal(
          'Revocar acceso MCP',
          '¿Revocar acceso de "' + cname + '"? Sus tokens OAuth 2.1 dejarán de funcionar de inmediato.',
          'Revocar acceso',
          true
        );
        if (!ok) return;
        try {
          await api('/store/me/mcp-connectors/' + encodeURIComponent(cid), { method: 'DELETE' });
          showToast('Acceso revocado para ' + cname);
          state.mcpData = await api('/store/me/mcp-connectors');
          render();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });
    const btnCreateMcp = document.getElementById('btnCreateMcpToken');
    if (btnCreateMcp) {
      btnCreateMcp.addEventListener('click', async () => {
        const clientName = (document.getElementById('mcpClientName')?.value || '').trim() || 'Cliente MCP Studio';
        const pin = (document.getElementById('mcpCreatePin')?.value || '').trim();
        if (!/^\d{6}$/.test(pin)) {
          showToast('Ingresa tu PIN de 6 dígitos');
          return;
        }
        btnCreateMcp.disabled = true;
        try {
          const created = await api('/store/me/mcp-connectors', {
            method: 'POST',
            body: JSON.stringify({ client_name: clientName, pin })
          });
          state.lastCreatedMcpToken = created;
          state.mcpData = await api('/store/me/mcp-connectors');
          showToast('Llave kmc_ creada. Cópiala ahora.');
          render();
        } catch (ex) {
          showToast(ex.message);
          btnCreateMcp.disabled = false;
        }
      });
    }
    const btnRevokeAll = document.getElementById('btnRevokeAllMcp');
    if (btnRevokeAll) {
      btnRevokeAll.addEventListener('click', async () => {
        const pin = (document.getElementById('mcpRevokeAllPin')?.value || '').trim();
        if (!/^\d{6}$/.test(pin)) {
          showToast('Ingresa tu PIN de 6 dígitos');
          return;
        }
        const ok = await confirmModal(
          'Revocación de emergencia',
          '¿Desconectar todos los LLMs activos y revocar sus refresh tokens OAuth 2.1?',
          'Revocar todos',
          true
        );
        if (!ok) return;
        btnRevokeAll.disabled = true;
        try {
          const res = await api('/store/me/mcp-connectors/revoke-all', {
            method: 'POST',
            body: JSON.stringify({ pin })
          });
          state.lastCreatedMcpToken = null;
          state.mcpData = await api('/store/me/mcp-connectors');
          showToast('Se revocaron ' + (res.revoked_count || 0) + ' accesos MCP');
          render();
        } catch (ex) {
          showToast(ex.message);
          btnRevokeAll.disabled = false;
        }
      });
    }

    // Conciliación Bancaria en Tiempo Real + subida de archivo CSV
    document.getElementById('recCsvFile')?.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const ta = document.getElementById('recCsvInput');
        if (ta) ta.value = String(reader.result || '');
        showToast('Archivo CSV cargado. Haz clic en "Importar y conciliar ahora".');
      };
      reader.readAsText(f, 'UTF-8');
    });
    const btnRunRec = document.getElementById('btnRunReconcile');
    if (btnRunRec) {
      btnRunRec.addEventListener('click', async () => {
        btnRunRec.disabled = true;
        try {
          const r = await api('/merchants/me/reconciliation/run', { method: 'POST', body: '{}' });
          state.recData = await api('/merchants/me/reconciliation/overview');
          showToast('Cruce completado: ' + (r.auto_matched || 0) + ' conciliados');
          render();
        } catch (ex) {
          showToast(ex.message);
          btnRunRec.disabled = false;
        }
      });
    }
    const btnImpCsv = document.getElementById('btnImportBankCsv');
    if (btnImpCsv) {
      btnImpCsv.addEventListener('click', async () => {
        const csv = (document.getElementById('recCsvInput')?.value || '').trim();
        const default_bank = document.getElementById('recDefaultBank')?.value || 'BCP';
        if (!csv) {
          showToast('Sube un archivo CSV o pega el texto de tu estado de cuenta');
          return;
        }
        btnImpCsv.disabled = true;
        try {
          const r = await api('/merchants/me/reconciliation/statements/import', {
            method: 'POST',
            body: JSON.stringify({ csv, default_bank })
          });
          state.recData = await api('/merchants/me/reconciliation/overview');
          showToast('Importados ' + (r.imported || 0) + ' abonos · ' + (r.reconciliation?.auto_matched || 0) + ' conciliados');
          render();
        } catch (ex) {
          showToast(ex.message);
          btnImpCsv.disabled = false;
        }
      });
    }
    document.querySelectorAll('[data-approve-vch]').forEach((b) => {
      b.addEventListener('click', async () => {
        const vid = b.getAttribute('data-approve-vch');
        try {
          await api('/merchants/me/reconciliation/vouchers/' + encodeURIComponent(vid) + '/approve', { method: 'POST', body: '{}' });
          state.recData = await api('/merchants/me/reconciliation/overview');
          showToast('Voucher aprobado y conciliado');
          render();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });
    document.querySelectorAll('[data-reject-vch]').forEach((b) => {
      b.addEventListener('click', async () => {
        const vid = b.getAttribute('data-reject-vch');
        try {
          await api('/merchants/me/reconciliation/vouchers/' + encodeURIComponent(vid) + '/reject', { method: 'POST', body: '{}' });
          state.recData = await api('/merchants/me/reconciliation/overview');
          showToast('Voucher rechazado');
          render();
        } catch (ex) {
          showToast(ex.message);
        }
      });
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.mobileMenuOpen) toggleMobileDrawer(false);
  });

  // Arranque: comprobar sesión activa mediante cookie HttpOnly solo cuando hubo sesión previa
  async function bootStudio() {
    if (!hasStoredSessionHint()) {
      state.booting = false;
      setSessionMeta(null);
      render();
      return;
    }
    render();
    try {
      const me = await api('/auth/me');
      if (me && me.merchant_id) {
        setSessionMeta({ merchant_id: me.merchant_id, business_name: me.business_name || null });
        state.booting = false;
        await loadStudioData();
        return;
      }
    } catch {
      const refreshed = await refreshSessionToken();
      if (refreshed) {
        try {
          const me2 = await api('/auth/me');
          if (me2 && me2.merchant_id) {
            setSessionMeta({ merchant_id: me2.merchant_id, business_name: me2.business_name || null });
            state.booting = false;
            await loadStudioData();
            return;
          }
        } catch {
          /* noop */
        }
      }
    }
    state.booting = false;
    setSessionMeta(null);
    render();
  }

  void bootStudio();
