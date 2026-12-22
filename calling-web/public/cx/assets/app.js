// Kuota · Consola de Llamadas — Store Reactivo, SSE en tiempo real, Renderizado Lazy 120fps,
// Cola Prioritaria en vivo, Chips de Tipificación rápida, Ctrl+K, Métricas avanzadas y Audio CDR.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const safeHttpsUrl = (raw) => {
    try {
      const u = new URL(String(raw || '').trim());
      return u.protocol === 'https:' ? u.toString() : '';
    } catch {
      return '';
    }
  };

  const store = {
    apiBase: (localStorage.getItem('kuota_cx_api_base') || '').replace(/\/+$/, ''),
    token: localStorage.getItem('kuota_cx_token') || window.__KUOTA_CX_DEV_TOKEN__ || '',
    activeTab: 'desk',
    activeAgentId: localStorage.getItem('kuota_cx_agent') || '',
    activeContact: null,
    activeCall: null,
    activeScript: null,
    activeRouting: null,
    data: null,
    contactsCache: [],
    cdrCache: [],
    dirty: { desk: true, lists: true, campaigns: true, wallboard: true, cdr: true, infra: true },
    muted: false,
    callTimer: null,
    acwTimer: null,
    pendingImportFile: null,
    sse: null,
    sseConnected: false,
    sseRetryMs: 2000,
    audioCtx: null,
    manualRec: null // { recorder, stream, chunks, callId, mime }
  };

  // ------------------------------------------------------------------ Selectores Custom Kuota (cero popups nativos feos)
  const CHEV_SVG = '<svg class="ks-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="6 9 12 15 18 9"/></svg>';
  const CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>';

  function closeAllKuotaSelects(exceptWrap) {
    document.querySelectorAll('.ks-wrap.open').forEach((w) => {
      if (w !== exceptWrap) w.classList.remove('open', 'up');
    });
  }

  function syncKuotaSelect(sel) {
    if (!sel) return;
    let wrap = sel._ksWrap;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'ks-wrap';
      if (sel.style.flex) wrap.style.flex = sel.style.flex;
      if (sel.style.minWidth) wrap.style.minWidth = sel.style.minWidth;
      if (sel.style.width) wrap.style.width = sel.style.width;
      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(sel);
      sel.classList.add('ks-native');

      const compact = sel.closest('.sidebar-foot') || sel.closest('.cmd-bar') || sel.id === 'desk-campaign' || sel.id === 'ctc-filter-status';
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'ks-trigger' + (compact ? ' compact' : '');
      trigger.innerHTML = '<span class="ks-label"></span>' + CHEV_SVG;
      const menu = document.createElement('div');
      menu.className = 'ks-menu';
      wrap.appendChild(trigger);
      wrap.appendChild(menu);

      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !wrap.classList.contains('open');
        closeAllKuotaSelects(wrap);
        if (willOpen) {
          const rect = trigger.getBoundingClientRect();
          wrap.classList.toggle('up', rect.bottom + 240 > window.innerHeight && rect.top > 240);
          wrap.classList.add('open');
        } else {
          wrap.classList.remove('open', 'up');
        }
      });

      menu.addEventListener('click', (e) => {
        const opt = e.target.closest('.ks-opt');
        if (!opt) return;
        sel.value = opt.dataset.val;
        wrap.classList.remove('open', 'up');
        syncKuotaSelect(sel);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });

      sel._ksWrap = wrap;
      sel._ksLabel = trigger.querySelector('.ks-label');
      sel._ksMenu = menu;
    }

    const opts = Array.from(sel.options || []);
    const activeOpt = opts.find((o) => o.value === sel.value) || opts[0];
    sel._ksLabel.textContent = activeOpt ? activeOpt.textContent : 'Seleccionar';
    sel._ksMenu.innerHTML = opts.map((o) => {
      const isSel = activeOpt && o.value === activeOpt.value;
      return '<button type="button" class="ks-opt' + (isSel ? ' selected' : '') + '" data-val="' + esc(o.value) + '"><span>' + esc(o.textContent) + '</span>' + (isSel ? CHECK_SVG : '') + '</button>';
    }).join('');
  }

  function syncAllKuotaSelects() {
    document.querySelectorAll('select').forEach(syncKuotaSelect);
  }

  document.addEventListener('click', () => closeAllKuotaSelects(null));

  // Controles segmentados Kuota (1 clic)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-group .seg-btn');
    if (!btn) return;
    const grp = btn.closest('.seg-group');
    const targetId = grp?.dataset.segFor;
    grp.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    if (targetId && $(targetId)) {
      $(targetId).value = btn.dataset.val;
      $(targetId).dispatchEvent(new Event('change', { bubbles: true }));
    }
  });

  // ------------------------------------------------------------------ Indicador REC y Grabación Manual de Micrófono
  function setRecordingUi(isRec) {
    $('sp-rec-badge')?.classList.toggle('hidden', !isRec);
    $('ribbon-rec')?.classList.toggle('hidden', !isRec);
    const b = $('btn-sp-rec');
    if (b) {
      b.textContent = isRec ? 'Detener REC' : 'Grabar audio';
      b.className = 'btn btn-sm ' + (isRec ? 'btn-bad' : 'btn-ghost');
    }
  }

  async function toggleManualRecording() {
    if (store.manualRec) {
      stopManualRecording();
      return;
    }
    if (!store.activeCall) return toast('Inicia una llamada primero.', true);
    if (typeof MediaRecorder === 'undefined') return toast('Tu navegador no soporta grabación.', true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      const chunks = [];
      const callId = store.activeCall.id;
      const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 });
      recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecordingUi(false);
        if (!chunks.length) return;
        const blob = new Blob(chunks, { type: mime });
        const fr = new FileReader();
        fr.onload = async () => {
          const b64 = String(fr.result || '').split(',')[1] || '';
          if (!b64) return;
          try {
            await api('/calls/' + encodeURIComponent(callId) + '/recording', {
              method: 'POST',
              body: { audio_base64: b64, mime_type: mime }
            });
            toast('Grabación guardada en Historial.');
            store.dirty.cdr = true;
            if (store.activeTab === 'cdr') loadCdr();
          } catch (err) { toast(err.message, true); }
        };
        fr.readAsDataURL(blob);
      };
      recorder.start(1000);
      store.manualRec = { recorder, stream, callId };
      setRecordingUi(true);
      toast('Grabación iniciada (REC).');
    } catch {
      toast('Permite el acceso al micrófono para grabar la llamada.', true);
    }
  }

  function stopManualRecording() {
    const r = store.manualRec;
    store.manualRec = null;
    if (r) {
      try { if (r.recorder.state !== 'inactive') r.recorder.stop(); } catch {}
    }
    setRecordingUi(false);
  }

  // ------------------------------------------------------------------ Tema Claro / Oscuro OLED
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('kuota_cx_theme', t);
  }
  applyTheme(localStorage.getItem('kuota_cx_theme') || 'light');

  // ------------------------------------------------------------------ Toast limpio
  let toastTimer = null;
  function toast(msg, isErr) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.background = isErr ? '#DC2626' : 'var(--ink)';
    el.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3800);
  }

  // ------------------------------------------------------------------ Tonos DTMF discretos
  const DTMF = {
    '1':[697,1209],'2':[697,1336],'3':[697,1477],
    '4':[770,1209],'5':[770,1336],'6':[770,1477],
    '7':[852,1209],'8':[852,1336],'9':[852,1477],
    '*':[941,1209],'0':[941,1336],'#':[941,1477]
  };
  function playTone(f1, f2, ms) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!store.audioCtx) store.audioCtx = new AC();
      const ctx = store.audioCtx, now = ctx.currentTime;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.055, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + (ms || 130) / 1000);
      g.connect(ctx.destination);
      [f1, f2].forEach((f) => {
        const o = ctx.createOscillator();
        o.frequency.value = f;
        o.connect(g);
        o.start(now);
        o.stop(now + (ms || 130) / 1000);
      });
    } catch {}
  }

  // ------------------------------------------------------------------ QR SVG offline para Click-to-Dial tel:
  function buildQrSvg(text) {
    const data = Array.from(new TextEncoder().encode(String(text || '').slice(0, 32)));
    const bits = [];
    const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    push(0b0100, 4); push(data.length, 8); data.forEach((b) => push(b, 8)); push(0, 4);
    while (bits.length % 8) bits.push(0);
    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0; for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k]; codewords.push(b);
    }
    for (let p = 0; codewords.length < 34; p++) codewords.push(p % 2 === 0 ? 0xec : 0x11);
    const exp = new Uint8Array(512), log = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
    const gfMul = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);
    let gen = [1];
    for (let i = 0; i < 10; i++) {
      const next = new Array(gen.length + 1).fill(0);
      for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= gfMul(gen[j], exp[i]); }
      gen = next;
    }
    const rem = new Array(10).fill(0);
    for (const cw of codewords) {
      const f = cw ^ rem.shift(); rem.push(0);
      for (let i = 0; i < 10; i++) rem[i] ^= gfMul(gen[i + 1], f);
    }
    const fullBits = [];
    [...codewords, ...rem].forEach((b) => { for (let i = 7; i >= 0; i--) fullBits.push((b >> i) & 1); });
    const N = 25;
    const mat = Array.from({ length: N }, () => new Int8Array(N).fill(-1));
    const set = (r, c, v) => { if (r >= 0 && r < N && c >= 0 && c < N) mat[r][c] = v; };
    const finder = (r0, c0) => {
      for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
        const on = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        set(r0 + r, c0 + c, on ? 1 : 0);
      }
    };
    finder(0, 0); finder(0, N - 7); finder(N - 7, 0);
    for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(18 + r, 18 + c, Math.max(Math.abs(r), Math.abs(c)) === 1 ? 0 : 1);
    for (let i = 8; i < N - 8; i++) { set(6, i, i % 2 === 0 ? 1 : 0); set(i, 6, i % 2 === 0 ? 1 : 0); }
    set(N - 8, 8, 1);
    const fmt = 0b111011111000100;
    const fc1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    const fc2 = [[N-1,8],[N-2,8],[N-3,8],[N-4,8],[N-5,8],[N-6,8],[N-7,8],[8,N-8],[8,N-7],[8,N-6],[8,N-5],[8,N-4],[8,N-3],[8,N-2],[8,N-1]];
    for (let i = 0; i < 15; i++) { const bit = (fmt >> (14 - i)) & 1; set(fc1[i][0], fc1[i][1], bit); set(fc2[i][0], fc2[i][1], bit); }
    let bi = 0, up = true;
    for (let col = N - 1; col >= 0; col -= 2) {
      if (col === 6) col = 5;
      for (let step = 0; step < N; step++) {
        const row = up ? N - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (mat[row][c] === -1) {
            const bit = bi < fullBits.length ? fullBits[bi++] : 0;
            mat[row][c] = ((row + c) % 2 === 0) ? (bit ^ 1) : bit;
          }
        }
      }
      up = !up;
    }
    let rects = '';
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (mat[r][c] === 1) rects += '<rect x="' + (c + 2) + '" y="' + (r + 2) + '" width="1" height="1"/>';
    return '<svg viewBox="0 0 ' + (N + 4) + ' ' + (N + 4) + '" width="136" height="136" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#0B2545">' + rects + '</g></svg>';
  }

  // ------------------------------------------------------------------ Helpers de formato y API
  function fmtSec(s) {
    const n = Math.max(0, Math.round(Number(s) || 0));
    return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
  }

  function badgeFor(status) {
    const s = String(status || '').toUpperCase();
    if (['AVAILABLE','RUNNING','IN_PROGRESS','ANSWERED','COMPLETED','CONVERTED','SALE_WON','KYC_ACTIVATED','OK','POSITIVE','CLOSED','A','HOT'].includes(s)) return 'b-ok';
    if (['RINGING','DIALING','WRAP_UP','CALLBACK','PAUSED','ON_HOLD','BREAK','NEUTRAL','QUEUED','HALF_OPEN','B','WARM'].includes(s)) return 'b-warn';
    if (['FAILED','DNC','BLOCKED_DNC','ABANDONED','NEGATIVE','UNREACHABLE','OFFLINE','OPEN'].includes(s)) return 'b-bad';
    return 'b-blue';
  }

  function currentActor() {
    const ag = store.data?.wallboard?.agents?.find((a) => a.id === store.activeAgentId);
    return ag ? ag.agent_code : 'equipo.cx';
  }

  async function api(path, opts = {}) {
    const headers = { 'X-Admin-Actor': currentActor() };
    if (store.token) headers['Authorization'] = 'Bearer ' + store.token;
    if (store.agentSessionToken) headers['X-Agent-Session'] = store.agentSessionToken;
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(store.apiBase + '/api/v1/calling' + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    if (opts.raw) {
      if (!res.ok) throw new Error('Error de descarga (' + res.status + ')');
      return res.blob();
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) $('settings-modal').classList.remove('hidden');
      throw new Error(json?.error?.message || ('Error HTTP ' + res.status));
    }
    return json;
  }

  // ------------------------------------------------------------------ Instancia Softphone WebRTC + Grabador Estéreo
  const webrtc = window.createKuotaWebRtcPhone({
    getAudioEl: () => $('cx-remote-audio'),
    onToast: (m, err) => toast(m, err),
    onVu: (pct) => { const el = $('webrtc-vu-fill'); if (el) el.style.width = pct + '%'; },
    onStatus: ({ status, detail, level, registered }) => {
      const b = $('webrtc-status-badge');
      const sub = $('webrtc-substatus');
      const box = $('webrtc-box');
      const btn = $('btn-webrtc-connect');
      if (b) { b.className = 'badge b-' + (level || 'gray'); b.textContent = status; }
      if (sub && detail) sub.textContent = detail;
      if (box) box.classList.toggle('live', Boolean(registered));
      if (btn) btn.textContent = registered ? 'Reconectar' : 'Conectar Mic';
    },
    onIncoming: (caller) => {
      const bar = $('webrtc-incoming-bar');
      if (!bar) return;
      if (caller) {
        $('webrtc-incoming-label').textContent = 'Entrante: ' + caller;
        bar.classList.remove('hidden');
        playTone(440, 480, 350);
      } else {
        bar.classList.add('hidden');
      }
    },
    onAnswered: () => {
      setRecordingUi(true);
      if (store.activeCall && ['RINGING','DIALING','AMD_CHECK'].includes(store.activeCall.status)) {
        callAction('AMD_HUMAN');
      }
    },
    onRemoteHangup: () => {
      setRecordingUi(false);
      toast('Llamada finalizada.');
      if (store.activeCall && ['RINGING','DIALING','ANSWERED','IN_PROGRESS','ON_HOLD'].includes(store.activeCall.status)) {
        callAction('HANGUP');
      }
    },
    onFailed: (code) => {
      setRecordingUi(false);
      if (store.activeCall && ['RINGING','DIALING','AMD_CHECK'].includes(store.activeCall.status)) {
        callAction(code === 486 ? 'BUSY' : 'NO_ANSWER');
      }
    },
    onRecordingReady: async ({ callId, audioBase64, mimeType }) => {
      try {
        await api('/calls/' + encodeURIComponent(callId) + '/recording', {
          method: 'POST',
          body: { audio_base64: audioBase64, mime_type: mimeType }
        });
        toast('Grabación guardada · QA IA ejecutándose automáticamente.');
        store.dirty.cdr = true;
      } catch {}
    },
    onEmergencyFlush: ({ callId, audioBase64, mimeType }) => {
      try {
        const hdrs = { 'Content-Type': 'application/json', 'X-Admin-Actor': currentActor() };
        if (store.token) hdrs['Authorization'] = 'Bearer ' + store.token;
        fetch(store.apiBase + '/api/v1/calling/calls/' + encodeURIComponent(callId) + '/recording', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ audio_base64: audioBase64, mime_type: mimeType }),
          keepalive: true
        });
      } catch {}
    },
    onPossibleVoicemail: () => {
      const btn = $('ribbon-amd-btn');
      if (btn) btn.classList.remove('hidden');
      toast('Posible buzón de voz detectado (Perú). Puedes marcar Buzón en 1 clic.');
    },
    onSupervisorState: (sup) => {
      const bar = $('supervisor-bar');
      if (!bar) return;
      if (!sup) { bar.classList.add('hidden'); return; }
      $('sup-bar-mode').textContent = sup.mode === 'MONITOR' ? 'ESCUCHA SILENCIOSA' : sup.mode;
      $('sup-bar-label').textContent = 'Llamada ' + (sup.callId || '');
      bar.classList.remove('hidden');
    }
  });

  // ------------------------------------------------------------------ SSE en tiempo real (solo en backend compatible)
  let sseRefreshTimer = null;
  function scheduleSseSync() {
    clearTimeout(sseRefreshTimer);
    sseRefreshTimer = setTimeout(() => refreshBootstrap(true), 350);
  }

  function connectSse() {
    if (typeof EventSource === 'undefined') return;
    const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!isLocal || !store.data) {
      $('sse-dot').className = store.data ? 'dot ok' : 'dot warn';
      $('sse-label').textContent = store.data ? 'En línea' : 'Requiere acceso';
      return;
    }
    if (store.sse) { try { store.sse.close(); } catch {} }
    try {
      const es = new EventSource(store.apiBase + '/api/v1/calling/stream');
      store.sse = es;
      es.addEventListener('connected', () => {
        store.sseConnected = true;
        store.sseRetryMs = 2000;
        $('sse-dot').className = 'dot ok';
        $('sse-label').textContent = 'Tiempo real';
      });
      ['call_updated','agent_status','campaign_updated','list_refreshed','dnc_updated','pacer_tick','transcript_ready'].forEach((ev) => {
        es.addEventListener(ev, scheduleSseSync);
      });
      es.addEventListener('callback_due', (e) => {
        try {
          const d = JSON.parse(e.data || '{}').payload || {};
          toast('Rellamada programada ahora: ' + (d.full_name || d.phone_e164 || 'Cliente'));
          scheduleSseSync();
        } catch {}
      });
      es.onerror = () => {
        store.sseConnected = false;
        $('sse-dot').className = 'dot warn';
        $('sse-label').textContent = 'Sincronizando';
        es.close();
        setTimeout(connectSse, Math.min(20000, store.sseRetryMs));
        store.sseRetryMs = Math.min(20000, store.sseRetryMs * 1.6);
      };
    } catch {}
  }

  // ------------------------------------------------------------------ Navegación instantánea (< 2ms, renderizado perezoso)
  function switchTab(tab) {
    if (!tab) return;
    store.activeTab = tab;
    document.querySelectorAll('.nav-item[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['desk','lists','campaigns','wallboard','cdr','infra'].forEach((t) => {
      const el = $('tab-' + t);
      if (el) el.classList.toggle('hidden', t !== tab);
    });
    renderActiveTab();
    if (tab === 'lists' && !store.contactsCache.length) loadContacts();
    if (tab === 'cdr') loadCdr();
  }

  function markAllDirty() {
    Object.keys(store.dirty).forEach((k) => { store.dirty[k] = true; });
  }

  function renderActiveTab() {
    if (!store.data) return;
    const t = store.activeTab;
    if (t === 'desk' && store.dirty.desk) { renderDeskQueue(); renderActiveDesk(); store.dirty.desk = false; }
    else if (t === 'lists' && store.dirty.lists) { renderListsTab(); renderContactsTable(); store.dirty.lists = false; }
    else if (t === 'campaigns' && store.dirty.campaigns) { renderCampaignsTab(); store.dirty.campaigns = false; }
    else if (t === 'wallboard' && store.dirty.wallboard) { renderMetricsTab(); store.dirty.wallboard = false; }
    else if (t === 'cdr' && store.dirty.cdr) { renderCdrTable(); store.dirty.cdr = false; }
    else if (t === 'infra' && store.dirty.infra) { renderInfraTab(); store.dirty.infra = false; }
  }

  // ------------------------------------------------------------------ Carga SWR sin bloqueo
  async function refreshBootstrap(silent) {
    try {
      const data = await api('/bootstrap');
      store.data = data;
      const prov = data.wallboard?.telephony_provider || 'LISTO';
      $('txt-provider').textContent = prov === 'ASTERISK_ARI' ? 'Asterisk SIP' : prov === 'LIVEKIT_SIP' ? 'LiveKit · Zadarma' : prov === 'SIMULATOR' ? 'Cloud API' : 'Click-to-Dial';
      renderSelectors();
      applyRolePermissions();
      renderInboundBanner();
      updateSidebarCounts();
      markAllDirty();
      renderActiveTab();
      if (!silent) {
        loadContacts();
        if (store.activeTab === 'cdr') loadCdr();
      }
    } catch (e) {
      if (!silent) toast(e.message, true);
    }
  }

  function updateSidebarCounts() {
    const lists = store.data?.lists || [];
    const totalLeads = lists.reduce((a, l) => a + Number(l.valid_contacts || 0), 0);
    const activeCalls = store.data?.wallboard?.kpis?.active_calls || 0;
    const routingCnt = (store.data?.wallboard?.predictive_routing || []).length;
    $('cnt-desk').textContent = routingCnt || totalLeads || '';
    $('cnt-lists').textContent = totalLeads || '';
    $('cnt-wb').textContent = activeCalls ? String(activeCalls) : '';
  }

  function renderSelectors() {
    const agents = store.data.wallboard.agents || [];
    const agSel = $('sel-active-agent');
    if (!store.activeAgentId && agents.length) store.activeAgentId = agents[0].id;
    agSel.innerHTML = agents.map((a) => '<option value="' + esc(a.id) + '">' + esc(a.display_name) + '</option>').join('');
    agSel.value = store.activeAgentId;
    const cur = agents.find((a) => a.id === store.activeAgentId);
    if (cur) {
      $('sel-agent-status').value = cur.status;
      $('sp-ext').textContent = 'Ext. ' + cur.sip_extension + ' · ' + cur.display_name;
    }

    const camps = store.data.wallboard.campaigns || [];
    const prevCmp = $('desk-campaign').value;
    $('desk-campaign').innerHTML = camps.length
      ? camps.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.name) + ' (' + esc(c.dialing_mode) + ')</option>').join('')
      : '<option value="">Sin campañas</option>';
    if (prevCmp && camps.some((c) => c.id === prevCmp)) $('desk-campaign').value = prevCmp;

    const listOpts = (store.data.lists || []).map((l) => '<option value="' + esc(l.id) + '">' + esc(l.name) + ' (' + l.valid_contacts + ')</option>').join('');
    const prevImp = $('imp-list-select').value;
    $('imp-list-select').innerHTML = listOpts;
    if (prevImp && store.data.lists.some((l) => l.id === prevImp)) $('imp-list-select').value = prevImp;
    $('cmp-list').innerHTML = listOpts;
    $('cmp-queue').innerHTML = (store.data.queues || []).map((q) => '<option value="' + esc(q.id) + '">' + esc(q.name) + '</option>').join('');
    $('cmp-script').innerHTML = (store.data.scripts || []).map((s) => '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>').join('');

    const disps = store.data.dispositions || [];
    $('disp-code').innerHTML = disps.map((d) => '<option value="' + esc(d.code) + '">' + esc(d.label) + '</option>').join('');
    renderQuickDispChips(disps);

    // Poblar filtro de asesores en Historial
    const cdrAg = $('cdr-filter-agent');
    if (cdrAg) {
      const prevAg = cdrAg.value;
      cdrAg.innerHTML = '<option value="">Todos los asesores</option>' + agents.map((a) => '<option value="' + esc(a.id) + '">' + esc(a.display_name) + '</option>').join('');
      if (prevAg && agents.some((a) => a.id === prevAg)) cdrAg.value = prevAg;
    }

    syncAllKuotaSelects();
  }

  function renderQuickDispChips(disps) {
    const wrap = $('quick-disp-chips');
    if (!wrap) return;
    const cur = $('disp-code').value;
    wrap.innerHTML = disps.slice(0, 7).map((d) =>
      '<button type="button" class="disp-chip' + (d.code === cur ? ' selected' : '') + '" data-qdisp="' + esc(d.code) + '">' + esc(d.label.split('·')[0].trim()) + '</button>'
    ).join('');
  }

  // ------------------------------------------------------------------ Cola prioritaria en Escritorio (0ms selección)
  function renderDeskQueue() {
    const wrap = $('desk-queue-list');
    if (!wrap) return;
    const q = ($('desk-queue-search')?.value || '').trim().toLowerCase();
    // Usar contactos cargados o recomendaciones del wallboard
    const source = store.contactsCache.length
      ? store.contactsCache.filter((c) => !['DNC', 'CONVERTED', 'EXHAUSTED'].includes(c.status))
      : (store.data?.wallboard?.predictive_routing || []).map((r) => ({
          id: r.contact_id, full_name: r.full_name, business_name: r.business_name, phone_e164: r.phone_e164,
          kyc_status: r.kyc_status, conversion_prob_pct: r.conversion_prob_pct, conversion_tier: r.tier, city: ''
        }));

    const filtered = q
      ? source.filter((c) => [c.full_name, c.business_name, c.phone_e164, c.ruc, c.city].some((v) => String(v || '').toLowerCase().includes(q)))
      : source;

    const top = filtered.slice(0, 40);
    $('desk-queue-count').textContent = filtered.length + ' pendientes';
    if (!top.length) {
      wrap.innerHTML = '<div class="muted" style="padding:10px">Sin contactos pendientes. Sube un Excel o pulsa Sincronizar KYC.</div>';
      return;
    }
    const selId = store.activeContact?.id;
    wrap.innerHTML = top.map((c) => {
      const prob = c.conversion_prob_pct ?? 55;
      const tier = c.kyc_status || c.conversion_tier || '';
      return '<button type="button" class="queue-item' + (c.id === selId ? ' selected' : '') + '" data-pick-contact="' + esc(c.id) + '">' +
        '<div class="queue-name truncate">' + esc(c.full_name) + '</div>' +
        '<div class="queue-meta"><span class="mono">' + esc(c.phone_e164) + '</span>' +
        '<span class="badge ' + badgeFor(tier || (prob >= 70 ? 'HOT' : 'WARM')) + ' tnum">' + prob + '%' + (tier ? ' · ' + esc(tier) : '') + '</span></div>' +
        '</button>';
    }).join('');
  }

  function updateDialLinks(phone) {
    const cleanP = String(phone || '').replace(/[^\d+]/g, '');
    const digits = cleanP.replace(/\D/g, '');
    $('lnk-mobile-dial').href = cleanP ? 'tel:' + cleanP : '#';
    const sipDomain = store.data?.stack?.webrtc_softphone?.sip_domain || 'pbx.kuota.local';
    $('lnk-linphone-dial').href = cleanP ? 'sip:' + cleanP + '@' + sipDomain : '#';
    const msg = encodeURIComponent($('wa-message').value || 'Hola, te contactamos de Kuota Perú.');
    $('lnk-wa-direct').href = digits ? 'https://wa.me/' + digits + '?text=' + msg : '#';
    if (cleanP) {
      $('qr-svg-wrap').innerHTML = buildQrSvg('tel:' + cleanP);
      $('qr-phone-caption').textContent = cleanP;
    }
  }

  // ------------------------------------------------------------------ Escritorio: Ficha 360 + Softphone + Ribbon persistente
  function renderActiveDesk() {
    const c = store.activeContact;
    const call = store.activeCall;
    const scr = store.activeScript;

    if (c) {
      const prob = c.conversion_prob_pct ?? store.activeRouting?.conversion_prob_pct;
      const tier = c.kyc_status || c.conversion_tier || store.activeRouting?.tier || '';
      const reasons = c.routing_reasons ?? store.activeRouting?.reasons ?? [];
      let cf = {};
      try { cf = typeof c.custom_fields_json === 'string' ? JSON.parse(c.custom_fields_json || '{}') : (c.custom_fields || {}); } catch { cf = {}; }
      const webUrl = cf.web && /^https?:\/\//i.test(cf.web) ? cf.web : '';
      const mapsUrl = cf.maps && /^https?:\/\//i.test(cf.maps) ? cf.maps : '';
      const bestPhone = c.alt_phone_e164 && !/^\+519/.test(c.phone_e164) ? c.alt_phone_e164 : c.phone_e164;

      $('ctc-status-badge').className = 'badge ' + badgeFor(tier || c.status);
      $('ctc-status-badge').textContent = prob != null ? ('Prioridad ' + prob + '%' + (tier ? ' · Tier ' + tier : '')) : c.status;

      const extras = [
        cf.direccion ? '<span class="muted"><strong>Dir:</strong> ' + esc(cf.direccion) + '</span>' : '',
        cf.rating && Number(cf.rating) > 0 ? '<span class="badge b-warn">★ ' + esc(cf.rating) + ' (' + esc(cf.reseñas || 0) + ')</span>' : '',
        cf['señal_mayorista'] ? '<span class="badge b-blue">Mayorista</span>' : '',
        c.alt_phone_e164 && c.alt_phone_e164 !== c.phone_e164 ? '<span class="badge b-ok mono">WA: ' + esc(c.alt_phone_e164) + '</span>' : '',
        c.email ? '<span class="muted">' + esc(c.email) + '</span>' : '',
        webUrl ? '<a href="' + esc(webUrl) + '" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">Web</a>' : '',
        mapsUrl ? '<a href="' + esc(mapsUrl) + '" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">Maps</a>' : ''
      ].filter(Boolean).join(' ');

      $('desk-contact-body').innerHTML =
        '<div class="ficha-grid">' +
          '<div><div class="ficha-k">Cliente / Comercio</div><div class="ficha-v">' + esc(c.full_name) + '</div></div>' +
          '<div><div class="ficha-k">Teléfono</div><div class="ficha-v mono" style="color:var(--primary)">' + esc(c.phone_e164) + '</div></div>' +
          '<div><div class="ficha-k">RUC / Documento</div><div class="ficha-v mono">' + esc(c.ruc || c.dni || '—') + '</div></div>' +
          '<div><div class="ficha-k">Zona / Distrito</div><div class="ficha-v">' + esc(c.city || 'Lima') + (c.district ? ' · ' + esc(c.district) : '') + '</div></div>' +
          '<div><div class="ficha-k">Rubro</div><div class="ficha-v">' + esc(c.segment || 'General') + '</div></div>' +
          '<div><div class="ficha-k">Intentos · Saldo</div><div class="ficha-v tnum">' + (c.attempts || 0) + ' · S/ ' + (Number(c.debt_cents || 0) / 100).toFixed(2) + '</div></div>' +
        '</div>' +
        (extras ? '<div class="row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">' + extras + '</div>' : '') +
        (reasons.length ? '<div class="row" style="margin-top:8px">' + reasons.map((r) => '<span class="badge b-gray">' + esc(r) + '</span>').join('') + '</div>' : '');

      $('sp-manual-phone').value = bestPhone;
      $('pay-soles').value = (Number(c.debt_cents || 0) / 100).toFixed(2);
      updateDialLinks(bestPhone);
    }

    if (scr) {
      $('script-name-label').textContent = scr.name;
      const lines = String(scr.body_rendered || scr.body_markdown || '').split('\n').map((l) => '<div class="script-line">' + esc(l).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') + '</div>').join('');
      const objs = (scr.objections || []).map((o) => '<details class="fold" style="margin-top:6px"><summary>' + esc(o.objection) + '</summary><div class="fold-body" style="font-size:12.5px">' + esc(o.response) + '</div></details>').join('');
      $('desk-script-body').innerHTML =
        '<div class="script-greeting">' + esc(scr.greeting_rendered || scr.greeting) + '</div>' + lines + objs;
      if (!$('wa-message').value && scr.whatsapp_rendered) { $('wa-message').value = scr.whatsapp_rendered; updateCxLetterLimit('wa-message', 'wa-msg-limit', 500); }
      updateDialLinks($('sp-manual-phone').value);
    }

    // Estado de llamada + Cinta persistente superior + Cronómetro
    clearInterval(store.callTimer);
    clearInterval(store.acwTimer);
    const active = call && ['QUEUED','DIALING','RINGING','AMD_CHECK','ANSWERED','IN_PROGRESS','ON_HOLD','WRAP_UP'].includes(call.status);
    $('sp-call-badge').className = 'badge ' + badgeFor(call?.status || 'IDLE');
    $('sp-call-badge').textContent = call ? call.status : 'LISTO';
    $('sp-target').textContent = call ? (c ? c.full_name + ' · ' : '') + call.to_number : 'Listo para llamar';

    $('btn-sp-answer').disabled = !(call && ['RINGING','DIALING','AMD_CHECK'].includes(call.status));
    $('btn-sp-voicemail').disabled = !(call && ['RINGING','DIALING','AMD_CHECK'].includes(call.status));
    $('btn-sp-hold').disabled = !(call && ['IN_PROGRESS','ON_HOLD','ANSWERED'].includes(call.status));
    $('btn-sp-mute').disabled = !(call && ['IN_PROGRESS','ON_HOLD','ANSWERED'].includes(call.status));
    $('btn-sp-rec').disabled = !(call && ['RINGING','DIALING','ANSWERED','IN_PROGRESS','ON_HOLD'].includes(call.status));
    $('btn-sp-hangup').disabled = !(call && ['RINGING','DIALING','AMD_CHECK','ANSWERED','IN_PROGRESS','ON_HOLD'].includes(call.status));
    $('btn-save-disposition').disabled = !call;
    $('btn-send-wa').disabled = !call;
    $('btn-issue-link').disabled = !call;
    $('btn-run-qa').disabled = !call;
    $('btn-sp-hold').textContent = call?.status === 'ON_HOLD' ? 'Reanudar' : 'Retener';
    $('btn-sp-mute').textContent = store.muted ? 'Quitar mute' : 'Silenciar';

    // Cinta superior persistente si hay llamada activa
    const ribbon = $('active-call-ribbon');
    if (active) {
      ribbon.classList.remove('hidden');
      $('ribbon-target').textContent = (c ? c.full_name + ' · ' : '') + call.to_number;
      $('ribbon-status').textContent = call.status;
      $('ribbon-mute').textContent = store.muted ? 'Quitar mute' : 'Silenciar';
      $('ribbon-hold').textContent = call.status === 'ON_HOLD' ? 'Reanudar' : 'Retener';
    } else {
      ribbon.classList.add('hidden');
    }

    // Cronómetro ACW (Post-llamada) si está en WRAP_UP
    const acwPill = $('acw-timer-pill');
    if (call && call.status === 'WRAP_UP' && call.ended_at) {
      acwPill.classList.remove('hidden');
      const endTs = new Date(call.ended_at).getTime();
      const tickAcw = () => { acwPill.textContent = 'Post-llamada ' + fmtSec((Date.now() - endTs) / 1000); };
      tickAcw();
      store.acwTimer = setInterval(tickAcw, 1000);
    } else {
      acwPill.classList.add('hidden');
    }

    if (active && call.status !== 'WRAP_UP' && (call.answered_at || call.dialed_at)) {
      const refTs = new Date(call.answered_at || call.dialed_at).getTime();
      const tick = () => {
        const s = fmtSec((Date.now() - refTs) / 1000);
        $('sp-timer').textContent = s;
        $('ribbon-timer').textContent = s;
      };
      tick();
      store.callTimer = setInterval(tick, 1000);
    } else {
      const s = fmtSec(call?.talk_sec || 0);
      $('sp-timer').textContent = s;
      $('ribbon-timer').textContent = s;
    }
  }

  // ------------------------------------------------------------------ Tab Base de Leads
  function renderListsTab() {
    const lists = store.data.lists || [];
    const curAg = getCurrentAgent();
    const canExp = !curAg || ['SUPERVISOR', 'ADMIN'].includes(curAg.role) || Boolean(curAg.can_export);
    $('lists-tbody').innerHTML = lists.length
      ? lists.map((l) =>
          '<tr><td><strong>' + esc(l.name) + '</strong><div class="muted">' + esc(l.refresh_strategy) + '</div></td>' +
          '<td><span class="badge b-blue">' + esc(l.source_type) + '</span></td>' +
          '<td class="tnum"><strong>' + l.valid_contacts + '</strong> / ' + l.total_contacts + '</td>' +
          '<td><div class="row" style="gap:5px">' +
            '<button type="button" class="btn btn-soft btn-sm" data-select-list="' + esc(l.id) + '">Ver</button>' +
            (canExp ? '<button type="button" class="btn btn-ghost btn-sm" data-exp-xlsx="' + esc(l.id) + '">.XLSX</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-exp-csv="' + esc(l.id) + '">.CSV</button>' : '') +
          '</div></td></tr>'
        ).join('')
      : '<tr><td colspan="4" class="muted">Sin bases aún.</td></tr>';
  }

  async function loadContacts() {
    const listId = $('imp-list-select')?.value || store.data?.lists?.[0]?.id || '';
    const p = new URLSearchParams();
    if (listId) p.set('list_id', listId);
    if ($('ctc-search')?.value.trim()) p.set('q', $('ctc-search').value.trim());
    if ($('ctc-filter-status')?.value) p.set('status', $('ctc-filter-status').value);
    try {
      const res = await api('/contacts?' + p.toString());
      store.contactsCache = res.data || [];
      renderDeskQueue();
      if (store.activeTab === 'lists') renderContactsTable();
      else store.dirty.lists = true;
    } catch {}
  }

  function renderContactsTable() {
    const rows = store.contactsCache || [];
    $('contacts-tbody').innerHTML = rows.length
      ? rows.map((c) => {
          const p = c.conversion_prob_pct ?? 50;
          return '<tr><td><strong>' + esc(c.full_name) + '</strong><div class="muted">' + esc(c.city || '') + (c.district ? ' · ' + esc(c.district) : '') + '</div></td>' +
            '<td><span class="badge ' + badgeFor(c.kyc_status || c.conversion_tier) + ' tnum">' + p + '%' + (c.kyc_status ? ' · ' + esc(c.kyc_status) : '') + '</span></td>' +
            '<td class="mono">' + esc(c.phone_e164) + '</td><td class="mono">' + esc(c.ruc || c.dni || '—') + '</td>' +
            '<td>' + esc(c.segment || 'General') + '</td>' +
            '<td><span class="badge ' + badgeFor(c.status) + '">' + esc(c.status) + '</span> <span class="muted">(' + c.attempts + ')</span></td>' +
            '<td><button type="button" class="btn btn-primary btn-sm" data-dial-contact="' + esc(c.id) + '">Llamar</button></td></tr>';
        }).join('')
      : '<tr><td colspan="7" class="muted">Sin contactos. Sube un Excel o pulsa Sincronizar KYC.</td></tr>';
  }

  // ------------------------------------------------------------------ Tab Campañas
  function renderCampaignsTab() {
    const camps = store.data.wallboard.campaigns || [];
    $('campaigns-tbody').innerHTML = camps.length
      ? camps.map((c) => {
          const tot = Number(c.valid_contacts || 0), pend = Number(c.pending_contacts || 0);
          const pct = tot > 0 ? Math.min(100, Math.round(((tot - pend) / tot) * 100)) : 0;
          return '<tr><td><strong>' + esc(c.name) + '</strong><div class="muted">' + esc(c.list_name || '') + '</div></td>' +
            '<td><span class="badge b-blue">' + esc(c.dialing_mode) + '</span></td>' +
            '<td style="min-width:170px"><div class="tnum" style="font-size:12px"><strong>' + (tot - pend) + '/' + tot + '</strong> · ' + c.converted_contacts + ' conv.</div><div class="bar-track" style="margin-top:5px"><div class="bar-fill" style="width:' + pct + '%"></div></div></td>' +
            '<td><span class="badge ' + badgeFor(c.status) + '">' + esc(c.status) + '</span></td>' +
            '<td><div class="row" style="gap:5px">' +
              (c.status !== 'RUNNING' ? '<button type="button" class="btn btn-ok btn-sm" data-cmp-start="' + esc(c.id) + '">Iniciar</button>' : '<button type="button" class="btn btn-warn btn-sm" data-cmp-pause="' + esc(c.id) + '">Pausar</button>') +
              '<button type="button" class="btn btn-ghost btn-sm" data-cmp-tick="' + esc(c.id) + '">Disparar ciclo</button>' +
            '</div></td></tr>';
        }).join('')
      : '<tr><td colspan="5" class="muted">Crea tu primera campaña.</td></tr>';
  }

  // ------------------------------------------------------------------ Tab Métricas Avanzadas (WEM + Embudo + Asesores + Zonas + Costo SIP)
  function renderMetricsTab() {
    const wb = store.data.wallboard;
    const k = wb.kpis || {};
    const abBad = Number(k.abandon_rate_pct || 0) > 3;

    const kpiRows = [
      ['Contactabilidad (ASR)', (k.asr_pct ?? 0) + '%', (k.answered_calls ?? 0) + ' de ' + (k.total_calls ?? 0) + ' llamadas', 'var(--primary)'],
      ['Nivel de Servicio (SLA ≤20s)', (k.service_level_20s_pct ?? 100) + '%', 'Respuestas rápidas', 'var(--ok)'],
      ['Conversión', (k.conversion_pct ?? 0) + '%', (k.converted_calls ?? 0) + ' cierres · ' + (k.whatsapp_sent ?? 0) + ' WA', 'var(--ok)'],
      ['AHT Promedio', fmtSec(k.aht_sec || 0), 'Abandono: ' + (k.abandon_rate_pct ?? 0) + '%', abBad ? 'var(--bad)' : 'var(--ink)'],
      ['Ocupación del Equipo', (k.occupancy_pct ?? 0) + '%', (k.active_calls ?? 0) + ' activas ahora', 'var(--primary)'],
      ['Consumo SIP Est.', '$' + Number(k.estimated_sip_usd || 0).toFixed(2), (k.total_talk_min ?? 0) + ' min · Zadarma', 'var(--ink)']
    ];
    $('wb-kpis').innerHTML = kpiRows.map(([title, val, sub, col]) =>
      '<div class="kpi-card"><div class="kpi-k">' + title + '</div><div class="kpi-val tnum" data-cx-odo="' + esc(val) + '" style="color:' + col + '">' + esc(val) + '</div><div class="kpi-sub">' + sub + '</div></div>'
    ).join('');
    mountCxOdometers($('wb-kpis'));

    // Embudo de conversión real
    const f = wb.funnel || { total_leads: 0, dialed_leads: 0, answered_calls: 0, omnichannel_touches: 0, converted_leads: 0 };
    const fBase = Math.max(1, f.total_leads, f.dialed_leads, f.answered_calls);
    const funnelSteps = [
      ['Base total', f.total_leads, false],
      ['Marcados', f.dialed_leads, false],
      ['Contestados', f.answered_calls, false],
      ['WA / Link Pago', f.omnichannel_touches, false],
      ['Convertidos', f.converted_leads, true]
    ];
    $('wb-funnel').innerHTML = funnelSteps.map(([label, val, isOk]) => {
      const pct = Math.min(100, Math.round((Number(val || 0) / fBase) * 100));
      return '<div class="funnel-row"><span style="font-size:12.5px;font-weight:600">' + label + '</span>' +
        '<div class="bar-track"><div class="bar-fill' + (isOk ? ' ok' : '') + '" style="width:' + pct + '%"></div></div>' +
        '<span class="tnum" style="text-align:right;font-weight:700">' + val + ' <span class="muted">(' + pct + '%)</span></span></div>';
    }).join('');

    // Gráfica SVG limpia por hora
    const series = wb.hourly_series || [];
    const maxV = Math.max(4, ...series.map((s) => s.total || 0));
    const W = 520, H = 165, pad = 26;
    const step = series.length ? (W - pad * 2) / series.length : 80;
    const bars = series.map((s, i) => {
      const x = pad + i * step + 10;
      const bw = Math.max(14, step * 0.28);
      const hTot = Math.max(3, ((s.total || 0) / maxV) * (H - 46));
      const hAns = Math.max(0, ((s.answered || 0) / maxV) * (H - 46));
      return '<rect x="' + x + '" y="' + (H - 26 - hTot) + '" width="' + bw + '" height="' + hTot + '" rx="4" fill="var(--periwinkle)"/>' +
        '<rect x="' + (x + bw + 3) + '" y="' + (H - 26 - hAns) + '" width="' + bw + '" height="' + hAns + '" rx="4" fill="var(--primary)"/>' +
        '<text x="' + (x + bw) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="var(--muted)" font-family="Inter,sans-serif">' + esc(s.label) + '</text>';
    }).join('');
    $('wb-svg-chart').innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">' +
        '<line x1="' + pad + '" y1="' + (H - 26) + '" x2="' + (W - pad) + '" y2="' + (H - 26) + '" stroke="var(--line)"/>' +
        (bars || '<text x="260" y="82" text-anchor="middle" font-size="12" fill="var(--muted)">Sin llamadas registradas aún</text>') +
      '</svg>' +
      '<div class="row" style="margin-top:4px;font-size:11.5px;color:var(--muted)"><span>■ Total</span><span style="color:var(--primary)">■ Contestadas</span></div>';

    // Leaderboard de asesores
    const lb = wb.agent_leaderboard || [];
    $('wb-agents-tbody').innerHTML = lb.length
      ? lb.map((a) =>
          '<tr><td><strong>' + esc(a.display_name) + '</strong> <span class="muted">Ext. ' + esc(a.sip_extension) + '</span></td>' +
          '<td><span class="badge ' + badgeFor(a.status) + '">' + esc(a.status) + '</span></td>' +
          '<td class="tnum">' + a.total_calls + '</td><td class="tnum">' + a.asr_pct + '%</td>' +
          '<td class="tnum"><strong>' + a.converted_calls + '</strong></td><td class="tnum">' + fmtSec(a.avg_talk_sec) + '</td></tr>'
        ).join('')
      : '<tr><td colspan="6" class="muted">Sin datos de asesores.</td></tr>';

    // Segmentación por zona y tier
    const segs = wb.segment_breakdown || [];
    $('wb-segments-tbody').innerHTML = segs.length
      ? segs.map((s) => {
          const prog = s.total_leads ? Math.round((s.dialed_leads / s.total_leads) * 100) : 0;
          return '<tr><td><strong>' + esc(s.zone) + '</strong></td><td><span class="badge ' + badgeFor(s.tier) + '">' + esc(s.tier) + '</span></td>' +
            '<td class="tnum">' + s.total_leads + '</td><td class="tnum">' + s.dialed_leads + ' (' + prog + '%)</td>' +
            '<td class="tnum"><strong>' + s.converted_leads + '</strong></td></tr>';
        }).join('')
      : '<tr><td colspan="5" class="muted">Sin segmentos aún.</td></tr>';

    // Priorización de leads (Top 10)
    const routing = wb.predictive_routing || [];
    $('wb-routing-tbody').innerHTML = routing.length
      ? routing.slice(0, 10).map((r) =>
          '<tr><td><strong>' + esc(r.full_name) + '</strong><div class="muted mono">' + esc(r.phone_e164) + '</div></td>' +
          '<td><span class="badge ' + badgeFor(r.tier) + ' tnum">' + r.conversion_prob_pct + '%</span></td>' +
          '<td>' + (r.reasons || []).slice(0, 2).map((x) => '<span class="badge b-gray" style="margin-right:4px">' + esc(x) + '</span>').join('') + '</td>' +
          '<td>' + esc(r.recommended_agent_name || '—') + '</td>' +
          '<td><button type="button" class="btn btn-primary btn-sm" data-route-dial="' + esc(r.contact_id) + '" data-route-agent="' + esc(r.recommended_agent_id || '') + '">Llamar</button></td></tr>'
        ).join('')
      : '<tr><td colspan="5" class="muted">Sin leads pendientes.</td></tr>';

    // Salud de Troncales SIP (Circuit Breaker) + Supervisión activa
    const trunks = wb.trunks || [];
    $('wb-trunks-list').innerHTML = trunks.length
      ? trunks.map((t) =>
          '<div class="between" style="padding:8px 0;border-bottom:1px solid var(--line)">' +
          '<div><strong>' + esc(t.trunk) + '</strong><div class="muted">Intentos: ' + t.total_attempts + ' · Latencia: ' + t.avg_latency_ms + ' ms</div></div>' +
          '<span class="badge ' + badgeFor(t.circuit_state) + '">' + esc(t.circuit_state) + '</span></div>'
        ).join('')
      : '<div class="muted">Sin troncales registradas.</div>';

    const act = wb.active_calls || [];
    const curAg = getCurrentAgent();
    const isSup = !curAg || ['SUPERVISOR', 'ADMIN'].includes(curAg.role);
    $('wb-active-tbody').innerHTML = act.length
      ? act.map((c) =>
          '<tr><td class="mono">' + esc(c.id) + '</td><td><strong>' + esc(c.contact_name || c.to_number) + '</strong></td>' +
          '<td>' + esc(c.agent_name || '—') + '</td><td><span class="badge ' + badgeFor(c.status) + '">' + esc(c.status) + '</span></td>' +
          '<td>' + (isSup ? '<div class="row" style="gap:4px">' +
            '<button type="button" class="btn btn-ghost btn-sm" data-sup="MONITOR" data-call="' + esc(c.id) + '">Escuchar</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-sup="WHISPER" data-call="' + esc(c.id) + '">Susurrar</button>' +
            '<button type="button" class="btn btn-warn btn-sm" data-sup="BARGE" data-call="' + esc(c.id) + '">Intervenir</button>' +
          '</div>' : '<span class="muted">Solo supervisor</span>') + '</td></tr>'
        ).join('')
      : '<tr><td colspan="5" class="muted">No hay llamadas en curso.</td></tr>';
  }

  function getCurrentAgent() {
    return (store.data?.wallboard?.agents || []).find((a) => a.id === store.activeAgentId) || null;
  }

  function applyRolePermissions() {
    const ag = getCurrentAgent();
    if (!ag) return;
    const isSup = ['SUPERVISOR', 'ADMIN'].includes(ag.role);
    const canExp = isSup || Boolean(ag.can_export);
    document.querySelectorAll('.nav-item[data-tab="infra"]').forEach((el) => el.classList.toggle('hidden', !isSup));
    if (!isSup && store.activeTab === 'infra') switchTab('desk');
    const expCdr = $('btn-export-cdr-csv');
    if (expCdr) expCdr.classList.toggle('hidden', !canExp);
    document.querySelectorAll('[data-exp-xlsx],[data-exp-csv]').forEach((el) => el.classList.toggle('hidden', !canExp));
    if (!isSup && $('cdr-filter-agent')) {
      $('cdr-filter-agent').value = ag.id;
      syncKuotaSelect($('cdr-filter-agent'));
    }
  }

  let lastInboundAlertId = null;
  function renderInboundBanner() {
    const banner = $('inbound-banner');
    if (!banner) return;
    const list = store.data?.wallboard?.inbound_ringing || [];
    const call = list[0];
    if (!call) {
      banner.classList.add('hidden');
      store.pendingInbound = null;
      return;
    }
    store.pendingInbound = call;
    $('inbound-caller-name').textContent = call.business_name || call.contact_name || ('Entrante ' + call.from_number);
    $('inbound-caller-meta').textContent = call.from_number + (call.ruc ? (' · RUC ' + call.ruc) : '') + (call.city ? (' · ' + call.city) : '');
    banner.classList.remove('hidden');
    if (lastInboundAlertId !== call.id) {
      lastInboundAlertId = call.id;
      playTone(440, 480, 400);
      toast('Llamada entrante: ' + (call.business_name || call.contact_name || call.from_number));
    }
  }

  // ------------------------------------------------------------------ Tab Historial & Grabaciones (con filtros avanzados)
  async function loadCdr() {
    try {
      const p = new URLSearchParams({ limit: '200' });
      const q = ($('cdr-filter-q')?.value || '').trim();
      const st = $('cdr-filter-status')?.value || '';
      const ag = $('cdr-filter-agent')?.value || '';
      const media = $('cdr-filter-media')?.value || '';
      const days = $('cdr-filter-days')?.value || '0';
      if (q) p.set('q', q);
      if (st) p.set('status', st);
      if (ag) p.set('agent_id', ag);
      if (media === 'REC') p.set('has_recording', '1');
      if (Number(days) > 0) p.set('days', days);
      const res = await api('/calls?' + p.toString());
      let rows = res.data || [];
      if (media === 'QA') rows = rows.filter((c) => c.qa_score != null);
      store.cdrCache = rows;
      renderCdrTable();
      store.dirty.cdr = false;
    } catch {}
  }

  function renderCdrTable() {
    const rows = store.cdrCache || [];
    if ($('cdr-count-label')) $('cdr-count-label').textContent = rows.length + ' llamada' + (rows.length === 1 ? '' : 's') + ' encontrada' + (rows.length === 1 ? '' : 's');
    $('cdr-tbody').innerHTML = rows.length
      ? rows.map((c) => {
          const hasRec = Boolean(c.recording_url && c.recording_url.endsWith('/recording'));
          return '<tr><td class="muted tnum">' + new Date(c.created_at).toLocaleString('es-PE', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }) + '</td>' +
            '<td><strong>' + esc(c.contact_name || c.to_number) + '</strong><div class="muted mono">' + esc(c.to_number) + '</div></td>' +
            '<td>' + esc(c.agent_name || '—') + '</td>' +
            '<td><span class="badge ' + badgeFor(c.disposition_code || c.status) + '">' + esc(c.disposition_code || c.status) + '</span></td>' +
            '<td class="mono">' + fmtSec(c.talk_sec || 0) + '</td>' +
            '<td>' + (hasRec ? '<span class="badge b-ok">Audio</span>' : '<span class="muted">—</span>') + '</td>' +
            '<td>' + (c.qa_score != null ? ('<strong>' + c.qa_score + '/100</strong>') : '—') + '</td>' +
            '<td><button type="button" class="btn btn-soft btn-sm" data-view-cdr="' + esc(c.id) + '">Detalle</button></td></tr>';
        }).join('')
      : '<tr><td colspan="8" class="muted">Sin llamadas que coincidan con estos filtros.</td></tr>';
  }

  function exportFilteredCdrCsv() {
    const rows = store.cdrCache || [];
    if (!rows.length) return toast('No hay llamadas para exportar.', true);
    const escCsv = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const hdr = ['fecha', 'id', 'cliente', 'telefono', 'asesor', 'estado', 'tipificacion', 'duracion_seg', 'qa', 'grabacion', 'notas'];
    const lines = [hdr.join(','), ...rows.map((c) => [
      c.created_at, c.id, c.contact_name || '', c.to_number, c.agent_name || '', c.status,
      c.disposition_code || '', c.talk_sec || 0, c.qa_score ?? '', c.recording_url ? 'SI' : 'NO', c.disposition_notes || ''
    ].map(escCsv).join(','))];
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = u; a.download = 'historial_llamadas_kuota.csv'; a.click();
    URL.revokeObjectURL(u);
  }

  // ------------------------------------------------------------------ Tab Configuración
  function renderInfraTab() {
    const svcs = store.data.stack?.services || {};
    $('infra-stack-list').innerHTML = Object.entries(svcs).map(([k, v]) => {
      const st = v.status || 'ok';
      return '<div class="between" style="padding:8px 0;border-bottom:1px solid var(--line)">' +
        '<div><strong>' + esc(k.replace(/_/g, ' ')) + '</strong><div class="muted">' + esc(v.url || (st === 'not_configured' ? 'No configurado' : (v.repo || ''))) + '</div></div>' +
        '<span class="badge ' + badgeFor(st === 'ok' ? 'OK' : st === 'not_configured' ? 'PAUSED' : 'FAILED') + '">' + esc(st.toUpperCase()) + '</span></div>';
    }).join('');

    $('team-tbody').innerHTML = (store.data.wallboard.agents || []).map((a) =>
      '<tr><td><strong>' + esc(a.display_name) + '</strong>' + (a.has_pin ? ' <span class="badge b-blue">PIN</span>' : '') + '</td><td class="mono">' + esc(a.sip_extension) + '</td>' +
      '<td>' + esc(a.role) + (a.can_export ? ' <span class="muted">· Exp</span>' : '') + '</td><td><span class="badge ' + badgeFor(a.status) + '">' + esc(a.status) + '</span></td>' +
      '<td><button type="button" class="btn btn-ghost btn-sm" data-cfg-agent="' + esc(a.id) + '">PIN / Rol</button></td></tr>'
    ).join('');

    const dnc = store.data.dnc || [];
    $('dnc-tbody').innerHTML = dnc.length
      ? dnc.map((d) => '<tr><td class="mono">' + esc(d.phone_e164) + '</td><td>' + esc(d.reason || '—') + '</td><td><button type="button" class="btn btn-ghost btn-sm" data-del-dnc="' + esc(d.phone_e164) + '">Quitar</button></td></tr>').join('')
      : '<tr><td colspan="3" class="muted">Sin números bloqueados.</td></tr>';
  }

  async function connectAudioForDialResult(res, phoneFallback) {
    if (!res || res.blocked) return false;
    if (res.call?.status === 'FAILED') {
      toast(res.detail || 'La llamada falló al originarse en el carrier.', true);
      return false;
    }
    if (res.webrtc_token && res.livekit_url) {
      return await webrtc.joinLiveKitRoom({
        url: res.livekit_url,
        token: res.webrtc_token,
        callId: res.call?.id,
        target: res.call?.to_number || phoneFallback
      });
    }
    if (webrtc.registered && webrtc.mode === 'SIP_WS') {
      return await webrtc.dial(phoneFallback || res.call?.to_number, res.call?.id);
    }
    return false;
  }

  // ------------------------------------------------------------------ Acciones de llamada & Escritorio
  async function pullNext(autoDial) {
    const cmpId = $('desk-campaign').value;
    const useWebRtc = Boolean(autoDial && webrtc.registered);
    try {
      const res = await api('/calls/next', {
        method: 'POST',
        body: { campaign_id: cmpId, agent_id: store.activeAgentId, auto_dial: autoDial, media_mode: useWebRtc ? 'BROWSER_WEBRTC' : 'SERVER_GATEWAY', bypass_calling_hours: true }
      });
      if (!res.contact) return toast(res.message || 'No quedan contactos pendientes.', true);
      store.activeContact = res.contact;
      store.activeCall = res.call;
      store.activeScript = res.script;
      store.activeRouting = res.routing || null;
      $('wa-message').value = res.script?.whatsapp_rendered || '';
      updateCxLetterLimit('wa-message', 'wa-msg-limit', 500);
      $('issued-link-box').classList.add('hidden');
      $('desk-qa-box').innerHTML = '<span class="muted">Sin análisis aún.</span>';
      renderDeskQueue();
      renderActiveDesk();
      if (autoDial) {
        playTone(440, 480, 220);
        await connectAudioForDialResult(res, $('sp-manual-phone').value || res.contact.phone_e164);
      }
    } catch (err) { toast(err.message, true); }
  }

  async function dialContactId(contactId, agentOverride) {
    const useWebRtc = webrtc.registered;
    try {
      const res = await api('/calls/dial', {
        method: 'POST',
        body: {
          contact_id: contactId,
          campaign_id: $('desk-campaign').value || null,
          agent_id: agentOverride || store.activeAgentId,
          media_mode: useWebRtc ? 'BROWSER_WEBRTC' : 'SERVER_GATEWAY',
          bypass_calling_hours: true
        }
      });
      store.activeCall = res.call;
      if (res.contact) store.activeContact = res.contact;
      if (res.script) store.activeScript = res.script;
      switchTab('desk');
      renderDeskQueue();
      renderActiveDesk();
      playTone(440, 480, 220);
      await connectAudioForDialResult(res, $('sp-manual-phone').value || res.call?.to_number);
    } catch (err) { toast(err.message, true); }
  }

  async function callAction(action) {
    if (!store.activeCall) return;
    try {
      store.activeCall = await api('/calls/' + encodeURIComponent(store.activeCall.id) + '/action', {
        method: 'POST',
        body: { action, agent_id: store.activeAgentId }
      });
      renderActiveDesk();
      scheduleSseSync();
    } catch (err) { toast(err.message, true); }
  }

  async function runQuickWebRtcTest(code, label) {
    $('sp-manual-phone').value = code;
    updateDialLinks(code);
    if (!webrtc.registered) {
      const ok = await webrtc.connect(() => api('/agents/' + encodeURIComponent(store.activeAgentId) + '/webrtc-credentials'), { silent: false });
      if (!ok) return;
    }
    try {
      const res = await api('/calls/dial', {
        method: 'POST',
        body: { to_number: code, campaign_id: $('desk-campaign').value || null, agent_id: store.activeAgentId, media_mode: 'BROWSER_WEBRTC', bypass_calling_hours: true }
      });
      store.activeCall = res.call;
      renderActiveDesk();
      const dialed = await connectAudioForDialResult(res, code);
      if (dialed) toast('Prueba iniciada: ' + label);
    } catch (err) { toast(err.message, true); }
  }

  // ------------------------------------------------------------------ Command Palette (Ctrl+K)
  function openCmdPalette() {
    $('cmd-modal').classList.remove('hidden');
    $('cmd-input').value = '';
    renderCmdResults('');
    setTimeout(() => $('cmd-input').focus(), 20);
  }
  function closeCmdPalette() { $('cmd-modal').classList.add('hidden'); }
  function renderCmdResults(q) {
    const query = q.trim().toLowerCase();
    const hits = [];
    const actions = [
      { type: 'act', id: 'next', title: 'Siguiente lead prioritario', meta: 'Alt+N' },
      { type: 'act', id: 'eco43', title: 'Probar micrófono local (Eco *43)', meta: 'Audio gratis' },
      { type: 'act', id: 'z4444', title: 'Probar enlace Zadarma (4444)', meta: 'Audio gratis' },
      { type: 'act', id: 'metrics', title: 'Ir a Métricas y Embudo', meta: 'Vista' }
    ];
    actions.forEach((a) => { if (!query || a.title.toLowerCase().includes(query)) hits.push(a); });
    const leads = store.contactsCache.filter((c) =>
      !query || [c.full_name, c.business_name, c.phone_e164, c.ruc, c.city].some((v) => String(v || '').toLowerCase().includes(query))
    ).slice(0, 10);
    leads.forEach((c) => hits.push({ type: 'lead', id: c.id, title: c.full_name, meta: c.phone_e164 + (c.ruc ? ' · RUC ' + c.ruc : '') }));
    $('cmd-results').innerHTML = hits.length
      ? hits.map((h) => '<button type="button" class="cmd-hit" data-cmd-type="' + h.type + '" data-cmd-id="' + esc(h.id) + '"><strong>' + esc(h.title) + '</strong><span class="muted mono">' + esc(h.meta) + '</span></button>').join('')
      : '<div class="muted" style="padding:8px">Sin resultados.</div>';
  }

  // ------------------------------------------------------------------ UI Craft Helpers (Odometer, Letter Ring, Focus Mode, Action Feedback)
  const CX_RING_C = 50.265;
  function updateCxLetterLimit(inputId, limitId, maxLen) {
    const inp = $(inputId);
    const wrap = $(limitId);
    if (!inp || !wrap) return;
    const len = (inp.value || '').length;
    const pct = Math.min(1, Math.max(0, len / maxLen));
    const rem = maxLen - len;
    const cnt = wrap.querySelector('.cx-ll-count');
    const fill = wrap.querySelector('.cx-ll-fill');
    if (cnt) cnt.textContent = rem < 0 ? String(rem) : len + '/' + maxLen;
    if (fill) fill.setAttribute('stroke-dashoffset', (CX_RING_C * (1 - pct)).toFixed(2));
    wrap.classList.toggle('is-over', len > maxLen);
    wrap.classList.toggle('is-warn', len <= maxLen && pct >= 0.8);
  }

  function flashCxBtnDone(btn, doneText) {
    if (!btn) return;
    if (!btn.dataset.origTxt) btn.dataset.origTxt = btn.textContent || '';
    btn.textContent = doneText;
    btn.classList.add('is-done');
    clearTimeout(Number(btn.dataset.doneTimer || 0));
    btn.dataset.doneTimer = String(setTimeout(() => {
      btn.textContent = btn.dataset.origTxt || '';
      btn.classList.remove('is-done');
    }, 1700));
  }

  function mountCxOdometers(container) {
    if (!container) return;
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    container.querySelectorAll('[data-cx-odo]').forEach((el) => {
      const txt = el.getAttribute('data-cx-odo') || '';
      if (reduced) { el.textContent = txt; return; }
      const chars = Array.from(txt);
      let html = '<span class="cx-odo-wrap" aria-label="' + esc(txt) + '">';
      chars.forEach((ch) => {
        if (ch >= '0' && ch <= '9') {
          html += '<span class="cx-odo-slot" aria-hidden="true"><span class="cx-odo-strip d-0" data-d="' + ch + '">' +
            '<span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span>' +
            '</span></span>';
        } else {
          html += '<span class="cx-odo-static" aria-hidden="true">' + esc(ch) + '</span>';
        }
      });
      html += '</span>';
      el.innerHTML = html;
      const strips = el.querySelectorAll('.cx-odo-strip[data-d]');
      requestAnimationFrame(() => requestAnimationFrame(() => {
        strips.forEach((s, i) => {
          setTimeout(() => {
            s.classList.remove('d-0');
            s.classList.add('d-' + s.getAttribute('data-d'));
          }, i * 28);
        });
      }));
    });
  }

  function applyFocusMode(on) {
    document.body.classList.toggle('cx-focus-mode', Boolean(on));
    localStorage.setItem('kuota_cx_focus', on ? '1' : '0');
    const btn = $('btn-focus-mode');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const lbl = $('focus-mode-label');
    if (lbl) lbl.textContent = on ? 'Enfoque activo' : 'Modo enfoque';
  }
  applyFocusMode(localStorage.getItem('kuota_cx_focus') === '1');

  // ------------------------------------------------------------------ Listeners
  document.querySelectorAll('.nav-item[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  $('btn-theme').addEventListener('click', () => {
    const bt = $('btn-theme');
    bt.classList.remove('is-pulling');
    void bt.offsetWidth;
    bt.classList.add('is-pulling');
    applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  $('btn-focus-mode')?.addEventListener('click', () => applyFocusMode(!document.body.classList.contains('cx-focus-mode')));
  $('btn-open-cmd').addEventListener('click', openCmdPalette);
  $('btn-close-cmd').addEventListener('click', closeCmdPalette);
  $('cmd-input').addEventListener('input', (e) => renderCmdResults(e.target.value));
  $('cmd-results').addEventListener('click', (e) => {
    const h = e.target.closest('[data-cmd-id]');
    if (!h) return;
    closeCmdPalette();
    if (h.dataset.cmdType === 'lead') {
      const c = store.contactsCache.find((x) => x.id === h.dataset.cmdId);
      if (c) { store.activeContact = c; switchTab('desk'); renderDeskQueue(); renderActiveDesk(); }
      return;
    }
    if (h.dataset.cmdId === 'next') pullNext(false);
    else if (h.dataset.cmdId === 'eco43') runQuickWebRtcTest('*43', 'Eco local *43');
    else if (h.dataset.cmdId === 'z4444') runQuickWebRtcTest('4444', 'Zadarma 4444');
    else if (h.dataset.cmdId === 'metrics') switchTab('wallboard');
  });

  $('sel-active-agent').addEventListener('change', (e) => {
    const nextId = e.target.value;
    const targetAg = (store.data?.wallboard?.agents || []).find((a) => a.id === nextId);
    if (targetAg && targetAg.has_pin && store.verifiedAgentId !== nextId) {
      $('pin-mode').value = 'verify';
      $('pin-agent-id').value = nextId;
      $('pin-modal-title').textContent = 'PIN de ' + targetAg.display_name;
      $('pin-label').textContent = 'Ingresa tu PIN (4 a 6 dígitos) para cambiar a este perfil';
      $('pin-input').value = '';
      $('pin-supervisor-fields').classList.add('hidden');
      $('btn-clear-pin').classList.add('hidden');
      $('pin-modal').classList.remove('hidden');
      setTimeout(() => $('pin-input').focus(), 20);
      e.target.value = store.activeAgentId;
      syncKuotaSelect($('sel-active-agent'));
      return;
    }
    store.activeAgentId = nextId;
    localStorage.setItem('kuota_cx_agent', store.activeAgentId);
    renderSelectors();
    applyRolePermissions();
    if (webrtc.registered) webrtc.connect(() => api('/agents/' + encodeURIComponent(store.activeAgentId) + '/webrtc-credentials'), { silent: true });
  });
  $('sel-agent-status').addEventListener('change', (e) => {
    if (!store.activeAgentId) return;
    api('/agents/' + encodeURIComponent(store.activeAgentId) + '/status', { method: 'PATCH', body: { status: e.target.value } }).catch(() => {});
  });

  $('desk-queue-search').addEventListener('input', renderDeskQueue);
  $('desk-queue-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick-contact]');
    if (!b) return;
    const c = store.contactsCache.find((x) => x.id === b.dataset.pickContact);
    if (c) {
      store.activeContact = c;
      renderDeskQueue();
      renderActiveDesk();
    } else {
      dialContactId(b.dataset.pickContact);
    }
  });

  $('btn-pull-next').addEventListener('click', () => pullNext(false));
  $('btn-pull-dial').addEventListener('click', () => pullNext(true));
  $('btn-seed-demo').addEventListener('click', async () => {
    const listId = store.data?.lists?.[0]?.id;
    if (!listId) return toast('Crea primero una base de leads en la pestaña Base de Leads.', true);
    try {
      const r = await api('/lists/' + encodeURIComponent(listId) + '/sync-kuota', { method: 'POST', body: { source: 'KUOTA_KYC_PENDING', strategy: 'UPSERT_PHONE' } });
      await refreshBootstrap();
      toast('KYC sincronizado: ' + r.rows_inserted + ' nuevos.');
    } catch (err) { toast(err.message, true); }
  });

  // Softphone + Ribbon + WebRTC
  $('sp-manual-phone').addEventListener('input', (e) => updateDialLinks(e.target.value));
  $('wa-message').addEventListener('input', () => {
    updateDialLinks($('sp-manual-phone').value);
    updateCxLetterLimit('wa-message', 'wa-msg-limit', 500);
  });
  $('disp-notes')?.addEventListener('input', () => updateCxLetterLimit('disp-notes', 'disp-notes-limit', 320));
  updateCxLetterLimit('wa-message', 'wa-msg-limit', 500);
  updateCxLetterLimit('disp-notes', 'disp-notes-limit', 320);
  $('btn-toggle-qr').addEventListener('click', () => {
    const ph = $('sp-manual-phone').value.trim();
    if (!ph) return toast('Ingresa un número.', true);
    updateDialLinks(ph);
    $('qr-panel').classList.toggle('hidden');
  });

  $('btn-webrtc-connect').addEventListener('click', async () => {
    const ok = await webrtc.connect(() => api('/agents/' + encodeURIComponent(store.activeAgentId) + '/webrtc-credentials'), { silent: false });
    if (ok) toast('Audio WebRTC conectado.');
  });
  $('btn-webrtc-accept').addEventListener('click', () => webrtc.acceptIncoming());
  $('btn-webrtc-reject').addEventListener('click', () => webrtc.hangup());
  $('btn-webrtc-test-local').addEventListener('click', () => runQuickWebRtcTest('*43', 'Eco local Asterisk (*43)'));
  $('btn-webrtc-test-zadarma').addEventListener('click', () => runQuickWebRtcTest('4444', 'Zadarma 4444'));

  $('btn-sp-dial').addEventListener('click', async () => {
    const ph = $('sp-manual-phone').value.trim();
    if (!ph) return toast('Ingresa un número.', true);
    const useWebRtc = webrtc.registered;
    try {
      const res = await api('/calls/dial', {
        method: 'POST',
        body: {
          contact_id: store.activeContact && (store.activeContact.phone_e164 === ph || store.activeContact.alt_phone_e164 === ph) ? store.activeContact.id : null,
          to_number: ph, campaign_id: $('desk-campaign').value || null, agent_id: store.activeAgentId,
          media_mode: useWebRtc ? 'BROWSER_WEBRTC' : 'SERVER_GATEWAY', bypass_calling_hours: true
        }
      });
      store.activeCall = res.call;
      if (res.contact) store.activeContact = res.contact;
      if (res.script) store.activeScript = res.script;
      playTone(440, 480, 220);
      renderActiveDesk();
      await connectAudioForDialResult(res, ph);
      if (res.blocked) toast(res.reason, true);
    } catch (err) { toast(err.message, true); }
  });

  $('sp-keypad').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-dtmf]');
    if (!b) return;
    const d = b.dataset.dtmf;
    if (DTMF[d]) playTone(DTMF[d][0], DTMF[d][1], 90);
    if (webrtc.call?.state === 'CONNECTED') webrtc.sendDtmf(d);
    if (store.activeCall && ['IN_PROGRESS','ANSWERED'].includes(store.activeCall.status)) {
      api('/calls/' + encodeURIComponent(store.activeCall.id) + '/action', { method: 'POST', body: { action: 'DTMF', digit: d } }).catch(() => {});
    } else {
      $('sp-manual-phone').value += d;
      updateDialLinks($('sp-manual-phone').value);
    }
  });

  const doHold = () => { const h = store.activeCall?.status !== 'ON_HOLD'; webrtc.setHold(h); callAction(h ? 'HOLD' : 'RESUME'); };
  const doMute = () => { store.muted = !store.muted; webrtc.setMute(store.muted); callAction(store.muted ? 'MUTE' : 'UNMUTE'); };
  const doHangup = () => { playTone(350, 440, 160); stopManualRecording(); webrtc.hangup(); setRecordingUi(false); $('ribbon-amd-btn')?.classList.add('hidden'); callAction('HANGUP'); };
  $('ribbon-amd-btn')?.addEventListener('click', () => { stopManualRecording(); webrtc.hangup(); setRecordingUi(false); $('ribbon-amd-btn').classList.add('hidden'); callAction('AMD_MACHINE'); });
  $('btn-sup-leave')?.addEventListener('click', () => webrtc.leaveSupervisorRoom());

  $('btn-inbound-answer')?.addEventListener('click', async () => {
    const inc = store.pendingInbound;
    if (!inc || !store.activeAgentId) return;
    try {
      const res = await api('/calls/' + encodeURIComponent(inc.id) + '/answer-inbound', {
        method: 'POST',
        body: { agent_id: store.activeAgentId }
      });
      store.activeCall = res.call;
      if (res.contact) store.activeContact = res.contact;
      $('inbound-banner').classList.add('hidden');
      switchTab('desk');
      renderActiveDesk();
      await connectAudioForDialResult(res, inc.from_number);
      toast('Llamada entrante conectada.');
    } catch (err) { toast(err.message, true); }
  });
  $('btn-inbound-reject')?.addEventListener('click', async () => {
    const inc = store.pendingInbound;
    if (!inc) return;
    try {
      await api('/calls/' + encodeURIComponent(inc.id) + '/action', { method: 'POST', body: { action: 'BUSY', agent_id: store.activeAgentId } });
      $('inbound-banner').classList.add('hidden');
      refreshBootstrap(true);
    } catch (err) { toast(err.message, true); }
  });

  $('btn-sp-answer').addEventListener('click', () => { playTone(523, 659, 130); if (webrtc.call?.direction === 'IN') webrtc.acceptIncoming(); callAction('AMD_HUMAN'); });
  $('btn-sp-voicemail').addEventListener('click', () => { stopManualRecording(); webrtc.hangup(); setRecordingUi(false); callAction('AMD_MACHINE'); });
  $('btn-sp-hold').addEventListener('click', doHold);
  $('btn-sp-mute').addEventListener('click', doMute);
  $('btn-sp-rec').addEventListener('click', toggleManualRecording);
  $('btn-sp-hangup').addEventListener('click', doHangup);
  $('ribbon-hold').addEventListener('click', doHold);
  $('ribbon-mute').addEventListener('click', doMute);
  $('ribbon-hangup').addEventListener('click', doHangup);
  $('ribbon-go-desk').addEventListener('click', () => switchTab('desk'));

  // Quick disposition chips + form
  $('quick-disp-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qdisp]');
    if (!b) return;
    $('disp-code').value = b.dataset.qdisp;
    syncKuotaSelect($('disp-code'));
    renderQuickDispChips(store.data?.dispositions || []);
  });
  $('disp-code').addEventListener('change', () => renderQuickDispChips(store.data?.dispositions || []));

  $('disposition-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!store.activeCall) return;
    try {
      store.activeCall = await api('/calls/' + encodeURIComponent(store.activeCall.id) + '/disposition', {
        method: 'POST',
        body: {
          disposition_code: $('disp-code').value,
          notes: $('disp-notes').value,
          callback_at: $('disp-callback').value ? new Date($('disp-callback').value).toISOString() : null,
          add_to_dnc: $('disp-dnc').checked
        }
      });
      $('disp-notes').value = ''; $('disp-callback').value = ''; $('disp-dnc').checked = false;
      updateCxLetterLimit('disp-notes', 'disp-notes-limit', 320);
      flashCxBtnDone($('btn-save-disposition'), '✓ Guardado');
      renderActiveDesk();
      toast('Tipificación guardada.');
      await refreshBootstrap();
    } catch (err) { toast(err.message, true); }
  });

  // Omnicanal WhatsApp / 360pay / QA
  $('btn-send-wa').addEventListener('click', async () => {
    if (!store.activeCall) return;
    const msg = $('wa-message').value.trim();
    if (!msg) return toast('Escribe un mensaje.', true);
    try {
      const r = await api('/calls/' + encodeURIComponent(store.activeCall.id) + '/whatsapp', { method: 'POST', body: { message: msg } });
      flashCxBtnDone($('btn-send-wa'), '✓ Enviado');
      toast('WhatsApp listo (' + (r.provider || 'OK') + ')');
      const waSafe = safeHttpsUrl(r.wa_url);
      if (waSafe) window.open(waSafe, '_blank', 'noopener,noreferrer');
    } catch (err) { toast(err.message, true); }
  });

  $('btn-issue-link').addEventListener('click', async () => {
    if (!store.activeCall) return;
    try {
      const r = await api('/calls/' + encodeURIComponent(store.activeCall.id) + '/payment-link', {
        method: 'POST',
        body: { amount_cents: Math.round((Number($('pay-soles').value) || 0) * 100), concept: $('pay-concept').value, send_whatsapp: $('pay-send-wa').checked }
      });
      const safePayUrl = safeHttpsUrl(r.url);
      const box = $('issued-link-box');
      box.innerHTML = safePayUrl
        ? '<strong>Link listo:</strong> <a href="' + esc(safePayUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(safePayUrl) + '</a>'
        : '<strong>Link generado</strong>';
      box.classList.remove('hidden');
      flashCxBtnDone($('btn-issue-link'), '✓ Link activo');
      toast('Link generado.');
    } catch (err) { toast(err.message, true); }
  });

  $('btn-run-qa').addEventListener('click', async () => {
    if (!store.activeCall) return;
    try {
      const r = await api('/calls/' + encodeURIComponent(store.activeCall.id) + '/transcribe', { method: 'POST', body: {} });
      const i = r.intelligence;
      const objs = (i.detected_objections || []).map((o) => '<span class="obj-pill">' + esc(o) + '</span>').join('');
      const amdBadge = i.amd_evaluation?.result === 'MACHINE'
        ? '<span class="badge b-warn" style="margin-left:6px">Buzón ' + esc(i.amd_evaluation.carrier || 'Perú') + '</span>'
        : '';
      $('desk-qa-box').innerHTML =
        '<div style="margin-bottom:6px"><span class="badge ' + badgeFor(i.sentiment) + '">QA ' + i.qa_score + '/100 · ' + esc(i.sentiment) + '</span>' +
        ' <span class="badge b-gray">' + esc(i.engine || 'IA') + '</span>' + amdBadge + '</div>' +
        '<p style="margin:0 0 6px;font-size:12.5px">' + esc(i.ai_summary) + '</p>' +
        (objs ? '<div style="margin-bottom:6px">' + objs + '</div>' : '') +
        (i.segments || []).map((s) => '<div class="tx-turn ' + esc(s.speaker) + '"><strong>' + (s.speaker === 'AGENT' ? 'Asesor' : 'Cliente') + ':</strong> ' + esc(s.text) + '</div>').join('');
    } catch (err) { toast(err.message, true); }
  });

  // Bases Excel / CSV
  async function dlFile(path, filename) {
    try {
      const blob = await api(path, { raw: true });
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = u; a.download = filename; a.click();
      URL.revokeObjectURL(u);
    } catch (err) { toast(err.message, true); }
  }
  $('btn-dl-tpl-xlsx').addEventListener('click', () => dlFile('/lists/template.xlsx', 'plantilla_clientes_kuota.xlsx'));
  $('btn-dl-tpl-csv').addEventListener('click', () => dlFile('/lists/template.csv', 'plantilla_clientes_kuota.csv'));

  $('create-list-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const created = await api('/lists', { method: 'POST', body: { name: $('lst-name').value, source_type: $('lst-source').value, refresh_strategy: $('lst-strategy').value } });
      $('lst-name').value = '';
      await refreshBootstrap();
      $('imp-list-select').value = created.id;
      toast('Base creada: ' + created.name);
    } catch (err) { toast(err.message, true); }
  });

  $('lists-tbody').addEventListener('click', (e) => {
    const s = e.target.closest('[data-select-list]'); if (s) { $('imp-list-select').value = s.dataset.selectList; loadContacts(); return; }
    const x = e.target.closest('[data-exp-xlsx]'); if (x) { dlFile('/lists/' + encodeURIComponent(x.dataset.expXlsx) + '/export?format=xlsx', 'base_kuota.xlsx'); return; }
    const c = e.target.closest('[data-exp-csv]'); if (c) { dlFile('/lists/' + encodeURIComponent(c.dataset.expCsv) + '/export?format=csv', 'base_kuota.csv'); }
  });

  const dz = $('excel-dropzone'), fi = $('excel-file-input');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('dragover'); if (e.dataTransfer.files?.[0]) handleExcel(e.dataTransfer.files[0]); });
  fi.addEventListener('change', () => { if (fi.files?.[0]) handleExcel(fi.files[0]); });

  const MAP_F = [['full_name','Nombre'],['business_name','Negocio'],['phone_raw','Teléfono *'],['ruc','RUC'],['city','Zona'],['segment','Rubro']];
  function handleExcel(file) {
    const listId = $('imp-list-select').value;
    if (!listId) return toast('Selecciona una base.', true);
    const reader = new FileReader();
    reader.onload = async () => {
      const b64 = String(reader.result || '').split(',')[1] || '';
      store.pendingImportFile = { name: file.name, base64: b64 };
      try {
        const prev = await api('/lists/' + encodeURIComponent(listId) + '/import', { method: 'POST', body: { file_name: file.name, file_base64: b64, preview_only: true } });
        $('excel-file-label').textContent = file.name + ' · ' + prev.total_rows + ' filas';
        $('preview-summary').textContent = prev.total_rows + ' contactos detectados';
        const opts = '<option value="">-- Ignorar --</option>' + prev.headers.map((h) => '<option value="' + esc(h) + '">' + esc(h) + '</option>').join('');
        $('mapping-grid').innerHTML = MAP_F.map(([k, l]) => '<div><label>' + l + '</label><select data-map-key="' + k + '">' + opts + '</select></div>').join('');
        MAP_F.forEach(([k]) => { const el = document.querySelector('select[data-map-key="' + k + '"]'); if (el && prev.column_mapping?.[k]) el.value = prev.column_mapping[k]; });
        syncAllKuotaSelects();
        $('preview-tbody').innerHTML = (prev.sample_rows || []).map((r) =>
          '<tr><td>' + esc(r.full_name) + '</td><td class="mono">' + esc(r.phone_e164 || r.phone_raw) + '</td><td class="mono">' + esc(r.ruc || '—') + '</td>' +
          '<td><span class="badge ' + (r.phone_valid ? 'b-ok' : 'b-bad') + '">' + (r.phone_valid ? 'OK' : 'Error') + '</span></td></tr>'
        ).join('');
        $('excel-preview-panel').classList.remove('hidden');
      } catch (err) { toast(err.message, true); }
    };
    reader.readAsDataURL(file);
  }

  $('btn-commit-import').addEventListener('click', async () => {
    const listId = $('imp-list-select').value;
    if (!listId || !store.pendingImportFile) return;
    const mapping = {};
    document.querySelectorAll('select[data-map-key]').forEach((s) => { if (s.value) mapping[s.dataset.mapKey] = s.value; });
    try {
      const r = await api('/lists/' + encodeURIComponent(listId) + '/import', {
        method: 'POST',
        body: { file_name: store.pendingImportFile.name, file_base64: store.pendingImportFile.base64, strategy: $('imp-strategy').value, column_mapping: mapping }
      });
      $('excel-preview-panel').classList.add('hidden');
      await refreshBootstrap();
      toast('Importados: ' + r.rows_inserted + ' nuevos, ' + r.rows_updated + ' actualizados.');
    } catch (err) { toast(err.message, true); }
  });

  $('btn-sync-kuota').addEventListener('click', async () => {
    const listId = $('imp-list-select').value;
    if (!listId) return;
    try {
      const r = await api('/lists/' + encodeURIComponent(listId) + '/sync-kuota', { method: 'POST', body: { source: $('sync-kuota-source').value, strategy: $('imp-strategy').value } });
      await refreshBootstrap();
      toast('Sincronizados: ' + r.rows_inserted + ' nuevos.');
    } catch (err) { toast(err.message, true); }
  });

  $('btn-search-contacts').addEventListener('click', loadContacts);
  $('imp-list-select').addEventListener('change', loadContacts);
  $('contacts-tbody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dial-contact]');
    if (b) dialContactId(b.dataset.dialContact);
  });

  // Campañas, Métricas, Historial, Configuración
  $('create-campaign-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/campaigns', {
        method: 'POST',
        body: {
          name: $('cmp-name').value, use_case: $('cmp-usecase').value, dialing_mode: $('cmp-mode').value,
          list_id: $('cmp-list').value, queue_id: $('cmp-queue').value, script_id: $('cmp-script').value,
          pacing_ratio: Number($('cmp-ratio').value), target_abandon_pct: Number($('cmp-abandon').value),
          amd_enabled: $('cmp-amd').checked, respect_calling_hours: $('cmp-hours').checked, auto_whatsapp_on_no_answer: $('cmp-autowa').checked
        }
      });
      $('cmp-name').value = '';
      await refreshBootstrap();
      toast('Campaña creada.');
    } catch (err) { toast(err.message, true); }
  });

  $('campaigns-tbody').addEventListener('click', async (e) => {
    try {
      const s = e.target.closest('[data-cmp-start]'); if (s) { await api('/campaigns/' + encodeURIComponent(s.dataset.cmpStart) + '/start', { method: 'POST', body: { bypass_calling_hours: true } }); refreshBootstrap(); return; }
      const p = e.target.closest('[data-cmp-pause]'); if (p) { await api('/campaigns/' + encodeURIComponent(p.dataset.cmpPause) + '/pause', { method: 'POST' }); refreshBootstrap(); return; }
      const t = e.target.closest('[data-cmp-tick]'); if (t) { const r = await api('/campaigns/' + encodeURIComponent(t.dataset.cmpTick) + '/tick', { method: 'POST', body: { bypass_calling_hours: true } }); refreshBootstrap(); toast('Ciclo ejecutado: ' + r.launched + ' llamada(s).'); }
    } catch (err) { toast(err.message, true); }
  });

  $('wb-routing-tbody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-route-dial]');
    if (b) dialContactId(b.dataset.routeDial, b.dataset.routeAgent);
  });

  $('wb-active-tbody').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sup]');
    if (!b) return;
    try {
      const sup = await api('/calls/' + encodeURIComponent(b.dataset.call) + '/supervise', {
        method: 'POST',
        body: { supervisor_agent_id: store.activeAgentId, mode: b.dataset.sup }
      });
      if (sup.webrtc_token && sup.livekit_url) {
        const ok = await webrtc.joinSupervisorRoom({ url: sup.livekit_url, token: sup.webrtc_token, mode: sup.mode, callId: b.dataset.call });
        if (ok) toast('Supervisión en vivo conectada (' + sup.mode + ')');
      } else {
        await api('/calls/' + b.dataset.call + '/action', { method: 'POST', body: { action: b.dataset.sup } });
        toast('Supervisión: ' + b.dataset.sup);
      }
    } catch (err) { toast(err.message, true); }
  });

  $('btn-reload-cdr').addEventListener('click', loadCdr);
  $('btn-export-cdr-csv').addEventListener('click', exportFilteredCdrCsv);
  let cdrSearchTimer = null;
  $('cdr-filter-q').addEventListener('input', () => { clearTimeout(cdrSearchTimer); cdrSearchTimer = setTimeout(loadCdr, 220); });
  ['cdr-filter-status', 'cdr-filter-agent', 'cdr-filter-media', 'cdr-filter-days'].forEach((id) => {
    $(id)?.addEventListener('change', loadCdr);
  });
  let lastCdrAudioUrl = null;
  $('btn-close-cdr-detail').addEventListener('click', () => {
    if (lastCdrAudioUrl) { URL.revokeObjectURL(lastCdrAudioUrl); lastCdrAudioUrl = null; }
    $('cdr-detail-card').classList.add('hidden');
  });
  $('cdr-tbody').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-view-cdr]');
    if (!b) return;
    try {
      const d = await api('/calls/' + encodeURIComponent(b.dataset.viewCdr));
      const c = d.call, segs = JSON.parse(c.transcript_segments_json || '[]');
      $('cdr-detail-title').textContent = (c.to_number || '') + ' · ' + c.id;
      let recHtml = '';
      if (lastCdrAudioUrl) { URL.revokeObjectURL(lastCdrAudioUrl); lastCdrAudioUrl = null; }
      if (c.recording_url && c.recording_url.endsWith('/recording')) {
        try {
          const blob = await api('/calls/' + encodeURIComponent(c.id) + '/recording', { raw: true });
          const objUrl = URL.createObjectURL(blob);
          lastCdrAudioUrl = objUrl;
          recHtml = '<div style="margin-bottom:12px"><div class="between"><span class="ficha-k">Grabación de llamada</span><a href="' + objUrl + '" download="llamada_' + esc(c.id) + '.webm" class="btn btn-ghost btn-sm">Descargar audio</a></div><audio class="rec-player" controls src="' + objUrl + '"></audio></div>';
        } catch {}
      }
      const objs = (() => { try { return JSON.parse(c.ai_objections_json || '[]'); } catch { return []; } })();
      const objHtml = objs.length ? '<div style="margin-bottom:8px">' + objs.map((o) => '<span class="obj-pill">' + esc(o) + '</span>').join('') + '</div>' : '';
      const amdHtml = c.amd_reason ? '<div style="margin-bottom:8px"><span class="badge b-warn">AMD: ' + esc(c.amd_reason) + '</span></div>' : '';
      $('cdr-detail-body').innerHTML =
        recHtml +
        amdHtml +
        (c.ai_summary ? '<div class="script-greeting">' + esc(c.ai_summary) + '</div>' : '') +
        objHtml +
        (c.ai_next_action ? '<div class="muted" style="margin-bottom:10px;font-size:12.5px"><strong>Siguiente paso IA:</strong> ' + esc(c.ai_next_action) + '</div>' : '') +
        '<div class="grid-2"><div><h4 style="margin:0 0 8px">Transcripción</h4>' +
        (segs.length ? segs.map((s) => '<div class="tx-turn ' + esc(s.speaker) + '"><strong>' + (s.speaker === 'AGENT' ? 'Asesor' : 'Cliente') + ':</strong> ' + esc(s.text) + '</div>').join('') : '<span class="muted">Sin transcripción.</span>') +
        '</div><div><h4 style="margin:0 0 8px">Eventos</h4>' +
        (d.events || []).map((ev) => '<div style="padding:5px 0;border-bottom:1px solid var(--line);font-size:12px"><strong>' + esc(ev.event_type) + '</strong> · <span class="muted">' + esc(ev.actor) + '</span></div>').join('') +
        '</div></div>';
      $('cdr-detail-card').classList.remove('hidden');
    } catch (err) { toast(err.message, true); }
  });

  $('dnc-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/dnc', { method: 'POST', body: { phone: $('dnc-phone').value, reason: $('dnc-reason').value } });
      $('dnc-phone').value = ''; $('dnc-reason').value = '';
      refreshBootstrap(); toast('Número agregado a Lista Negra.');
    } catch (err) { toast(err.message, true); }
  });
  $('dnc-tbody').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del-dnc]');
    if (!b) return;
    try {
      await api('/dnc/' + encodeURIComponent(b.dataset.delDnc), { method: 'DELETE' });
      refreshBootstrap();
    } catch (err) { toast(err.message, true); }
  });
  $('agent-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/agents', { method: 'POST', body: { display_name: $('new-agt-name').value, agent_code: $('new-agt-code').value, sip_extension: $('new-agt-ext').value, role: $('new-agt-role').value } });
      $('new-agt-name').value = ''; $('new-agt-code').value = ''; $('new-agt-ext').value = '';
      refreshBootstrap(); toast('Asesor agregado.');
    } catch (err) { toast(err.message, true); }
  });
  $('script-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/scripts', { method: 'POST', body: { name: $('new-scr-name').value, category: $('new-scr-cat').value, greeting: $('new-scr-greeting').value, body_markdown: $('new-scr-body').value, whatsapp_template: $('new-scr-wa').value } });
      $('new-scr-name').value = ''; $('new-scr-greeting').value = ''; $('new-scr-body').value = ''; $('new-scr-wa').value = '';
      refreshBootstrap(); toast('Guion guardado.');
    } catch (err) { toast(err.message, true); }
  });

  $('team-tbody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cfg-agent]');
    if (!b) return;
    const ag = (store.data?.wallboard?.agents || []).find((x) => x.id === b.dataset.cfgAgent);
    if (!ag) return;
    $('pin-mode').value = 'configure';
    $('pin-agent-id').value = ag.id;
    $('pin-modal-title').textContent = 'Acceso y PIN · ' + ag.display_name;
    $('pin-label').textContent = 'Nuevo PIN (4 a 6 dígitos, vacío para mantener)';
    $('pin-input').value = '';
    $('pin-role').value = ag.role || 'AGENT';
    syncKuotaSelect($('pin-role'));
    $('pin-can-export').checked = Boolean(ag.can_export || ag.role !== 'AGENT');
    $('pin-supervisor-fields').classList.remove('hidden');
    $('btn-clear-pin').classList.toggle('hidden', !ag.has_pin);
    $('pin-modal').classList.remove('hidden');
  });
  $('btn-close-pin').addEventListener('click', () => $('pin-modal').classList.add('hidden'));
  $('btn-clear-pin').addEventListener('click', async () => {
    const id = $('pin-agent-id').value;
    if (!id) return;
    try {
      await api('/agents/' + encodeURIComponent(id) + '/access', { method: 'PATCH', body: { clear_pin: true } });
      $('pin-modal').classList.add('hidden');
      await refreshBootstrap();
      toast('PIN removido.');
    } catch (err) { toast(err.message, true); }
  });
  $('pin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('pin-agent-id').value;
    const mode = $('pin-mode').value;
    const pin = $('pin-input').value.trim();
    try {
      if (mode === 'verify') {
        const res = await api('/auth/agent-login', { method: 'POST', body: { agent_id: id, pin } });
        store.verifiedAgentId = res.agent.id;
        store.activeAgentId = res.agent.id;
        store.agentSessionToken = res.session_token || '';
        localStorage.setItem('kuota_cx_agent', store.activeAgentId);
        $('pin-modal').classList.add('hidden');
        renderSelectors();
        applyRolePermissions();
        toast('Sesión activa: ' + res.agent.display_name);
      } else {
        const body = { role: $('pin-role').value, can_export: $('pin-can-export').checked };
        if (pin) body.pin = pin;
        await api('/agents/' + encodeURIComponent(id) + '/access', { method: 'PATCH', body });
        $('pin-modal').classList.add('hidden');
        await refreshBootstrap();
        toast('Permisos y PIN actualizados.');
      }
    } catch (err) { toast(err.message, true); }
  });

  window.addEventListener('pagehide', () => webrtc.emergencyFlushRecording());

  // Modal conexión
  $('btn-open-settings').addEventListener('click', () => {
    $('cfg-api-base').value = store.apiBase;
    $('cfg-api-token').value = store.token;
    $('settings-modal').classList.remove('hidden');
  });
  $('btn-close-settings').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
  $('btn-reset-settings').addEventListener('click', () => {
    localStorage.removeItem('kuota_cx_api_base'); localStorage.removeItem('kuota_cx_token');
    store.apiBase = ''; store.token = window.__KUOTA_CX_DEV_TOKEN__ || '';
    $('settings-modal').classList.add('hidden');
    refreshBootstrap();
  });
  $('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const rawBase = $('cfg-api-base').value.trim().replace(/\/+$/, '');
    if (rawBase && !/^https:\/\//i.test(rawBase) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(rawBase)) {
      return toast('La URL del backend debe usar HTTPS (o localhost en desarrollo).', true);
    }
    store.apiBase = rawBase;
    store.token = $('cfg-api-token').value.trim();
    localStorage.setItem('kuota_cx_api_base', store.apiBase);
    localStorage.setItem('kuota_cx_token', store.token);
    $('settings-modal').classList.add('hidden');
    refreshBootstrap();
  });

  // Atajos de teclado (Ctrl+K, Esc, Alt+N, Alt+H, Alt+W, Alt+F)
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCmdPalette(); return; }
    if (e.key === 'Escape') { closeCmdPalette(); closeAllKuotaSelects(null); $('settings-modal').classList.add('hidden'); $('pin-modal').classList.add('hidden'); return; }
    if (!e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'n') { e.preventDefault(); pullNext(false); }
    else if (k === 'f') { e.preventDefault(); applyFocusMode(!document.body.classList.contains('cx-focus-mode')); }
    else if (k === 'h' && !$('btn-sp-hangup').disabled) { e.preventDefault(); doHangup(); }
    else if (k === 'w' && !$('btn-send-wa').disabled) { e.preventDefault(); $('btn-send-wa').click(); }
  });

  syncAllKuotaSelects();

  // Arranque inicial: Bootstrap + SSE + Auto-conexión WebRTC (LiveKit Cloud o Asterisk local)
  refreshBootstrap().then(() => {
    connectSse();
    const lkReady = Boolean(store.data?.stack?.webrtc_softphone?.livekit_sip_ready);
    if (store.activeAgentId && (lkReady || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      webrtc.connect(() => api('/agents/' + encodeURIComponent(store.activeAgentId) + '/webrtc-credentials'), { silent: true });
    }
  });
  setInterval(() => {
    if (!document.hidden && !store.sseConnected) refreshBootstrap(true);
  }, 20000);
})();
