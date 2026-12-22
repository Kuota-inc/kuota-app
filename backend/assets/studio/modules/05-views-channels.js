  // ── Módulo 05: Personalizador + Secciones Personalizadas, Marketing, MCP, Cobrar con Link 360 Pay y Configuración ──
  function renderCustomSectionsEditorInner() {
    const list = Array.isArray(state.draftSections) ? state.draftSections : [];
    if (!list.length) {
      return '<p class="help-text">Agrega bloques de Beneficios, Preguntas frecuentes, Testimonios o un Banner destacado que aparecerán en tu tienda web.</p>';
    }
    return list
      .map((sec, idx) => {
        const itemsText = Array.isArray(sec.items)
          ? sec.items.map((it) => (it.title || '') + (it.text ? ' | ' + it.text : '')).join('\n')
          : '';
        return (
          '<div class="csec-editor-card" data-csec-idx="' + idx + '">' +
          '<div class="csec-editor-head">' +
          '<select class="select csec-kind" aria-label="Tipo de sección">' +
          '<option value="BENEFITS"' + (sec.kind === 'BENEFITS' ? ' selected' : '') + '>Beneficios (tarjetas)</option>' +
          '<option value="FAQ"' + (sec.kind === 'FAQ' ? ' selected' : '') + '>Preguntas frecuentes (FAQ)</option>' +
          '<option value="TESTIMONIALS"' + (sec.kind === 'TESTIMONIALS' ? ' selected' : '') + '>Testimonios</option>' +
          '<option value="BANNER"' + (sec.kind === 'BANNER' ? ' selected' : '') + '>Banner informativo</option>' +
          '</select>' +
          '<div class="row-nowrap">' +
          (idx > 0 ? '<button type="button" class="btn btn-outline btn-sm" data-csec-mv="' + idx + '" data-csec-dir="-1" title="Subir">↑</button>' : '') +
          (idx < list.length - 1 ? '<button type="button" class="btn btn-outline btn-sm" data-csec-mv="' + idx + '" data-csec-dir="1" title="Bajar">↓</button>' : '') +
          '<button type="button" class="btn btn-danger-outline btn-sm" data-csec-rm="' + idx + '">Quitar</button>' +
          '</div></div>' +
          '<div class="field"><label>Título</label><input class="input csec-title-inp" value="' + esc(sec.title || '') + '" placeholder="Ej. ¿Por qué elegirnos?" /></div>' +
          '<div class="field"><label>Texto introductorio (opcional)</label><input class="input csec-body-inp" value="' + esc(sec.body || '') + '" placeholder="Envíos rápidos a todo Lima y provincias" /></div>' +
          (sec.kind !== 'BANNER'
            ? '<div class="field field-last"><label>Ítems (uno por línea: Título | Descripción)</label>' +
              '<textarea class="textarea csec-items-inp" rows="3" placeholder="Envío hoy | Recibe en 2 a 4 horas en Lima&#10;Pago seguro | Yape, Plin o tarjeta con boleta">' + esc(itemsText) + '</textarea></div>'
            : '') +
          '</div>'
        );
      })
      .join('');
  }

  function readCustomSectionsFromDom() {
    const cards = Array.from(document.querySelectorAll('.csec-editor-card[data-csec-idx]'));
    if (!cards.length) return state.draftSections || [];
    const out = cards.map((card, i) => {
      const kind = card.querySelector('.csec-kind')?.value || 'BANNER';
      const title = (card.querySelector('.csec-title-inp')?.value || '').trim();
      const body = (card.querySelector('.csec-body-inp')?.value || '').trim();
      const rawItems = (card.querySelector('.csec-items-inp')?.value || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 6)
        .map((line) => {
          const parts = line.split('|');
          return {
            title: (parts[0] || '').trim(),
            text: parts.slice(1).join('|').trim()
          };
        });
      return {
        id: (state.draftSections[i] && state.draftSections[i].id) || 'sec_' + (i + 1),
        kind,
        title: title || 'Sección destacada',
        body,
        items: kind === 'BANNER' ? [] : rawItems
      };
    });
    state.draftSections = out;
    return out;
  }

  function syncCustomSectionsDom() {
    const box = document.getElementById('customSectionsEditor');
    if (!box) return;
    box.innerHTML = renderCustomSectionsEditorInner();
    bindCustomSectionsEvents();
    pushLiveThemePreview();
  }

  function bindCustomSectionsEvents() {
    const box = document.getElementById('customSectionsEditor');
    if (!box) return;
    box.querySelectorAll('.csec-kind').forEach((sel) => {
      sel.addEventListener('change', () => {
        readCustomSectionsFromDom();
        state.dirty = true;
        syncCustomSectionsDom();
      });
    });
    box.querySelectorAll('[data-csec-rm]').forEach((b) => {
      b.addEventListener('click', () => {
        readCustomSectionsFromDom();
        state.draftSections.splice(Number(b.getAttribute('data-csec-rm')), 1);
        state.dirty = true;
        syncCustomSectionsDom();
      });
    });
    box.querySelectorAll('[data-csec-mv]').forEach((b) => {
      b.addEventListener('click', () => {
        readCustomSectionsFromDom();
        const idx = Number(b.getAttribute('data-csec-mv'));
        const dir = Number(b.getAttribute('data-csec-dir'));
        const target = idx + dir;
        if (target < 0 || target >= state.draftSections.length) return;
        const tmp = state.draftSections[idx];
        state.draftSections[idx] = state.draftSections[target];
        state.draftSections[target] = tmp;
        state.dirty = true;
        syncCustomSectionsDom();
      });
    });
  }

  function renderOnlineStore(sd) {
    const st = sd?.store || {};
    const liveUrl = sd?.storefront_url ? sd.storefront_url + '?preview=' + state.previewBump : '';
    const formalDisabled = !sd?.is_formal ? ' disabled' : '';

    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Personalizador de Tienda Online</h1><p class="page-sub">Edita colores, tipografía, Hero, secciones personalizadas y módulos con vista previa instantánea.</p></div>' +
      '<div class="page-actions">' +
      (sd?.storefront_url ? '<a class="btn btn-outline" href="' + esc(sd.storefront_url) + '" target="_blank" rel="noopener">Abrir web en vivo ↗</a>' : '') +
      '<button type="button" class="btn btn-primary" id="btnSaveTheme"' + formalDisabled + '>Guardar y publicar cambios</button>' +
      '</div></div>' +
      renderRucBanner(sd) +
      '<div class="customizer" id="themeEditorForm">' +
      '<div class="stack-sm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">1. Barra de anuncios y Hero</div>' +
      '<label class="check-inline mb-12"><input type="checkbox" id="thAnnOn"' + (st.announcement_enabled ? ' checked' : '') + ' /><span>Mostrar barra de anuncio superior</span></label>' +
      '<div class="field"><label for="thAnnText">Texto de anuncio</label><input class="input" id="thAnnText" placeholder="Ej. Envío sin costo en Lima en pedidos desde S/ 99" value="' + esc(st.announcement_bar || '') + '" /></div>' +
      '<div class="field"><label for="thHeroTitle">Título principal (Hero)</label><input class="input" id="thHeroTitle" placeholder="' + esc(st.title || 'Tu tienda') + '" value="' + esc(st.hero_title || '') + '" /></div>' +
      '<div class="field"><label for="thHeroSub">Subtítulo (Hero)</label><textarea class="textarea" id="thHeroSub" rows="2" placeholder="Ej. Prendas hechas en Perú · Envíos el mismo día">' + esc(st.hero_subtitle || '') + '</textarea></div>' +
      '<div class="field field-last"><label for="thBanner">Banner de portada (URL o subir archivo)</label>' +
      '<div class="row-nowrap"><input class="input" id="thBanner" placeholder="https://..." value="' + esc(st.banner_url || '') + '" />' +
      '<label class="btn btn-outline btn-sm">Subir<input type="file" id="thBannerFile" accept="image/*" class="hidden" /></label></div></div>' +
      '</div>' +
      '<div class="card card-pad">' +
      '<div class="row-between mb-14"><div class="card-label card-label-tight">2. Colores, Tipografía y Layout</div><button type="button" class="btn btn-outline btn-sm" id="btnPresetKuota">Paleta oficial Kuota</button></div>' +
      '<div class="grid-2">' +
      '<div class="field"><label for="thColor">Color principal</label><div class="color-row"><input type="color" id="thColor" value="' + esc(st.theme_color || '#00248b') + '" /><span class="mono" id="thColorVal">' + esc(st.theme_color || '#00248b') + '</span></div></div>' +
      '<div class="field"><label for="thAccent">Color acento CTA</label><div class="color-row"><input type="color" id="thAccent" value="' + esc(st.accent_color || '#10b981') + '" /><span class="mono" id="thAccentVal">' + esc(st.accent_color || '#10b981') + '</span></div></div>' +
      '</div>' +
      '<div class="field"><label for="thBg">Color de fondo página</label><div class="color-row"><input type="color" id="thBg" value="' + esc(st.bg_color || '#f9f9ff') + '" /><span class="mono" id="thBgVal">' + esc(st.bg_color || '#f9f9ff') + '</span></div></div>' +
      '<div class="field"><label for="thFont">Tipografía</label><select class="select" id="thFont">' +
      '<option value="PLUS_JAKARTA"' + ((st.font_family || 'PLUS_JAKARTA') === 'PLUS_JAKARTA' ? ' selected' : '') + '>Plus Jakarta Sans (Moderna)</option>' +
      '<option value="INTER"' + (st.font_family === 'INTER' ? ' selected' : '') + '>Inter (Limpia / SaaS)</option>' +
      '<option value="PLAYFAIR"' + (st.font_family === 'PLAYFAIR' ? ' selected' : '') + '>Playfair Display (Editorial / Moda)</option>' +
      '<option value="SPACE_GROTESK"' + (st.font_family === 'SPACE_GROTESK' ? ' selected' : '') + '>Space Grotesk (Tech)</option>' +
      '<option value="SYSTEM"' + (st.font_family === 'SYSTEM' ? ' selected' : '') + '>Sistema (Ultra rápida)</option>' +
      '</select></div>' +
      '<div class="grid-2">' +
      '<div class="field field-last"><label for="thLayout">Estilo de catálogo</label><select class="select" id="thLayout">' +
      '<option value="GRID"' + ((st.layout_style || 'GRID') === 'GRID' ? ' selected' : '') + '>Grilla estándar</option>' +
      '<option value="EDITORIAL"' + (st.layout_style === 'EDITORIAL' ? ' selected' : '') + '>Editorial (fotos grandes)</option>' +
      '<option value="MINIMAL"' + (st.layout_style === 'MINIMAL' ? ' selected' : '') + '>Minimalista</option>' +
      '<option value="CATALOG"' + (st.layout_style === 'CATALOG' ? ' selected' : '') + '>Lista catálogo</option>' +
      '</select></div>' +
      '<div class="field field-last"><label for="thRadius">Botones</label><select class="select" id="thRadius">' +
      '<option value="SM"' + (st.button_radius === 'SM' ? ' selected' : '') + '>Recto (6px)</option>' +
      '<option value="MD"' + ((st.button_radius || 'MD') === 'MD' ? ' selected' : '') + '>Redondeado (12px)</option>' +
      '<option value="FULL"' + (st.button_radius === 'FULL' ? ' selected' : '') + '>Píldora</option>' +
      '</select></div></div></div>' +
      '<div class="card card-pad">' +
      '<div class="card-label">3. Redes sociales, pie de página y módulos</div>' +
      '<div class="field"><label for="thIg">Instagram URL</label><input class="input" id="thIg" placeholder="https://instagram.com/tutienda" value="' + esc(st.instagram_url || '') + '" /></div>' +
      '<div class="field"><label for="thTt">TikTok URL</label><input class="input" id="thTt" placeholder="https://tiktok.com/@tutienda" value="' + esc(st.tiktok_url || '') + '" /></div>' +
      '<div class="field"><label for="thFb">Facebook URL</label><input class="input" id="thFb" placeholder="https://facebook.com/tutienda" value="' + esc(st.facebook_url || '') + '" /></div>' +
      '<div class="field"><label for="thFooter">Texto de pie de página</label><input class="input" id="thFooter" placeholder="Ej. Envíos a todo el Perú · Atendemos por WhatsApp" value="' + esc(st.footer_text || '') + '" /></div>' +
      '<label class="check-inline mb-12"><input type="checkbox" id="thShowWa"' + (st.show_whatsapp_fab !== false ? ' checked' : '') + ' /><span>Mostrar botón de consulta WhatsApp</span></label>' +
      '<label class="check-inline"><input type="checkbox" id="thShowAgent"' + (st.show_agent_badge !== false ? ' checked' : '') + ' /><span>Mostrar barra Agentic Commerce (UCP/MCP)</span></label>' +
      '</div>' +
      '<div class="card card-pad">' +
      '<div class="row-between mb-12"><div class="card-label card-label-tight">4. Secciones personalizadas</div>' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnAddCustomSection">+ Agregar sección</button></div>' +
      '<div id="customSectionsEditor">' + renderCustomSectionsEditorInner() + '</div>' +
      '</div></div>' +
      '<div class="preview-shell">' +
      '<div class="preview-bar">' +
      '<div class="preview-url">Vista previa en tiempo real · ' + esc(sd?.storefront_url || 'Activa tu tienda para previsualizar') + '</div>' +
      '<div class="row-nowrap">' +
      '<button type="button" class="btn btn-sm ' + (state.previewMode === 'desktop' ? 'btn-primary' : 'btn-outline') + '" id="btnPrevDesk">Escritorio</button>' +
      '<button type="button" class="btn btn-sm ' + (state.previewMode === 'mobile' ? 'btn-primary' : 'btn-outline') + '" id="btnPrevMob">Móvil</button>' +
      '</div></div>' +
      '<div class="preview-frame-wrap">' +
      (liveUrl
        ? '<iframe id="previewIframe" title="Vista previa de tu tienda" class="preview-frame ' + (state.previewMode === 'mobile' ? 'mobile' : '') + '" src="' + esc(liveUrl) + '"></iframe>'
        : '<div class="preview-empty">Guarda y publica tu tienda en <strong>Configuración</strong> para activar la vista previa en vivo.</div>') +
      '</div></div></div>'
    );
  }

  function collectThemeDraft() {
    return {
      announcement_enabled: Boolean(document.getElementById('thAnnOn')?.checked),
      announcement_bar: (document.getElementById('thAnnText')?.value || '').trim(),
      hero_title: (document.getElementById('thHeroTitle')?.value || '').trim(),
      hero_subtitle: (document.getElementById('thHeroSub')?.value || '').trim(),
      banner_url: (document.getElementById('thBanner')?.value || '').trim(),
      theme_color: document.getElementById('thColor')?.value || '#00248b',
      accent_color: document.getElementById('thAccent')?.value || '#10b981',
      bg_color: document.getElementById('thBg')?.value || '#f9f9ff',
      font_family: document.getElementById('thFont')?.value || 'PLUS_JAKARTA',
      layout_style: document.getElementById('thLayout')?.value || 'GRID',
      button_radius: document.getElementById('thRadius')?.value || 'MD',
      instagram_url: (document.getElementById('thIg')?.value || '').trim(),
      tiktok_url: (document.getElementById('thTt')?.value || '').trim(),
      facebook_url: (document.getElementById('thFb')?.value || '').trim(),
      footer_text: (document.getElementById('thFooter')?.value || '').trim(),
      show_whatsapp_fab: Boolean(document.getElementById('thShowWa')?.checked),
      show_agent_badge: Boolean(document.getElementById('thShowAgent')?.checked),
      custom_sections: readCustomSectionsFromDom()
    };
  }

  function pushLiveThemePreview() {
    const ifr = document.getElementById('previewIframe');
    if (!ifr || !ifr.contentWindow) return;
    try {
      ifr.contentWindow.postMessage({ type: 'kuota_studio_preview', payload: collectThemeDraft() }, window.location.origin);
    } catch {
      /* noop */
    }
  }

  function renderMarketing(sd) {
    const st = sd?.store || {};
    const formalDisabled = !sd?.is_formal ? ' disabled' : '';
    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Marketing, SEO y Agentes IA</h1><p class="page-sub">Controla cómo Google, ChatGPT, Gemini y el Agente Kuota encuentran y venden tu catálogo.</p></div>' +
      '<button type="button" class="btn btn-primary" id="btnSaveMarketing"' + formalDisabled + '>Guardar cambios</button>' +
      '</div>' +
      renderRucBanner(sd) +
      '<div class="editor-grid" id="marketingEditorForm">' +
      '<div class="stack-col">' +
      '<div class="card card-pad stagger-1">' +
      '<div class="card-label">Posicionamiento SEO (Google y Redes)</div>' +
      '<div class="field"><div class="field-head-row"><label for="mkSeoTitle">Título SEO (meta title)</label>' + renderLetterLimitHtml('mkSeoTitleLimit', (st.seo_title || '').length, 90) + '</div><input class="input" id="mkSeoTitle" placeholder="' + esc(st.title || '') + ' · Tienda oficial" value="' + esc(st.seo_title || '') + '" /></div>' +
      '<div class="field field-last"><div class="field-head-row"><label for="mkSeoDesc">Descripción SEO (meta description)</label>' + renderLetterLimitHtml('mkSeoDescLimit', (st.seo_description || '').length, 200) + '</div><textarea class="textarea" id="mkSeoDesc" rows="3" placeholder="Compra online con Yape, Plin o tarjeta y boleta automática…">' + esc(st.seo_description || '') + '</textarea></div>' +
      '</div>' +
      '<div class="card card-pad stagger-2">' +
      '<div class="row-between mb-12">' +
      '<div><div class="card-label card-label-tight">Simulador en vivo · Comercio Agéntico (UCP + MCP)</div><div class="muted-sm mt-8">Así compra un cliente con tu catálogo real desde WhatsApp, Claude o ChatGPT</div></div>' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnReplaySim">Volver a probar</button>' +
      '</div><div class="sim-box" id="agentSimBox"></div></div></div>' +
      '<div class="stack-col">' +
      '<div class="card card-pad stagger-2">' +
      '<div class="card-label">Protocolo Agentic Commerce (UCP + MCP)</div>' +
      '<div class="field"><label for="mkAgentsMode">Acceso de agentes IA</label><select class="select" id="mkAgentsMode">' +
      '<option value="ALL"' + ((st.agents_mode || 'ALL') === 'ALL' ? ' selected' : '') + '>Todos (Agente Kuota + Claude / ChatGPT / Gemini MCP &amp; UCP)</option>' +
      '<option value="KUOTA_ONLY"' + (st.agents_mode === 'KUOTA_ONLY' ? ' selected' : '') + '>Solo Agente Kuota</option>' +
      '<option value="NONE"' + (st.agents_mode === 'NONE' ? ' selected' : '') + '>Desactivado (solo compras directas web)</option>' +
      '</select></div>' +
      '<div class="field"><label for="mkMaxOrder">Monto máximo por pedido de agente (S/)</label><input class="input" id="mkMaxOrder" type="number" min="10" max="50000" value="' + Math.round(Number(st.agent_max_order_cents || 200000) / 100) + '" /></div>' +
      '<div class="divider"></div>' +
      '<div class="card-label">Conectar tu propio agente (Claude / ChatGPT / Grok)</div>' +
      '<div class="code-box">MCP URL: ' + esc(sd?.mcp_url || '—') + '<br/>UCP Manifest: ' + esc(sd?.ucp_url || '—') + '</div>' +
      '<div class="row-inline">' +
      '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(sd?.mcp_url || '') + '">Copiar servidor MCP</button>' +
      '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(sd?.ucp_url || '') + '">Copiar UCP JSON</button>' +
      '</div>' +
      '<p class="help-text">En Claude (Personalizar → Conectores → Añadir conector personalizado) o ChatGPT (Apps / MCP) pega tu URL MCP para consultar stock real y crear pedidos 360 Pay sin custodia.</p>' +
      '</div></div></div>'
    );
  }

  function renderMcpAgents() {
    const mcp = state.mcpData || {};
    const oauthUrl = mcp.mcp_store_oauth_url || window.location.origin + '/mcp/store';
    const connectors = Array.isArray(mcp.connectors) ? mcp.connectors : [];
    const activeConns = connectors.filter((c) => c.status === 'ACTIVE');
    const activity = Array.isArray(mcp.recent_activity) ? mcp.recent_activity : [];
    const latest = state.lastCreatedMcpToken;

    const mcpJsonSnippet = JSON.stringify({
      mcpServers: {
        'kuota-store': { url: oauthUrl }
      }
    });

    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Agentes IA · Centro de Control MCP</h1><p class="page-sub">Conecta tu tienda a Claude.ai, ChatGPT o Cursor con OAuth 2.1 (Celular + PIN), activa el Botón de Pago Universal 360 Pay en cualquier LLM y audita cada acción.</p></div>' +
      '<span class="pill pill-purple">' + activeConns.length + ' ' + (activeConns.length === 1 ? 'LLM activo' : 'LLMs activos') + ' · ' + (mcp.tools_count || 28) + ' herramientas</span>' +
      '</div>' +
      '<div class="editor-grid">' +
      '<div class="stack-sm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Conexión directa con Login OAuth 2.1 (Recomendado)</div>' +
      '<p class="help-text help-text-top">Pega esta URL como servidor MCP remoto en <strong>Claude.ai</strong>, <strong>ChatGPT</strong> o <strong>Cursor</strong>. Al conectar se abrirá la pantalla oficial de Kuota para autorizar con tu Celular y PIN.</p>' +
      '<div class="row-nowrap mb-12">' +
      '<input class="input mono" readonly aria-label="URL del servidor MCP OAuth" value="' + esc(oauthUrl) + '" />' +
      '<button type="button" class="btn btn-primary btn-sm" data-copy="' + esc(oauthUrl) + '">Copiar URL</button>' +
      '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(mcpJsonSnippet) + '">JSON Claude/Cursor</button>' +
      '</div>' +
      '<div class="mcp-info-box">' +
      '<strong>Flujo Unificado en cualquier LLM (Compra en 2 pasos + Gestión):</strong><br/>' +
      '• <strong>Compra directa con Botón de Pago:</strong> <code>kuota_search_products</code> → el comprador confirma → <code>kuota_confirm_order</code> renderiza el <strong>Botón de Pago 360 Pay</strong> (MCP Apps <code>ui://kuota/checkout-card.html</code> + enlace universal).<br/>' +
      '• <strong>Catálogo y fotos desde tu LLM:</strong> sube hasta 100 productos en lote (<code>merchant_bulk_upsert_products</code>) y fotos (<code>merchant_upload_product_photo</code>).<br/>' +
      '• <strong>Pedidos en vivo:</strong> consulta y despacha (<code>accept</code>, <code>ship</code>, <code>reject</code>) sincronizando al instante con tu app móvil.' +
      '</div></div>' +
      '<div class="card card-pad">' +
      '<div class="row-between mb-12"><div class="card-label card-label-tight">LLMs y sesiones conectadas (' + connectors.length + ')</div><button type="button" class="btn btn-outline btn-sm" id="btnRefreshMcp">Actualizar</button></div>' +
      '<div class="table-wrap"><table><thead><tr><th>Cliente IA</th><th>Método</th><th>Estado</th><th>Último uso</th><th class="col-right">Acción</th></tr></thead><tbody>' +
      (!connectors.length
        ? '<tr><td colspan="5" class="empty-cell">Aún no has conectado ningún LLM. Pega la URL de arriba en Claude.ai o ChatGPT para empezar.</td></tr>'
        : connectors
            .map(
              (c) =>
                '<tr><td><strong>' + esc(c.client_name) + '</strong><div class="muted-xs mono-sm">' + esc(c.token_prefix) + '</div></td>' +
                '<td><span class="pill ' + (c.auth_method === 'OAUTH_2_1' ? 'pill-purple' : 'pill-gray') + '">' + (c.auth_method === 'OAUTH_2_1' ? 'OAuth 2.1' : 'Token manual') + '</span></td>' +
                '<td><span class="pill ' + (c.status === 'ACTIVE' ? 'pill-green' : 'pill-amber') + '">' + (c.status === 'ACTIVE' ? 'Activo' : 'Revocado') + '</span></td>' +
                '<td class="muted-sm">' + (c.last_used_at ? esc(new Date(c.last_used_at).toLocaleString('es-PE')) : 'Sin uso aún') + '</td>' +
                '<td class="col-right">' +
                (c.status === 'ACTIVE'
                  ? '<button type="button" class="btn btn-danger-outline btn-sm" data-revoke-mcp="' + esc(c.id) + '" data-revoke-name="' + esc(c.client_name) + '">Revocar</button>'
                  : '<span class="muted-sm">Inactivo</span>') +
                '</td></tr>'
            )
            .join('')) +
      '</tbody></table></div></div>' +
      '<div class="card card-pad">' +
      '<div class="row-between mb-12"><div class="card-label card-label-tight">Bitácora de actividad de Agentes IA</div><span class="pill pill-gray">' + activity.length + ' eventos</span></div>' +
      (!activity.length
        ? '<div class="empty-cell">Aquí aparecerá cada producto, carga masiva, foto o pedido gestionado desde tus LLMs.</div>'
        : '<div class="mcp-timeline">' +
          activity
            .map(
              (a) =>
                '<div class="mcp-tl-item">' +
                '<div class="mcp-tl-main">' +
                '<span class="pill pill-purple"><code class="mono-sm">' + esc(a.tool_name) + '</code></span>' +
                '<div class="mcp-tl-summary">' + esc(a.summary) + '</div>' +
                '</div>' +
                '<div class="col-right">' +
                '<div class="muted-sm"><strong>' + esc(a.client_name) + '</strong></div>' +
                '<div class="muted-xs">' + esc(new Date(a.created_at).toLocaleString('es-PE')) + '</div>' +
                '</div></div>'
            )
            .join('') +
          '</div>') +
      '</div></div>' +
      '<div class="stack-sm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Token manual (CLI / scripts sin OAuth)</div>' +
      '<p class="help-text help-text-top">Si prefieres conectar un script o agente propio con encabezado <code>Authorization: Bearer kmc_...</code>, genera una llave firmada con tu PIN.</p>' +
      '<div class="field"><label for="mcpClientName">Nombre del cliente</label><input class="input" id="mcpClientName" placeholder="Ej. Script Catálogo / Cursor" maxlength="40" /></div>' +
      '<div class="field"><label for="mcpCreatePin">PIN de seguridad (6 dígitos)</label><input class="input" id="mcpCreatePin" type="password" inputmode="numeric" maxlength="6" placeholder="••••••" /></div>' +
      '<button type="button" class="btn btn-primary btn-full" id="btnCreateMcpToken">Generar llave kmc_</button>' +
      (latest
        ? '<div class="info-banner info-banner-green"><strong>Llave creada (guárdala ahora, no volverá a mostrarse):</strong>' +
          '<div class="row-nowrap btn-full"><input class="input mono-sm" readonly aria-label="Llave MCP generada" value="' + esc(latest.token) + '" />' +
          '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(latest.token) + '">Copiar llave</button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-copy="' + esc(window.location.origin + '/mcp/c/' + latest.token) + '">URL 1 clic</button></div></div>'
        : '') +
      '</div>' +
      '<div class="card card-pad card-danger">' +
      '<div class="card-label card-label-danger">Revocación de emergencia</div>' +
      '<p class="help-text help-text-top">Desconecta al instante todos los LLMs activos y sus <code>refresh_token</code> OAuth 2.1.</p>' +
      '<div class="field"><label for="mcpRevokeAllPin">Confirma con tu PIN (6 dígitos)</label><input class="input" id="mcpRevokeAllPin" type="password" inputmode="numeric" maxlength="6" placeholder="••••••" /></div>' +
      '<button type="button" class="btn btn-danger-outline btn-full" id="btnRevokeAllMcp"' + (activeConns.length === 0 ? ' disabled' : '') + '>Revocar todos (' + activeConns.length + ')</button>' +
      '</div></div></div>'
    );
  }

  function renderSellLink(sd) {
    const ov = state.paymentLinks || { today_paid_cents: 0, pending_48h_cents: 0, counts: {}, items: [] };
    const links = Array.isArray(ov.items) ? ov.items : [];
    const created = state.lastCreatedLink;
    const linkStatusPill = (st) => {
      if (st === 'PAID') return 'pill-green';
      if (st === 'ACTIVE') return 'pill-purple';
      if (st === 'ON_HOLD') return 'pill-amber';
      return 'pill-gray';
    };

    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Cobrar con Link (360 Pay)</h1><p class="page-sub">Emite links de cobro por monto libre directo desde Studio (Yape, Plin o tarjeta con boleta electrónica automática) o comparte enlaces de productos.</p></div>' +
      '<button type="button" class="btn btn-outline" id="btnRefreshLinks">Actualizar cobros</button>' +
      '</div>' +
      renderRucBanner(sd) +
      '<div class="kpi-grid">' +
      '<div class="card card-pad card-lift"><div class="card-label card-label-tight">Cobrado hoy</div><div class="kpi-val kpi-val-green" data-count-pen="' + Number(ov.today_paid_cents || 0) + '">' + fmt(ov.today_paid_cents || 0) + '</div></div>' +
      '<div class="card card-pad card-lift"><div class="card-label card-label-tight">Por abonar (48 h)</div><div class="kpi-val" data-count-pen="' + Number(ov.pending_48h_cents || 0) + '">' + fmt(ov.pending_48h_cents || 0) + '</div></div>' +
      '<div class="card card-pad card-lift"><div class="card-label card-label-tight">Links activos</div><div class="kpi-val" data-count-int="' + Number(ov.counts?.ACTIVE || 0) + '">' + Number(ov.counts?.ACTIVE || 0) + '</div></div>' +
      '<div class="card card-pad card-lift"><div class="card-label card-label-tight">Links pagados</div><div class="kpi-val kpi-val-green" data-count-int="' + Number(ov.counts?.PAID || 0) + '">' + Number(ov.counts?.PAID || 0) + '</div></div>' +
      '</div>' +
      '<div class="editor-grid mb-14">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Últimos links de cobro 360 Pay (' + links.length + ')</div>' +
      '<div class="table-wrap"><table>' +
      '<thead><tr><th>Concepto / Cliente</th><th>Monto</th><th>Estado</th><th class="col-right">Acciones</th></tr></thead>' +
      '<tbody>' +
      (!links.length
        ? '<tr><td colspan="4" class="empty-cell">Aún no has emitido links de cobro. Crea uno en el panel derecho.</td></tr>'
        : links
            .slice(0, 20)
            .map((lk) => {
              const payLinkUrl = lk.url || (lk.code ? window.location.origin + '/pay/' + encodeURIComponent(lk.code) : '');
              const waText = encodeURIComponent('Hola' + (lk.customer_name ? ' ' + lk.customer_name : '') + ', te comparto tu link de cobro Kuota por ' + fmt(lk.amount_cents) + ' (' + (lk.concept || 'Cobro') + '): ' + payLinkUrl);
              const phoneDigits = String(lk.customer_phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
              const waUrl = phoneDigits.length === 9 ? 'https://wa.me/51' + phoneDigits + '?text=' + waText : 'https://wa.me/?text=' + waText;
              return (
                '<tr>' +
                '<td><strong>' + esc(lk.concept || 'Cobro Kuota') + '</strong><div class="muted-xs">' + esc(lk.customer_name || 'Sin cliente') + (lk.customer_phone ? ' · ' + esc(lk.customer_phone) : '') + '</div></td>' +
                '<td><strong>' + fmt(lk.amount_cents) + '</strong><div class="muted-xs">Neto: ' + fmt(lk.net_cents) + '</div></td>' +
                '<td><span class="pill ' + linkStatusPill(lk.status) + '">' + esc(lk.status) + '</span></td>' +
                '<td class="col-right">' +
                (payLinkUrl && lk.status === 'ACTIVE'
                  ? '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(payLinkUrl) + '">Copiar</button>' +
                    '<a class="btn btn-outline btn-sm ml-6" href="' + esc(waUrl) + '" target="_blank" rel="noopener">WhatsApp</a>' +
                    '<button type="button" class="btn btn-danger-outline btn-sm ml-6" data-cancel-link="' + esc(lk.id) + '">Cancelar</button>'
                  : payLinkUrl
                    ? '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(payLinkUrl) + '">Copiar</button>'
                    : '<span class="muted-xs">—</span>') +
                '</td></tr>'
              );
            })
            .join('')) +
      '</tbody></table></div></div>' +
      '<form class="card card-pad card-sticky-top" id="createPayLinkForm">' +
      '<div class="card-label">Emitir nuevo link de cobro 360 Pay</div>' +
      '<div class="field"><label for="plAmount">Monto en soles (mín. S/ 10.00)</label><input class="input" id="plAmount" type="number" step="0.10" min="10" placeholder="Ej. 85.00" required /></div>' +
      '<div class="quote-box" id="plQuoteBox">' +
      '<div><span class="muted-xs">Cobras</span><strong id="plQAmount">S/ 0.00</strong></div>' +
      '<div><span class="muted-xs">Comisión + IGV</span><strong id="plQFee">S/ 0.00</strong></div>' +
      '<div><span class="muted-xs">Recibes neto</span><strong id="plQNet">S/ 0.00</strong></div>' +
      '</div>' +
      '<div class="field"><label for="plConcept">Concepto</label><input class="input" id="plConcept" maxlength="80" placeholder="Ej. Pedido de 2 polos + delivery" required /></div>' +
      '<div class="grid-2">' +
      '<div class="field"><label for="plCustName">Nombre del cliente (opcional)</label><input class="input" id="plCustName" maxlength="80" placeholder="Ej. María Pérez" /></div>' +
      '<div class="field"><label for="plCustPhone">Celular WhatsApp (opcional)</label><input class="input" id="plCustPhone" inputmode="tel" maxlength="12" placeholder="9XXXXXXXX" /></div>' +
      '</div>' +
      '<button type="submit" class="btn btn-primary btn-full" id="btnCreatePayLink"' + (!sd?.is_formal ? ' disabled' : '') + '>Generar y activar link de cobro →</button>' +
      (created
        ? '<div class="info-banner info-banner-green mt-12">' +
          '<strong>Link activo por ' + fmt(created.amount_cents) + ':</strong>' +
          '<div class="row-nowrap btn-full"><input class="input mono-sm" readonly aria-label="Enlace de cobro generado" value="' + esc(created.url || '') + '" />' +
          '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(created.url || '') + '">Copiar</button></div>' +
          '</div>'
        : '') +
      '</form></div>' +
      '<div class="card card-pad"><div class="card-label">Enlaces directos de tus productos</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Producto</th><th>Precio</th><th>Enlace directo</th><th class="col-right">Copiar</th></tr></thead><tbody>' +
      (!(sd?.catalog || []).length
        ? '<tr><td colspan="4" class="empty-cell">Crea un producto primero.</td></tr>'
        : (sd.catalog || [])
            .map((p) => {
              const url = sd?.storefront_url ? sd.storefront_url + '?p=' + encodeURIComponent(p.product_id) : '';
              return (
                '<tr><td><strong>' + esc(p.name) + '</strong></td><td>' + fmt(p.price_cents) + '</td>' +
                '<td><code class="mono">' + esc(url || 'Publica tu tienda primero') + '</code></td>' +
                '<td class="col-right">' +
                (url
                  ? '<button type="button" class="btn btn-outline btn-sm" data-copy="' + esc(url) + '">Copiar link</button>'
                  : '<span class="muted-xs">Sin publicar</span>') +
                '</td></tr>'
              );
            })
            .join('')) +
      '</tbody></table></div></div>'
    );
  }

  function renderSettings(sd) {
    const st = sd?.store || {};
    const formalDisabled = !sd?.is_formal ? ' disabled' : '';
    const existingMethods = Array.isArray(sd?.delivery_methods) ? sd.delivery_methods : [];
    const byType = new Map(existingMethods.map((m) => [m.type, m]));
    const defaults = [
      byType.get('PICKUP') || { type: 'PICKUP', label: 'Recojo en tienda', fee_cents: 0, eta_text: 'Listo en 1 a 2 h', zones: [], active: true },
      byType.get('LOCAL') || { type: 'LOCAL', label: 'Delivery local', fee_cents: 1000, eta_text: 'Mismo día (2 a 4 h)', zones: ['Lima Metropolitana'], active: true },
      byType.get('PROVINCE') || { type: 'PROVINCE', label: 'Envío a provincia', fee_cents: 1800, eta_text: '2 a 4 días hábiles', zones: ['Todo el Perú'], active: false }
    ];

    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Configuración de Tienda</h1><p class="page-sub">Identidad, enlace público /t/:slug, RUC, horarios, métodos de entrega y estado de publicación.</p></div>' +
      '<div class="page-actions">' +
      (!sd?.is_formal ? '<button type="button" class="btn btn-outline" data-open-ruc="1">Verificar RUC</button>' : '') +
      (st.status === 'LIVE'
        ? '<button type="button" class="btn btn-outline" id="btnPauseStore">Pausar tienda</button>'
        : '<button type="button" class="btn btn-outline" id="btnPublishStore"' + formalDisabled + '>Publicar ahora</button>') +
      '<button type="button" class="btn btn-primary" id="btnSaveSettings"' + formalDisabled + '>Guardar configuración</button>' +
      '</div></div>' +
      renderRucBanner(sd) +
      '<div class="editor-grid" id="settingsEditorForm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Identidad y Enlace</div>' +
      '<div class="field"><label for="stTitle">Nombre de la tienda</label><input class="input" id="stTitle" value="' + esc(st.title || sd?.merchant_name || '') + '" /></div>' +
      '<div class="field"><label for="stSlug">Reclama tu enlace público (/t/...)</label>' +
      '<div class="slug-claim">' +
      '<span class="slug-prefix">' + esc(window.location.host) + '/t/</span>' +
      '<input class="slug-input" id="stSlug" autocomplete="off" spellcheck="false" value="' + esc(st.slug || sd?.suggested_slug || '') + '" />' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnCopySlugClaim" data-copy="' + esc(window.location.origin + '/t/' + (st.slug || sd?.suggested_slug || '')) + '">Copiar</button>' +
      '</div>' +
      '<div class="slug-claim-meta">' +
      '<span class="slug-preview-url" id="stSlugPreview">' + esc(window.location.origin + '/t/' + (st.slug || sd?.suggested_slug || 'tu-tienda')) + '</span>' +
      '<span class="pill ' + (st.status === 'LIVE' ? 'pill-green' : 'pill-purple') + '" id="stSlugBadge">' + (st.status === 'LIVE' ? 'En vivo' : 'Listo para reclamar') + '</span>' +
      '</div></div>' +
      '<div class="field"><label for="stTagline">Descripción corta (tagline)</label><input class="input" id="stTagline" value="' + esc(st.tagline || '') + '" /></div>' +
      '<div class="field"><label for="stLogo">Logo (URL o subir imagen)</label>' +
      '<div class="row-nowrap"><input class="input" id="stLogo" placeholder="https://..." value="' + esc(st.logo_url || '') + '" />' +
      '<label class="btn btn-outline btn-sm">Subir<input type="file" id="stLogoFile" accept="image/*" class="hidden" /></label></div></div>' +
      '<div class="grid-2">' +
      '<div class="field field-last"><label for="stWa">WhatsApp de atención</label><input class="input" id="stWa" placeholder="9XXXXXXXX" value="' + esc(st.whatsapp_phone || '') + '" /></div>' +
      '<div class="field field-last"><label for="stSched">Horario de atención</label><input class="input" id="stSched" value="' + esc(st.schedule_text || 'Lunes a sábado 9:00 a.m. – 8:00 p.m.') + '" /></div>' +
      '</div></div>' +
      '<div class="stack-sm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Devoluciones</div>' +
      '<div class="field"><label for="stRetDays">Plazo de devolución (días)</label><input class="input" id="stRetDays" type="number" min="1" max="30" value="' + Number(st.return_window_days || 7) + '" /></div>' +
      '<div class="field field-last"><label for="stRetPolicy">Política de cambios y devoluciones</label><textarea class="textarea" id="stRetPolicy" rows="3">' + esc(st.return_policy_text || '') + '</textarea></div>' +
      '</div>' +
      '<div class="card card-pad">' +
      '<div class="row-between mb-12"><div class="card-label card-label-tight">Métodos de entrega</div><button type="button" class="btn btn-outline btn-sm" id="btnSaveDelivery">Guardar entregas</button></div>' +
      defaults
        .map(
          (m) =>
            '<div class="del-card" data-del-type="' + m.type + '">' +
            '<div class="del-card-head"><label class="check-inline"><input type="checkbox" class="del-active"' + (m.active !== false ? ' checked' : '') + ' /><span>' +
            (m.type === 'PICKUP' ? 'Recojo en tienda' : m.type === 'LOCAL' ? 'Delivery local' : 'Envío a provincia') +
            '</span></label><span class="pill pill-gray">' + m.type + '</span></div>' +
            '<div class="grid-2">' +
            '<div class="field"><label>Etiqueta</label><input class="input del-label" value="' + esc(m.label || '') + '" /></div>' +
            '<div class="field"><label>Tarifa (S/)</label><input class="input del-fee" type="number" min="0" step="0.50" value="' + (m.type === 'PICKUP' ? '0.00' : (Number(m.fee_cents || 0) / 100).toFixed(2)) + '"' + (m.type === 'PICKUP' ? ' disabled' : '') + ' /></div>' +
            '</div>' +
            '<div class="grid-2">' +
            '<div class="field field-last"><label>Tiempo estimado</label><input class="input del-eta" value="' + esc(m.eta_text || '') + '" /></div>' +
            '<div class="field field-last"><label>Zonas (separadas por coma)</label><input class="input del-zones" placeholder="Miraflores, Surco..." value="' + esc(Array.isArray(m.zones) ? m.zones.join(', ') : '') + '" /></div>' +
            '</div></div>'
        )
        .join('') +
      '</div>' +
      (function () {
        const bil = state.billingData || {};
        return (
          '<div class="card card-pad">' +
          '<div class="row-between mb-12"><div class="card-label card-label-tight">Facturación Electrónica SUNAT / OSE</div>' +
          '<span class="pill ' + (bil.ose_configured ? 'pill-green' : 'pill-purple') + '">' + (bil.ose_merchant_own ? 'OSE Propio Activo' : bil.ose_configured ? 'OSE Kuota Activo' : 'Borrador / Sin OSE') + '</span></div>' +
          '<div class="grid-2">' +
          '<div class="field"><label for="stBilSeries">Serie Boleta / Factura</label><input class="input" id="stBilSeries" maxlength="4" placeholder="B001" value="' + esc(bil.billing_series || 'B001') + '"' + formalDisabled + ' /></div>' +
          '<div class="field"><label for="stBilEmail">Correo para copia contable</label><input class="input" id="stBilEmail" type="email" placeholder="contabilidad@tunegocio.pe" value="' + esc(bil.billing_email || '') + '"' + formalDisabled + ' /></div>' +
          '</div>' +
          '<label class="check-inline mb-12"><input type="checkbox" id="stBilEnabled"' + (bil.billing_enabled !== false ? ' checked' : '') + formalDisabled + ' /><span>Emitir boleta electrónica automáticamente al confirmar pagos</span></label>' +
          '<div class="grid-2">' +
          '<div class="field"><label for="stOseProvider">Proveedor OSE / PSE</label><select class="select" id="stOseProvider"' + formalDisabled + '>' +
          '<option value="NUBEFACT"' + ((bil.ose_provider || 'NUBEFACT') === 'NUBEFACT' ? ' selected' : '') + '>Nubefact (OSE SUNAT)</option>' +
          '<option value="CUSTOM"' + (bil.ose_provider === 'CUSTOM' ? ' selected' : '') + '>Otro OSE compatible</option>' +
          '</select></div>' +
          '<div class="field"><label for="stOseUrl">URL API OSE (HTTPS)</label><input class="input" id="stOseUrl" type="url" placeholder="https://api.nubefact.com/api/v1/..." value="' + esc(bil.ose_api_url || '') + '"' + formalDisabled + ' /></div>' +
          '</div>' +
          '<div class="field"><label for="stOseToken">Token API OSE (solo escritura · cifrado AES-256)</label><input class="input" id="stOseToken" type="password" autocomplete="off" placeholder="' + (bil.ose_merchant_own ? 'Token guardado · ingresa uno nuevo para rotar' : 'Pega tu token API de Nubefact') + '"' + formalDisabled + ' /></div>' +
          '<div class="row-between">' +
          (bil.ose_merchant_own ? '<button type="button" class="btn btn-outline btn-sm" id="btnClearOse"' + formalDisabled + '>Desconectar OSE propio</button>' : '<span class="muted-xs">Sin RUC verificado este bloque queda bloqueado.</span>') +
          '<button type="button" class="btn btn-primary btn-sm" id="btnSaveBilling"' + formalDisabled + '>Guardar facturación SUNAT</button>' +
          '</div></div>'
        );
      })() +
      '</div></div>'
    );
  }
