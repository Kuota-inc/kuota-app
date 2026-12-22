  // ── Módulo 04: Pedidos paginados, Devoluciones, Finanzas con gráfico SVG, Clientes y Conciliación ──
  function orderStatusPill(st) {
    if (PAID_STATUSES.includes(st)) return 'pill-green';
    if (['REJECTED', 'CANCELLED', 'REFUNDED'].includes(st)) return 'pill-red';
    return 'pill-amber';
  }

  function renderOrders() {
    const list = state.orders || [];
    const total = Number(state.ordersTotal || list.length);
    const startIdx = total === 0 ? 0 : state.ordersOffset + 1;
    const endIdx = state.ordersOffset + list.length;

    const filters = [
      { id: 'ALL', label: 'Todos' },
      { id: 'PAID_WAIT', label: 'Por aceptar' },
      { id: 'IN_PROGRESS', label: 'En curso' },
      { id: 'DONE', label: 'Entregados' },
      { id: 'CLOSED', label: 'Cancelados / Reembolsados' }
    ];

    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Pedidos</h1><p class="page-sub">Pedidos de Tienda Web, WhatsApp, Agente Kuota y Agentes Externos (UCP/MCP).</p></div>' +
      '<div class="page-actions">' +
      '<button type="button" class="btn btn-outline" id="btnExportOrdersCsv">Exportar CSV</button>' +
      '<button type="button" class="btn btn-outline" id="btnRefreshOrders">Actualizar</button>' +
      '</div></div>' +
      '<div class="card">' +
      '<div class="table-toolbar">' +
      '<div class="filter-bar">' +
      filters
        .map(
          (f) =>
            '<button type="button" class="filter-chip ' + (state.orderStatusFilter === f.id ? 'active' : '') + '" data-ord-filter="' + f.id + '">' + esc(f.label) + '</button>'
        )
        .join('') +
      '</div>' +
      '<div class="row-inline">' +
      '<input class="input input-search" id="ordSearchInput" placeholder="Buscar pedido, cliente o boleta…" value="' + esc(state.orderSearch) + '" aria-label="Buscar pedidos" />' +
      '<select class="select input-stock" id="ordChannelFilter" aria-label="Filtrar por canal">' +
      '<option value="ALL"' + (state.orderChannelFilter === 'ALL' ? ' selected' : '') + '>Todo canal</option>' +
      '<option value="WEB"' + (state.orderChannelFilter === 'WEB' ? ' selected' : '') + '>Web</option>' +
      '<option value="WHATSAPP"' + (state.orderChannelFilter === 'WHATSAPP' ? ' selected' : '') + '>WhatsApp</option>' +
      '<option value="KUOTA_AGENT"' + (state.orderChannelFilter === 'KUOTA_AGENT' ? ' selected' : '') + '>Agente Kuota</option>' +
      '<option value="EXTERNAL_AGENT"' + (state.orderChannelFilter === 'EXTERNAL_AGENT' ? ' selected' : '') + '>Agente Externo</option>' +
      '</select>' +
      '</div></div>' +
      '<div class="table-wrap"><table>' +
      '<thead><tr><th>Pedido</th><th>Comprador</th><th>Canal</th><th>Total</th><th>Estado</th><th class="col-right">Acciones</th></tr></thead>' +
      '<tbody>' +
      (!list.length
        ? '<tr><td colspan="6" class="empty-cell">No hay pedidos para el filtro seleccionado.</td></tr>'
        : list
            .map(
              (o) =>
                '<tr>' +
                '<td><strong>' + esc(o.id) + '</strong><div class="muted-xs">' + (o.boleta_number ? 'Boleta ' + esc(o.boleta_number) : '') + '</div></td>' +
                '<td>' + esc(o.buyer_name || 'Cliente') + '<div class="muted-xs">' + esc(o.buyer_phone || '') + '</div></td>' +
                '<td><span class="pill pill-gray">' + esc(o.channel) + '</span></td>' +
                '<td><strong>' + fmt(o.total_cents) + '</strong></td>' +
                '<td><span class="pill ' + orderStatusPill(o.status) + '">' + esc(o.status) + '</span></td>' +
                '<td class="col-right">' +
                '<button type="button" class="btn btn-outline btn-sm" data-ord-detail="' + esc(o.id) + '">Ver</button>' +
                (o.status === 'PAID'
                  ? '<button type="button" class="btn btn-primary btn-sm ml-6" data-ord-act="accept" data-ord-id="' + esc(o.id) + '">Aceptar</button>' +
                    '<button type="button" class="btn btn-danger btn-sm ml-6" data-ord-act="reject" data-ord-id="' + esc(o.id) + '">Rechazar</button>'
                  : '') +
                (o.status === 'ACCEPTED'
                  ? '<button type="button" class="btn btn-outline btn-sm ml-6" data-ord-act="ship" data-ord-id="' + esc(o.id) + '">Marcar enviado</button>'
                  : '') +
                (o.status === 'SHIPPED'
                  ? '<button type="button" class="btn btn-primary btn-sm ml-6" data-ord-act="deliver" data-ord-id="' + esc(o.id) + '">Validar entrega</button>'
                  : '') +
                '</td></tr>'
            )
            .join('')) +
      '</tbody></table></div>' +
      '<div class="pagination-bar">' +
      '<span>Mostrando <strong>' + startIdx + '–' + endIdx + '</strong> de <strong>' + total + '</strong> pedidos</span>' +
      '<div class="pagination-btns">' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnOrdPrev"' + (state.ordersOffset <= 0 ? ' disabled' : '') + '>← Anterior</button>' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnOrdNext"' + (!state.ordersHasMore ? ' disabled' : '') + '>Siguiente →</button>' +
      '</div></div></div>'
    );
  }

  function showOrderDetailModal(order) {
    const items = Array.isArray(order.items) ? order.items : [];
    const itemsHtml = items
      .map((it) => '<li><strong>' + esc(it.qty || 1) + 'x ' + esc(it.name) + '</strong> — ' + fmt((it.price_cents || 0) * (it.qty || 1)) + (it.variant ? ' (' + esc(it.variant) + ')' : '') + '</li>')
      .join('');
    openModal({
      title: 'Pedido ' + order.id,
      desc: 'Canal: ' + order.channel + ' · Estado: ' + order.status,
      bodyHtml:
        '<div class="detail-kv">' +
        '<div class="detail-k">Comprador</div><div class="detail-v">' + esc(order.buyer_name || 'Cliente') + (order.buyer_phone ? ' · ' + esc(order.buyer_phone) : '') + '</div>' +
        '<div class="detail-k">Entrega</div><div class="detail-v">' + esc(order.delivery_type || 'PICKUP') + (order.delivery_district ? ' · ' + esc(order.delivery_district) : '') + (order.delivery_address ? ' · ' + esc(order.delivery_address) : '') + '</div>' +
        '<div class="detail-k">Total</div><div class="detail-v">' + fmt(order.total_cents) + '</div>' +
        (order.boleta_number ? '<div class="detail-k">Boleta</div><div class="detail-v">' + esc(order.boleta_number) + '</div>' : '') +
        (order.payment?.payment_code ? '<div class="detail-k">Código 360 Pay</div><div class="detail-v mono">' + esc(order.payment.payment_code) + ' (' + esc(order.payment.status) + ')</div>' : '') +
        '</div>' +
        '<div class="card-label">Productos</div><ul>' + (itemsHtml || '<li>Sin ítems detallados</li>') + '</ul>',
      buttons: [{ label: 'Cerrar', cls: 'btn btn-primary', onClick: closeModal }]
    });
  }

  function renderRefunds() {
    const list = state.refunds || [];
    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Devoluciones y Notas de Crédito</h1><p class="page-sub">Aprueba reembolsos adjuntando tu constancia Yape/transferencia (emite Nota de Crédito NC01) o rechaza con sustento.</p></div>' +
      '<button type="button" class="btn btn-outline" id="btnRefreshRefunds">Actualizar</button>' +
      '</div>' +
      '<div class="card"><div class="table-wrap"><table>' +
      '<thead><tr><th>Solicitud</th><th>Pedido / Cliente</th><th>Monto</th><th>Motivo</th><th>Estado / NC</th><th class="col-right">Acciones</th></tr></thead>' +
      '<tbody>' +
      (!list.length
        ? '<tr><td colspan="6" class="empty-cell">No tienes solicitudes de devolución registradas.</td></tr>'
        : list
            .map((r) => {
              const pending = ['REQUESTED', 'APPROVED_AWAITING_PROOF', 'DISPUTED'].includes(r.status);
              const pillCls = r.status === 'COMPLETED' ? 'pill-green' : r.status === 'REJECTED' ? 'pill-red' : 'pill-amber';
              return (
                '<tr>' +
                '<td><strong>' + esc(r.id) + '</strong><div class="muted-xs">' + esc(r.created_at ? new Date(r.created_at).toLocaleString('es-PE') : '') + '</div></td>' +
                '<td><strong>' + esc(r.order_id) + '</strong><div class="muted-xs">' + esc(r.buyer_name || 'Cliente') + (r.buyer_phone ? ' · ' + esc(r.buyer_phone) : '') + '</div></td>' +
                '<td><strong>' + fmt(r.amount_cents || r.order_total_cents) + '</strong></td>' +
                '<td class="muted-sm">' + esc(r.reason || 'Sin detalle') + '</td>' +
                '<td><span class="pill ' + pillCls + '">' + esc(r.status) + '</span>' +
                (r.credit_note_number ? '<div class="muted-xs">' + esc(r.credit_note_number) + '</div>' : '') +
                '</td>' +
                '<td class="col-right">' +
                (pending
                  ? '<button type="button" class="btn btn-primary btn-sm" data-ref-act="APPROVE" data-ref-id="' + esc(r.id) + '" data-ref-order="' + esc(r.order_id) + '">Aprobar</button>' +
                    '<button type="button" class="btn btn-danger btn-sm ml-6" data-ref-act="REJECT" data-ref-id="' + esc(r.id) + '" data-ref-order="' + esc(r.order_id) + '">Rechazar</button>'
                  : '<span class="muted-xs">' + esc(r.proof_ref ? 'Ref: ' + r.proof_ref : 'Resuelto') + '</span>') +
                '</td></tr>'
              );
            })
            .join('')) +
      '</tbody></table></div></div>'
    );
  }

  function renderFinanceChartSvg(series) {
    const rows = Array.isArray(series) ? series : [];
    if (!rows.length) {
      return '<div class="empty-cell">Sin datos para el período seleccionado.</div>';
    }
    const maxVal = Math.max(1000, ...rows.map((r) => Number(r.revenue_cents || 0)));
    const W = 720;
    const H = 200;
    const padL = 12;
    const padR = 12;
    const padT = 16;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const barSlot = plotW / rows.length;
    const barW = Math.max(4, Math.min(28, barSlot * 0.68));
    const labelEvery = rows.length > 35 ? 10 : rows.length > 14 ? 5 : 1;

    const bars = rows
      .map((r, i) => {
        const rev = Number(r.revenue_cents || 0);
        const web = Number(r.web_cents || 0);
        const ai = Number(r.agents_cents || 0);
        const totalH = Math.round((rev / maxVal) * plotH);
        const webH = rev > 0 ? Math.round((web / rev) * totalH) : 0;
        const aiH = Math.max(0, totalH - webH);
        const x = padL + i * barSlot + (barSlot - barW) / 2;
        const yAi = padT + plotH - totalH;
        const yWeb = padT + plotH - webH;
        const lbl =
          i % labelEvery === 0 || i === rows.length - 1
            ? '<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="#64748b">' + esc(String(r.date || '').slice(5)) + '</text>'
            : '';
        return (
          '<g><title>' + esc(r.date) + ': ' + esc(fmt(rev)) + ' (' + Number(r.orders || 0) + ' pedidos)</title>' +
          (rev === 0
            ? '<rect x="' + x.toFixed(1) + '" y="' + (padT + plotH - 2) + '" width="' + barW.toFixed(1) + '" height="2" rx="1" fill="#e1e8f8" />'
            : (aiH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + yAi + '" width="' + barW.toFixed(1) + '" height="' + aiH + '" rx="3" fill="#10b981" />' : '') +
              (webH > 0 ? '<rect x="' + x.toFixed(1) + '" y="' + yWeb + '" width="' + barW.toFixed(1) + '" height="' + webH + '" rx="3" fill="#00248b" />' : '')) +
          lbl +
          '</g>'
        );
      })
      .join('');

    return (
      '<div class="chart-wrap">' +
      '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Evolución diaria de ingresos">' +
      '<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (W - padR) + '" y2="' + (padT + plotH) + '" stroke="#d3dcf2" stroke-width="1" />' +
      bars +
      '</svg>' +
      '<div class="chart-legend">' +
      '<span><span class="legend-dot legend-web"></span>Tienda Web</span>' +
      '<span><span class="legend-dot legend-ai"></span>WhatsApp + Agentes IA</span>' +
      '</div></div>'
    );
  }

  function renderFinances(sd) {
    const an = state.analytics;
    const s = an || sd?.stats || {};
    const ch = s.by_channel || sd?.stats?.by_channel || {};
    const topProds = Array.isArray(an?.top_products) ? an.top_products : [];
    const ranges = [
      { d: 7, label: '7 días' },
      { d: 30, label: '30 días' },
      { d: 90, label: '90 días' }
    ];
    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Finanzas y Analítica de Tienda</h1><p class="page-sub">Evolución de ventas online por canal, ticket promedio y liquidaciones 360 Pay (48 h hábiles).</p></div>' +
      '<div class="filter-bar">' +
      ranges
        .map(
          (r) =>
            '<button type="button" class="filter-chip ' + (state.analyticsDays === r.d ? 'active' : '') + '" data-fin-days="' + r.d + '">' + r.label + '</button>'
        )
        .join('') +
      '</div></div>' +
      '<div class="kpi-grid">' +
      '<div class="card card-pad card-lift stagger-1"><div class="card-label card-label-tight">Ingresos (' + state.analyticsDays + 'd)</div><div class="kpi-val" data-count-pen="' + Number(s.revenue_cents || 0) + '">' + fmt(s.revenue_cents) + '</div></div>' +
      '<div class="card card-pad card-lift stagger-2"><div class="card-label card-label-tight">Pedidos pagados</div><div class="kpi-val" data-count-int="' + Number(s.paid_orders || 0) + '">' + Number(s.paid_orders || 0) + '</div></div>' +
      '<div class="card card-pad card-lift stagger-3"><div class="card-label card-label-tight">Ticket promedio</div><div class="kpi-val" data-count-pen="' + Number(an?.avg_ticket_cents || 0) + '">' + fmt(an?.avg_ticket_cents || 0) + '</div></div>' +
      '<div class="card card-pad card-lift stagger-4"><div class="card-label card-label-tight">Conversión pagada</div><div class="kpi-val kpi-val-green">' + Number(an?.conversion_pct || 0) + '%</div></div>' +
      '</div>' +
      '<div class="card card-pad mb-14">' +
      '<div class="card-label">Evolución diaria de ingresos (' + state.analyticsDays + ' días)</div>' +
      renderFinanceChartSvg(an?.series || []) +
      '</div>' +
      '<div class="editor-grid">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Desglose por canal Agentic Commerce</div>' +
      '<table><thead><tr><th>Canal</th><th>Volumen confirmado</th></tr></thead><tbody>' +
      '<tr><td>Tienda Web (/t/' + esc(sd?.store?.slug || '...') + ')</td><td><strong>' + fmt(ch.web_cents) + '</strong></td></tr>' +
      '<tr><td>Agente WhatsApp</td><td><strong>' + fmt(ch.whatsapp_cents) + '</strong></td></tr>' +
      '<tr><td>Agente de Compras Kuota</td><td><strong>' + fmt(ch.kuota_agent_cents) + '</strong></td></tr>' +
      '<tr><td>Agentes Externos (UCP / MCP)</td><td><strong>' + fmt(ch.external_agent_cents) + '</strong></td></tr>' +
      '</tbody></table></div>' +
      '<div class="card card-pad">' +
      '<div class="card-label">Productos más vendidos (' + state.analyticsDays + 'd)</div>' +
      '<table><thead><tr><th>Producto</th><th>Unidades</th><th class="col-right">Ingresos</th></tr></thead><tbody>' +
      (!topProds.length
        ? '<tr><td colspan="3" class="empty-cell">Sin ventas confirmadas en este período.</td></tr>'
        : topProds
            .map((tp) => '<tr><td><strong>' + esc(tp.name) + '</strong></td><td>' + Number(tp.qty || 0) + '</td><td class="col-right"><strong>' + fmt(tp.revenue_cents) + '</strong></td></tr>')
            .join('')) +
      '</tbody></table></div></div>'
    );
  }

  function computeCustomerRows() {
    if (state.customersData && Array.isArray(state.customersData.customers) && state.customersData.customers.length) {
      return state.customersData.customers.map((c) => ({
        name: c.name || 'Cliente',
        phone: c.phone || '—',
        totalOrders: Number(c.orders_count || 0),
        paidOrders: Number(c.orders_count || 0),
        spent: Number(c.total_spent_cents || 0),
        fiado: Number(c.pending_fiado_cents || 0),
        channel: c.favorite_channel || 'YAPE',
        tags: Array.isArray(c.tags) ? c.tags : [],
        whatsappUrl: typeof c.whatsapp_url === 'string' && /^https:\/\/wa\.me\//i.test(c.whatsapp_url) ? c.whatsapp_url : ''
      }));
    }
    const map = new Map();
    for (const o of state.orders || []) {
      const key = o.buyer_phone || o.buyer_name || o.id;
      const prev = map.get(key) || { name: o.buyer_name || 'Cliente Web', phone: o.buyer_phone || '—', totalOrders: 0, paidOrders: 0, spent: 0, fiado: 0, channel: o.channel || 'WEB', tags: [], whatsappUrl: '' };
      prev.totalOrders += 1;
      if (PAID_STATUSES.includes(o.status)) {
        prev.paidOrders += 1;
        prev.spent += Number(o.total_cents || 0);
      }
      map.set(key, prev);
    }
    return Array.from(map.values()).sort((a, b) => b.spent - a.spent);
  }

  function renderCustomers() {
    const rows = computeCustomerRows();
    const vipCount = Number(state.customersData?.vip_count || 0);
    const fiadoCount = Number(state.customersData?.with_fiado_count || 0);
    return (
      '<div class="page-head">' +
      '<div><h1 class="page-title">Clientes (CRM Unificado)</h1><p class="page-sub">' + rows.length + ' clientes consolidados (Yape/Plin, Tienda Web, Fiado y WhatsApp)' + (vipCount ? ' · ' + vipCount + ' VIP' : '') + (fiadoCount ? ' · ' + fiadoCount + ' con fiado' : '') + '.</p></div>' +
      '<button type="button" class="btn btn-outline" id="btnExportCustomersCsv">Exportar CSV</button>' +
      '</div>' +
      '<div class="card"><div class="table-wrap"><table>' +
      '<thead><tr><th>Nombre</th><th>Celular / Canal</th><th>Pedidos / Tags</th><th>Total comprado</th><th class="col-right">Contacto</th></tr></thead>' +
      '<tbody>' +
      (!rows.length
        ? '<tr><td colspan="5" class="empty-cell">Aún no hay compradores registrados en tu negocio.</td></tr>'
        : rows
            .map(
              (c) =>
                '<tr><td><strong>' + esc(c.name) + '</strong>' +
                (c.fiado > 0 ? '<div class="muted-xs">Fiado pendiente: ' + fmt(c.fiado) + '</div>' : '') +
                '</td><td>' + esc(c.phone) + '<div class="muted-xs">' + esc(c.channel) + '</div></td>' +
                '<td><strong>' + c.paidOrders + '</strong>' + (c.totalOrders > c.paidOrders ? ' <span class="muted-xs">/ ' + c.totalOrders + '</span>' : '') +
                (c.tags.length ? ' <div>' + c.tags.slice(0, 3).map((t) => '<span class="pill pill-purple pill-gap">' + esc(t) + '</span>').join('') + '</div>' : '') +
                '</td>' +
                '<td><strong>' + fmt(c.spent) + '</strong></td>' +
                '<td class="col-right">' +
                (c.whatsappUrl ? '<a class="btn btn-outline btn-sm" href="' + esc(c.whatsappUrl) + '" target="_blank" rel="noopener noreferrer">WhatsApp ↗</a>' : '<span class="muted-xs">—</span>') +
                '</td></tr>'
            )
            .join('')) +
      '</tbody></table></div></div>'
    );
  }

  function renderReconciliation() {
    const rec = state.recData || { summary: {}, vouchers: [], bank_entries: [] };
    const sm = rec.summary || {};
    const vouchers = Array.isArray(rec.vouchers) ? rec.vouchers : [];
    const entries = Array.isArray(rec.bank_entries) ? rec.bank_entries : [];
    const stPill = (s) => {
      if (s === 'AUTO_MATCHED' || s === 'MANUAL_MATCHED') return '<span class="pill pill-green">Conciliado</span>';
      if (s === 'DUPLICATE_SUSPECT') return '<span class="pill pill-red">Duplicado · Alerta</span>';
      if (s === 'NEEDS_REVIEW') return '<span class="pill pill-amber">Revisar</span>';
      if (s === 'REJECTED') return '<span class="pill pill-gray">Rechazado</span>';
      return '<span class="pill pill-purple">Sin abono</span>';
    };

    return (
      '<div class="page-head">' +
      '<div>' +
      '<h1 class="page-title">Conciliación Bancaria en Tiempo Real</h1>' +
      '<p class="page-sub">Cruza automáticamente vouchers y capturas recibidas por WhatsApp contra tus abonos Yape/Plin y estados de cuenta BCP, BBVA, Interbank o Scotiabank.</p>' +
      '</div>' +
      '<button type="button" class="btn btn-outline btn-sm" id="btnRunReconcile">Ejecutar cruce ahora</button>' +
      '</div>' +
      '<div class="kpi-grid">' +
      '<div class="card card-pad card-lift stagger-1"><div class="card-label card-label-tight">Conciliados auto</div><div class="kpi-val kpi-val-green">' + Number(sm.matched_count || 0) + '</div><div class="muted-xs">' + fmt(sm.reconciled_cents || 0) + '</div></div>' +
      '<div class="card card-pad card-lift stagger-2"><div class="card-label card-label-tight">Pendientes / Revisar</div><div class="kpi-val">' + (Number(sm.unmatched_count || 0) + Number(sm.needs_review_count || 0)) + '</div><div class="muted-xs">' + fmt(sm.pending_cents || 0) + '</div></div>' +
      '<div class="card card-pad card-lift stagger-3"><div class="card-label card-label-tight">Alertas duplicados</div><div class="kpi-val kpi-val-red">' + Number(sm.duplicate_alerts_count || 0) + '</div><div class="muted-xs">Protección anti-fraude</div></div>' +
      '<div class="card card-pad card-lift stagger-4"><div class="card-label card-label-tight">Abonos bancarios</div><div class="kpi-val kpi-val-text">' + Number(sm.bank_total_entries || 0) + '</div><div class="muted-xs">' + fmt(sm.bank_total_cents || 0) + '</div></div>' +
      '</div>' +
      '<div class="editor-grid">' +
      '<div class="stack-sm">' +
      '<div class="card card-pad">' +
      '<div class="card-label">Vouchers de WhatsApp y pagos recibidos (' + vouchers.length + ')</div>' +
      '<div class="table-wrap"><table>' +
      '<thead><tr><th>Monto / Canal</th><th>Referencia / Pagador</th><th>Estado y Confianza</th><th class="col-right">Acción</th></tr></thead>' +
      '<tbody>' +
      (!vouchers.length
        ? '<tr><td colspan="4" class="empty-cell">Cuando un cliente envíe un voucher por WhatsApp o lo registres, aparecerá aquí y se cruzará en vivo.</td></tr>'
        : vouchers
            .map(
              (v) =>
                '<tr>' +
                '<td><strong>' + fmt(v.amount_cents) + '</strong><div class="muted-xs">' + esc(v.channel) + ' · ' + esc(v.source) + (v.ocr_provider && v.ocr_provider !== 'TEXT_PARSER' ? ' · ' + esc(v.ocr_provider) : '') + '</div></td>' +
                '<td><code class="mono-sm">' + esc(v.operation_ref || 'Sin ref') + '</code><div class="muted-xs">' + esc(v.payer_name || v.customer_phone || '') + '</div>' +
                (v.image_url && (/^https?:\/\//i.test(v.image_url) || String(v.image_url).startsWith('/api/v1/public/product-media/')) ? '<a class="rec-link" href="' + esc(v.image_url) + '" target="_blank" rel="noopener noreferrer">Ver captura ↗</a>' : '') +
                '</td>' +
                '<td>' + stPill(v.status) + '<div class="muted-xs mt-8">' + (v.confidence_score ? v.confidence_score + '% · ' : '') + esc(v.match_reason || '') + '</div></td>' +
                '<td class="col-right">' +
                (['UNMATCHED', 'NEEDS_REVIEW', 'DUPLICATE_SUSPECT'].includes(v.status)
                  ? '<button type="button" class="btn btn-outline btn-sm" data-approve-vch="' + esc(v.id) + '">Aprobar</button>' +
                    '<button type="button" class="btn btn-danger-outline btn-sm ml-6" data-reject-vch="' + esc(v.id) + '">Rechazar</button>'
                  : '<span class="muted-xs">Cerrado</span>') +
                '</td></tr>'
            )
            .join('')) +
      '</tbody></table></div></div>' +
      '<div class="card card-pad">' +
      '<div class="card-label">Últimos abonos bancarios / Yape / Plin (' + entries.length + ')</div>' +
      '<div class="table-wrap"><table>' +
      '<thead><tr><th>Banco / Canal</th><th>Monto</th><th>Operación / Detalle</th><th>Estado</th></tr></thead>' +
      '<tbody>' +
      (!entries.length
        ? '<tr><td colspan="4" class="empty-cell">Importa un extracto CSV o recibe notificaciones Yape/Plin desde tu app Android.</td></tr>'
        : entries
            .slice(0, 15)
            .map(
              (e) =>
                '<tr>' +
                '<td><strong>' + esc(e.bank_name) + '</strong><div class="muted-xs">' + esc(e.source) + '</div></td>' +
                '<td><strong>' + fmt(e.amount_cents) + '</strong></td>' +
                '<td><code class="mono-sm">' + esc(e.operation_ref || '-') + '</code><div class="muted-xs">' + esc(e.payer_name || e.description || '') + '</div></td>' +
                '<td><span class="pill ' + (e.status === 'MATCHED' ? 'pill-green' : 'pill-gray') + '">' + (e.status === 'MATCHED' ? 'Cruzado' : 'Disponible') + '</span></td>' +
                '</tr>'
            )
            .join('')) +
      '</tbody></table></div></div></div>' +
      '<div class="card card-pad card-sticky-top">' +
      '<div class="card-label">Importar Estado de Cuenta CSV</div>' +
      '<p class="help-text help-text-top">Sube el archivo .csv de tu banco (BCP, BBVA, Interbank, Scotiabank, Yape o Plin) o pega las filas directamente. Los egresos negativos se ignoran automáticamente.</p>' +
      '<div class="field"><label for="recDefaultBank">Banco por defecto</label><select class="select" id="recDefaultBank">' +
      '<option value="BCP">BCP</option><option value="BBVA">BBVA</option><option value="INTERBANK">Interbank</option>' +
      '<option value="SCOTIABANK">Scotiabank</option><option value="YAPE">Yape</option><option value="PLIN">Plin</option>' +
      '</select></div>' +
      '<div class="field"><label for="recCsvFile">Archivo CSV bancario</label>' +
      '<input class="input" id="recCsvFile" type="file" accept=".csv,text/csv" /></div>' +
      '<div class="field"><label for="recCsvInput">Contenido CSV</label>' +
      '<textarea class="textarea mono-sm" id="recCsvInput" rows="6" placeholder="Fecha,Descripcion,Abono,Operacion,Pagador&#10;04/12/2026,Yape recibido,120.00,SEG-482,Juan Perez"></textarea></div>' +
      '<button type="button" class="btn btn-primary btn-full" id="btnImportBankCsv">Importar y conciliar ahora</button>' +
      '</div></div>'
    );
  }
