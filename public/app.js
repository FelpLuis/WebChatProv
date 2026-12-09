(() => {
  const KEY = 'updown_webchat';
  const $ = (id) => document.getElementById(id);
  const chat = $('chat'), startForm = $('start'), composer = $('composer'), closedBar = $('closed');
  const textEl = $('text'), statusEl = $('status');

  let state = JSON.parse(localStorage.getItem(KEY) || 'null'); // { token, lastSeq }
  const shown = new Set(); // seq já desenhados
  let pollTimer, polling = false;

  const persist = () => localStorage.setItem(KEY, JSON.stringify(state));
  const time = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const scrollDown = () => { chat.scrollTop = chat.scrollHeight; };

  const TICK_SENT = '<svg class="tick" viewBox="0 0 16 11" width="16" height="11"><path fill="currentColor" d="M11.1.6 10.4 0 4.6 7.3 1.6 4.5.9 5.2l3.8 3.6zM15.1.6 14.4 0 8.6 7.3l-.9-.8-.7.7 1.7 1.6z"/></svg>';
  const TICK_WAIT = '<svg class="tick" viewBox="0 0 16 15" width="14" height="13"><path fill="currentColor" d="M8 1a6.5 6.5 0 1 0 0 13A6.5 6.5 0 0 0 8 1zm0 1.3a5.2 5.2 0 1 1 0 10.4A5.2 5.2 0 0 1 8 2.3zM7.4 4v4.2l3.4 2 .6-1-2.8-1.6V4z"/></svg>';

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...(state?.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Falha de conexão.'), { status: res.status });
    return data;
  }

  function bubble(m, extraClass = '') {
    if (m.from === 'system') {
      const c = document.createElement('div');
      c.className = 'chip system';
      c.textContent = m.text;
      chat.append(c);
      return c;
    }
    const el = document.createElement('div');
    el.className = `msg ${m.from === 'client' ? 'out' : 'in'} ${extraClass}`.trim();
    if (m.name) {
      const n = document.createElement('div');
      n.className = 'name';
      n.textContent = m.name;
      el.append(n);
    }
    const p = document.createElement('p');
    p.textContent = m.text;
    const meta = document.createElement('span');
    meta.className = 'meta';
    p.append(meta);
    el.append(p);
    setMeta(el, m.at ? time(m.at) : time(new Date().toISOString()));
    // Menu do bot: botões como no WhatsApp; o Opa recebe o id da opção.
    if (m.options?.length) {
      const box = document.createElement('div');
      box.className = 'options';
      for (const o of m.options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = o.text;
        b.onclick = () => { if (closedBar.hidden) sendText(o.text, null, o.id); };
        box.append(b);
      }
      el.append(box);
    }
    chat.append(el);
    return el;
  }

  function setMeta(el, label) {
    const meta = el.querySelector('.meta');
    if (!el.classList.contains('out')) { meta.textContent = label; return; }
    const icon = el.classList.contains('pending') ? TICK_WAIT : el.classList.contains('failed') ? '' : TICK_SENT;
    meta.innerHTML = icon;
    meta.prepend(el.classList.contains('failed') ? 'Não enviada · toque para reenviar ' : label);
  }

  function render(messages) {
    const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
    for (const m of messages) {
      state.lastSeq = Math.max(state.lastSeq || 0, m.seq);
      if (shown.has(m.seq)) continue;
      shown.add(m.seq);
      const pending = m.clientId && chat.querySelector(`[data-client-id="${CSS.escape(m.clientId)}"]`);
      if (pending) { markSent(pending, m); continue; }
      bubble(m, m.from === 'client' ? 'sent' : '');
    }
    persist();
    if (nearBottom || messages.some((m) => m.from === 'client')) scrollDown();
  }

  function markSent(el, m) {
    el.classList.remove('pending', 'failed');
    el.classList.add('sent');
    el.removeAttribute('data-client-id');
    setMeta(el, time(m.at));
  }

  function setStatus(s) {
    const open = s.status === 'open';
    statusEl.textContent = open ? 'online' : 'atendimento encerrado';
    composer.hidden = !open;
    closedBar.hidden = open;
    if (!open) stopPolling();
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
    const tick = () => { poll(); pollTimer = setTimeout(tick, document.hidden ? 15000 : 3000); };
    tick();
  }
  function stopPolling() { clearTimeout(pollTimer); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state?.token && closedBar.hidden && !startForm.isConnected) startPolling(); });

  // ---------- início ----------
  const telEl = $('telefone');
  telEl.addEventListener('input', () => {
    const d = telEl.value.replace(/\D/g, '').slice(0, 11);
    telEl.value = d.length > 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
      : d.length > 6 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
      : d.length > 2 ? `(${d.slice(0, 2)}) ${d.slice(2)}`
      : d;
  });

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
      begin(data.messages, data.session);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false; btn.textContent = 'Iniciar conversa';
    }
  });

  function begin(messages, session) {
    startForm.remove();
    render(messages);
    setStatus(session);
    if (session.status === 'open') { startPolling(); textEl.focus({ preventScroll: true }); }
    scrollDown();
  }

  // ---------- envio ----------
  async function sendText(text, el, value) {
    const clientId = el?.dataset.clientId || crypto.randomUUID();
    if (!el) {
      el = bubble({ from: 'client', text }, 'pending');
      el.dataset.clientId = clientId;
      scrollDown();
    } else {
      el.classList.replace('failed', 'pending');
      setMeta(el, '');
    }
    try {
      const { message } = await api('/api/messages', { method: 'POST', body: JSON.stringify(value ? { text: value, label: text, clientId } : { text, clientId }) });
      // se o polling chegou antes, ele já marcou este balão como enviado
      if (!shown.has(message.seq)) { shown.add(message.seq); markSent(el, message); }
    } catch (e) {
      el.classList.replace('pending', 'failed');
      setMeta(el, '');
      el.onclick = () => { el.onclick = null; sendText(text, el, value); };
      if (e.status === 409) poll();
    }
  }

  $('sendForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = textEl.value.trim();
    if (!text) return;
    textEl.value = '';
    grow();
    sendText(text);
    textEl.focus();
  });

  // Enter envia no computador; no celular quebra linha (igual ao WhatsApp).
  const touch = matchMedia('(pointer: coarse)').matches;
  textEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !touch) { e.preventDefault(); $('sendForm').requestSubmit(); }
  });
  const grow = () => { textEl.style.height = 'auto'; textEl.style.height = textEl.scrollHeight + 'px'; };
  textEl.addEventListener('input', grow);

  // ---------- nova conversa ----------
  function reset() {
    stopPolling();
    localStorage.removeItem(KEY);
    location.reload();
  }
  $('restart').addEventListener('click', reset);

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
