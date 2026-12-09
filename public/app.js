(() => {
  const KEY = 'updown_webchat';
  const $ = (id) => document.getElementById(id);
  const chat = $('chat'), startForm = $('start'), composer = $('composer'), closedBar = $('closed');
  const textEl = $('text'), statusEl = $('status'), sendBtn = $('sendBtn');

  let state = JSON.parse(localStorage.getItem(KEY) || 'null'); // { token, lastSeq }
  const shown = new Set(); // seq já desenhados
  let pollTimer, polling = false, lastDay = '', replyTo = null;

  const persist = () => localStorage.setItem(KEY, JSON.stringify(state));
  // crypto.randomUUID só existe em HTTPS; este id serve para casar o balão pendente com a resposta do servidor
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const time = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const scrollDown = () => { chat.scrollTop = chat.scrollHeight; };
  const isOpen = () => !composer.hidden;

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 3500);
  }

  const TICK_SENT = '<svg class="tick" viewBox="0 0 16 11" width="16" height="11"><path fill="currentColor" d="M11.1.6 10.4 0 4.6 7.3 1.6 4.5.9 5.2l3.8 3.6zM15.1.6 14.4 0 8.6 7.3l-.9-.8-.7.7 1.7 1.6z"/></svg>';
  const TICK_WAIT = '<svg class="tick" viewBox="0 0 16 15" width="14" height="13"><path fill="currentColor" d="M8 1a6.5 6.5 0 1 0 0 13A6.5 6.5 0 0 0 8 1zm0 1.3a5.2 5.2 0 1 1 0 10.4A5.2 5.2 0 0 1 8 2.3zM7.4 4v4.2l3.4 2 .6-1-2.8-1.6V4z"/></svg>';
  const REPLY_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z"/></svg>';

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...(state?.token ? { Authorization: `Bearer ${state.token}` } : {}),
        ...opts.headers,
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Falha de conexão.'), { status: res.status });
    return data;
  }

  // ---------- formatação estilo WhatsApp (texto sempre escapado antes) ----------
  const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // O Opa manda texto com HTML simples (<b>, <br>, &nbsp;…): decodifica entidades, escapa tudo e
  // devolve só tags de formatação sem atributos.
  const decoder = document.createElement('textarea');
  function fmt(t) {
    decoder.innerHTML = t; t = decoder.value;
    const wrap = (mark, tag) => (h) => h.replace(new RegExp(`(^|[\\s(])\\${mark}(\\S(?:[^${mark}\\n]*\\S)?)\\${mark}(?=$|[\\s).,!?:;])`, 'g'), `$1<${tag}>$2</${tag}>`);
    let h = esc(t).replace(/```([\s\S]+?)```/g, '<code>$1</code>')
      .replace(/&lt;br\s*\/?&gt;/gi, '\n')
      .replace(/&lt;(\/?)(b|strong|i|em|s|strike|del|u|code)&gt;/gi, '<$1$2>')
      .replace(/&lt;\/?(p|div|span)&gt;/gi, '');
    h = wrap('*', 'b')(wrap('_', 'i')(wrap('~', 's')(h)));
    return h.replace(/\bhttps?:\/\/[^\s<]+[^\s<.,!?;:)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
  }

  const size = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB');
  const ext = (name) => (name.split('.').pop() || '').slice(0, 4).toUpperCase();

  function dayChip(iso) {
    const d = new Date(iso), key = d.toDateString();
    if (key === lastDay) return;
    lastDay = key;
    const y = new Date(); y.setDate(y.getDate() - 1);
    const c = document.createElement('div');
    c.className = 'chip day';
    c.textContent = key === new Date().toDateString() ? 'Hoje' : key === y.toDateString() ? 'Ontem' : d.toLocaleDateString('pt-BR');
    chat.append(c);
  }

  function mediaEl(a, local) {
    const url = local || a.url;
    const box = document.createElement('div');
    if (url && a.mime?.startsWith('image/')) {
      box.className = 'media-img';
      const img = document.createElement('img');
      img.src = url; img.alt = a.name; img.loading = 'lazy';
      img.onload = () => { if (chat.scrollHeight - chat.scrollTop - chat.clientHeight < 400) scrollDown(); };
      if (a.url) { const l = document.createElement('a'); l.href = a.url; l.target = '_blank'; l.rel = 'noopener'; l.append(img); box.append(l); }
      else box.append(img);
    } else if (url && a.mime?.startsWith('video/')) {
      box.className = 'media-img';
      const v = document.createElement('video');
      v.src = url; v.controls = true; v.preload = 'metadata'; v.playsInline = true;
      box.append(v);
    } else if (url && a.mime?.startsWith('audio/')) {
      box.className = 'media-audio';
      const au = document.createElement('audio');
      au.src = url; au.controls = true; au.preload = 'metadata';
      box.append(au);
    } else {
      box.className = 'media-file';
      const link = document.createElement(a.url ? 'a' : 'div');
      if (a.url) { link.href = a.url; link.target = '_blank'; link.rel = 'noopener'; link.download = a.name; }
      link.innerHTML = `<span class="ftype">${esc(ext(a.name) || 'ARQ')}</span><span class="fname"></span><span class="fsize">${a.size ? size(a.size) : ''}</span>`;
      link.querySelector('.fname').textContent = a.voice ? '🎤 Mensagem de voz' : a.name;
      box.append(link);
    }
    return box;
  }

  function quoteEl(q) {
    const d = document.createElement('div');
    d.className = 'quote';
    d.innerHTML = '<b></b><span></span>';
    d.querySelector('b').textContent = q.name;
    d.querySelector('span').textContent = q.text;
    d.onclick = () => {
      const t = chat.querySelector(`[data-opa-id="${CSS.escape(q.opaId)}"]`);
      if (t) { t.scrollIntoView({ behavior: 'smooth', block: 'center' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1200); }
    };
    return d;
  }

  function bubble(m, extraClass = '', local) {
    if (m.at) dayChip(m.at);
    if (m.from === 'system') {
      const c = document.createElement('div');
      c.className = 'chip system';
      c.textContent = m.text;
      chat.append(c);
      return c;
    }
    const el = document.createElement('div');
    el.className = `msg ${m.from === 'client' ? 'out' : 'in'} ${extraClass}`.trim();
    if (m.opaId) el.dataset.opaId = m.opaId;
    if (m.name && m.from !== 'client') {
      const n = document.createElement('div');
      n.className = 'name';
      n.textContent = m.name;
      el.append(n);
    }
    if (m.quote) el.append(quoteEl(m.quote));
    if (m.attachment) { el.classList.add('has-media'); el.append(mediaEl(m.attachment, local)); }
    if (m.location) {
      const { latitude, longitude, address } = m.location;
      const a = document.createElement('a');
      a.className = 'media-loc';
      a.href = `https://www.google.com/maps?q=${latitude},${longitude}`;
      a.target = '_blank'; a.rel = 'noopener';
      a.innerHTML = '<span class="pin">📍</span><span><b>Localização</b><small></small></span>';
      a.querySelector('small').textContent = address || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
      el.append(a);
    }
    const p = document.createElement('p');
    const text = m.attachment && m.text?.trim() === m.attachment.name ? '' : m.text;
    p.innerHTML = text ? fmt(text) : '';
    if (!text) p.className = 'empty';
    const meta = document.createElement('span');
    meta.className = 'meta';
    p.append(meta);
    el.append(p);
    setMeta(el, time(m.at || new Date().toISOString()));
    // Menu do bot: botões como no WhatsApp; o Opa recebe o id da opção.
    if (m.options?.length) {
      const box = document.createElement('div');
      box.className = 'options';
      for (const o of m.options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = o.text;
        b.onclick = () => { if (isOpen()) sendText(o.text, null, o.id); };
        box.append(b);
      }
      el.append(box);
    }
    if (m.opaId && m.from !== 'client') addReply(el, m);
    chat.append(el);
    return el;
  }

  function setMeta(el, label) {
    const meta = el.querySelector(':scope > p > .meta');
    if (!el.classList.contains('out')) { meta.textContent = label; return; }
    const icon = el.classList.contains('pending') ? TICK_WAIT : el.classList.contains('failed') ? '' : TICK_SENT;
    meta.innerHTML = icon;
    meta.prepend(el.classList.contains('failed') ? 'Não enviada · toque para reenviar ' : label);
  }

  // ---------- responder citando (seta no computador, arrastar para a direita no celular) ----------
  function addReply(el, m) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'reply-btn'; b.setAttribute('aria-label', 'Responder');
    b.innerHTML = REPLY_ICON;
    b.onclick = (e) => { e.stopPropagation(); startReply(m); };
    el.append(b);
    let x0 = null, y0 = 0;
    el.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (x0 === null) return;
      const dx = e.touches[0].clientX - x0;
      if (Math.abs(e.touches[0].clientY - y0) > 30) { x0 = null; el.style.transform = ''; return; }
      el.style.transform = `translateX(${Math.max(0, Math.min(dx, 70))}px)`;
    }, { passive: true });
    el.addEventListener('touchend', () => {
      if (x0 !== null && parseFloat(el.style.transform.slice(11)) >= 60) startReply(m);
      x0 = null; el.style.transform = '';
    });
  }
  function startReply(m) {
    if (!isOpen()) return;
    replyTo = m.opaId;
    $('replyName').textContent = m.name || 'updown internet';
    $('replyText').textContent = m.text || (m.attachment ? '📎 ' + m.attachment.name : m.location ? '📍 Localização' : '');
    $('replyBar').hidden = false;
    textEl.focus();
  }
  function endReply() { replyTo = null; $('replyBar').hidden = true; }
  $('replyClose').onclick = endReply;

  // ---------- notificação de mensagem do atendente ----------
  const baseTitle = document.title;
  let unread = 0, audio = null, pushOn = false;
  const canPush = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && window.Notification;
  const swReady = window.isSecureContext && 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready) : null;
  swReady?.catch(() => {});
  // Inscreve este navegador no Web Push da conversa: o aviso chega mesmo com a aba fechada.
  async function subscribePush() {
    if (!canPush || !state?.token || Notification.permission !== 'granted') return;
    try {
      const reg = await swReady;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const { key } = await api('/api/push/key');
        const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
      }
      await api('/api/push', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
      pushOn = true;
    } catch (e) { console.warn('push indisponível:', e.message); }
  }
  // Áudio e permissão de notificação só podem ser liberados num gesto do usuário (clique/toque).
  function unlockAlerts() {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {}
    if (canPush && Notification.permission === 'default') Notification.requestPermission().then(subscribePush).catch(() => {});
  }
  document.addEventListener('click', unlockAlerts);
  function beep() {
    if (!audio || audio.state !== 'running') return;
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
    o.frequency.setValueAtTime(880, t); o.frequency.setValueAtTime(1320, t + 0.12);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.32);
  }
  function notify(m) {
    beep();
    if (!document.hidden && document.hasFocus()) return;
    navigator.vibrate?.([120, 60, 120]);
    document.title = `(${++unread}) Nova mensagem · ${baseTitle}`;
    if (pushOn || !window.Notification || Notification.permission !== 'granted') return; // com push o service worker já avisa
    const body = m.text?.replace(/<[^>]+>/g, '').trim() || (m.attachment ? '📎 ' + m.attachment.name : m.location ? '📍 Localização' : 'Nova mensagem');
    const opts = { body: body.slice(0, 140), icon: '/assets/icon-512.png', badge: '/assets/icon-512.png', tag: 'updown-webchat', renotify: true };
    const title = m.name || 'updown internet';
    (swReady || Promise.reject()).then((r) => r.showNotification(title, opts)).catch(() => { try { new Notification(title, opts); } catch {} });
  }
  const clearUnread = () => { if (!document.hidden) { unread = 0; document.title = baseTitle; } };
  document.addEventListener('visibilitychange', clearUnread);
  window.addEventListener('focus', clearUnread);

  function render(messages, silent) {
    const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
    let incoming = null;
    for (const m of messages) {
      state.lastSeq = Math.max(state.lastSeq || 0, m.seq);
      if (shown.has(m.seq)) continue;
      shown.add(m.seq);
      const pending = m.clientId && chat.querySelector(`[data-client-id="${CSS.escape(m.clientId)}"]`);
      if (pending) { markSent(pending, m); continue; }
      bubble(m, m.from === 'client' ? 'sent' : '');
      if (!silent && m.from === 'agent') incoming = m;
    }
    if (incoming) notify(incoming);
    persist();
    if (nearBottom || messages.some((m) => m.from === 'client')) scrollDown();
  }

  function markSent(el, m) {
    el.classList.remove('pending', 'failed');
    el.classList.add('sent');
    el.removeAttribute('data-client-id');
    el.onclick = null;
    setMeta(el, time(m.at));
  }

  function setStatus(s) {
    const open = s.status === 'open';
    statusEl.textContent = open ? 'online' : 'encerrado';
    statusEl.classList.toggle('off', !open);
    composer.hidden = !open;
    closedBar.hidden = open;
    if (!open) { stopPolling(); endReply(); stopRecording(false); }
  }

  // ---------- polling ----------
  async function poll() {
    if (polling || !state) return;
    polling = true;
    try {
      const data = await api(`/api/messages?after=${state.lastSeq || 0}`);
      render(data.messages);
      setStatus(data.session);
    } catch (e) {
      if (e.status === 401) return reset();
      statusEl.textContent = 'conectando…';
    } finally {
      polling = false;
    }
  }
  function startPolling() {
    stopPolling();
    const tick = () => { poll(); pollTimer = setTimeout(tick, document.hidden ? 5000 : 3000); };
    tick();
  }
  function stopPolling() { clearTimeout(pollTimer); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state?.token && isOpen()) startPolling(); });

  // ---------- início ----------
  const telEl = $('telefone');
  telEl.addEventListener('input', () => {
    const d = telEl.value.replace(/\D/g, '').slice(0, 11);
    telEl.value = d.length > 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
      : d.length > 6 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
      : d.length > 2 ? `(${d.slice(0, 2)}) ${d.slice(2)}`
      : d;
  });

  // Link com os dados do contato (ex.: /app?nome=Maria%20Silva&tel=5511987654321): já preenche o formulário.
  // Fica salvo no aparelho para o app instalado (Android) também abrir preenchido.
  const q = new URLSearchParams(location.search);
  const PREFILL = 'updown_prefill';
  if (q.has('nome') || q.has('tel') || q.has('telefone')) {
    let tel = (q.get('tel') || q.get('telefone') || '').replace(/\D/g, '');
    if (/^55\d{10,11}$/.test(tel)) tel = tel.slice(2); // número do WhatsApp vem com o 55 do Brasil
    localStorage.setItem(PREFILL, JSON.stringify({ nome: (q.get('nome') || '').trim().slice(0, 80), tel }));
    history.replaceState(null, '', location.pathname); // tira nome/telefone da barra de endereço
  }
  try {
    const pre = JSON.parse(localStorage.getItem(PREFILL) || 'null');
    if (pre) {
      if (pre.nome) $('nome').value = pre.nome;
      if (pre.tel) { telEl.value = pre.tel; telEl.dispatchEvent(new Event('input')); }
    }
  } catch {}

  startForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('startError');
    const nome = $('nome').value.trim();
    const telefone = telEl.value.replace(/\D/g, '');
    if (nome.length < 2) { err.textContent = 'Informe seu nome.'; return $('nome').focus(); }
    if (!/^\d{10,11}$/.test(telefone)) { err.textContent = 'Informe um telefone com DDD.'; return telEl.focus(); }
    err.textContent = '';
    const btn = startForm.querySelector('button');
    btn.disabled = true; btn.textContent = 'Conectando…';
    try {
      const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ nome, telefone }) });
      state = { token: data.token, lastSeq: 0 };
      localStorage.removeItem(PREFILL);
      begin(data.messages, data.session);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false; btn.textContent = 'Iniciar conversa';
    }
  });

  function begin(messages, session) {
    startForm.remove();
    render(messages, true);
    setStatus(session);
    if (session.status === 'open') { startPolling(); subscribePush(); textEl.focus({ preventScroll: true }); }
    scrollDown();
  }

  // ---------- envio (texto, opção de menu, localização, arquivo) ----------
  // send(): cria o balão pendente, chama o servidor e marca como enviado ou com falha (toque para reenviar).
  async function send(local, request, el) {
    const clientId = el?.dataset.clientId || uid();
    if (!el) {
      el = bubble({ from: 'client', ...local }, 'pending', local.preview);
      el.dataset.clientId = clientId;
      scrollDown();
    } else {
      el.classList.replace('failed', 'pending');
      setMeta(el, '');
    }
    try {
      const { message } = await request(clientId);
      // se o polling chegou antes, ele já marcou este balão como enviado
      if (!shown.has(message.seq)) { shown.add(message.seq); markSent(el, message); }
    } catch (e) {
      el.classList.replace('pending', 'failed');
      setMeta(el, '');
      el.onclick = () => { el.onclick = null; send(local, request, el); };
      if (e.status === 409) poll(); else toast(e.message);
    }
  }

  function sendText(text, el, value) {
    const quoted = replyTo; const quote = quoted && { name: $('replyName').textContent, text: $('replyText').textContent };
    endReply();
    return send({ text, quote }, (clientId) => api('/api/messages', {
      method: 'POST',
      body: JSON.stringify({ ...(value ? { text: value, label: text } : { text }), clientId, quoted }),
    }), el);
  }

  function sendFile(file, voice = false) {
    if (file.size > 16 * 1024 * 1024) return toast('Arquivo maior que 16 MB.');
    const quoted = replyTo; endReply();
    const attachment = { name: file.name, mime: file.type, size: file.size, voice };
    const preview = /^(image|video|audio)\//.test(file.type) ? URL.createObjectURL(file) : undefined;
    send({ text: '', attachment, preview }, (clientId) => {
      const q = new URLSearchParams({ name: file.name, clientId, ...(voice && { voice: '1' }), ...(quoted && { quoted }) });
      return api(`/api/upload?${q}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
    });
  }

  function sendLocation() {
    if (!navigator.geolocation || !window.isSecureContext) return toast('Localização disponível apenas com HTTPS.');
    toast('Obtendo sua localização…');
    navigator.geolocation.getCurrentPosition((pos) => {
      const location = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
      const quoted = replyTo; endReply();
      send({ text: '', location }, (clientId) => api('/api/messages', { method: 'POST', body: JSON.stringify({ location, clientId, quoted }) }));
    }, (e) => toast(e.code === 1 ? 'Permissão de localização negada.' : 'Não foi possível obter a localização.'), { enableHighAccuracy: true, timeout: 15000 });
  }

  // ---------- anexos ----------
  const menu = $('attachMenu');
  const toggleMenu = (show = menu.hidden) => { menu.hidden = !show; $('attachBtn').setAttribute('aria-expanded', String(show)); };
  $('attachBtn').onclick = () => toggleMenu();
  $('cameraBtn').onclick = () => $('fileCam').click();
  menu.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-pick]')?.dataset.pick;
    if (!pick) return;
    toggleMenu(false);
    if (pick === 'loc') sendLocation();
    else $({ doc: 'fileDoc', media: 'fileMedia', cam: 'fileCam' }[pick]).click();
  });
  document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('#attachMenu, #attachBtn')) toggleMenu(false); });
  for (const id of ['fileDoc', 'fileMedia', 'fileCam']) {
    $(id).addEventListener('change', (e) => { [...e.target.files].forEach((f) => sendFile(f)); e.target.value = ''; });
  }

  // ---------- áudio (microfone quando o campo está vazio, como no WhatsApp) ----------
  const canRecord = !!(window.MediaRecorder && navigator.mediaDevices?.getUserMedia) && window.isSecureContext;
  let rec = null, recChunks = [], recStart = 0, recTimer;
  const syncSendBtn = () => {
    const mic = !textEl.value.trim() && canRecord;
    sendBtn.classList.toggle('mic', mic);
    sendBtn.setAttribute('aria-label', mic ? 'Gravar áudio' : 'Enviar');
  };

  async function startRecording() {
    if (!canRecord) return toast('Gravação de áudio disponível apenas com HTTPS.');
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return toast('Permissão do microfone negada.'); }
    const type = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    recChunks = [];
    rec.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
    rec.start();
    recStart = Date.now();
    $('sendForm').hidden = true; $('recBar').hidden = false;
    const tickRec = () => { const s = Math.floor((Date.now() - recStart) / 1000); $('recTime').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    tickRec(); recTimer = setInterval(tickRec, 500);
  }
  function stopRecording(keep) {
    if (!rec) return;
    const r = rec; rec = null;
    clearInterval(recTimer);
    $('recBar').hidden = true; $('sendForm').hidden = false;
    r.onstop = () => {
      r.stream.getTracks().forEach((t) => t.stop());
      if (!keep || !recChunks.length) return;
      const mime = (r.mimeType || 'audio/webm').split(';')[0];
      const extn = { 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' }[mime] || 'webm';
      sendFile(new File(recChunks, `audio-${Date.now()}.${extn}`, { type: mime }), true);
    };
    r.stop();
  }
  $('recCancel').onclick = () => stopRecording(false);
  $('recSend').onclick = () => stopRecording(true);

  $('sendForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = textEl.value.trim();
    if (!text) return canRecord ? startRecording() : undefined;
    textEl.value = '';
    grow(); syncSendBtn();
    sendText(text);
    textEl.focus();
  });

  // Enter envia no computador; no celular quebra linha (igual ao WhatsApp).
  const touch = matchMedia('(pointer: coarse)').matches;
  textEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !touch) { e.preventDefault(); if (textEl.value.trim()) $('sendForm').requestSubmit(); }
  });
  const grow = () => { textEl.style.height = 'auto'; textEl.style.height = textEl.scrollHeight + 'px'; };
  textEl.addEventListener('input', () => { grow(); syncSendBtn(); });
  syncSendBtn();

  // ---------- nova conversa ----------
  function reset() {
    stopPolling();
    localStorage.removeItem(KEY);
    location.reload();
  }
  $('restart').addEventListener('click', reset);

  // ---------- link /app: instalar como aplicativo ----------
  // O navegador não deixa instalar sem um toque do usuário: mostramos um botão (Android/PC) ou o passo a passo (iPhone).
  let installPrompt = null;
  const installEl = $('install');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function showInstallOptions() {
    $('installBtn').hidden = !installPrompt;
    $('iosSteps').hidden = !ios || !!installPrompt;
    $('otherSteps').hidden = ios || !!installPrompt;
  }
  function closeInstall() { installEl.hidden = true; history.replaceState(null, '', '/'); $('nome')?.focus({ preventScroll: true }); }
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; showInstallOptions(); });
  addEventListener('appinstalled', closeInstall);
  $('installBtn').onclick = async () => {
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    closeInstall();
  };
  $('installSkip').onclick = closeInstall;
  if (location.pathname === '/app') {
    if (standalone) history.replaceState(null, '', '/');
    else { installEl.hidden = false; showInstallOptions(); }
  }

  // Retoma a conversa salva neste aparelho.
  function resume() {
    api('/api/messages?after=0')
      .then((d) => begin(d.messages, d.session))
      .catch((e) => {
        if (e.status === 401) return reset();
        statusEl.textContent = 'conectando…';
        setTimeout(resume, 5000);
      });
  }
  if (state?.token) { state.lastSeq = 0; startForm.hidden = true; resume(); }
})();
