// Webchat updown <-> Opa! Suite. Node >= 20.
// Fala com o Opa pelo mesmo protocolo do webchat oficial (socket.io, namespace /webchat):
// o servidor mantém uma conexão por conversa; o navegador só conhece o token da conversa.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const webpush = require('web-push');

const cfg = {
  port: Number(process.env.PORT) || 3000,
  opaUrl: process.env.OPA_URL || 'https://opasuite.updown.com.br',
  // Token público do canal de webchat (o mesmo do script opa.init do site).
  opaChannel: process.env.OPA_CHANNEL || '6abd624bfe49f085ce460eb5',
  dataFile: process.env.DATA_FILE || path.join(__dirname, 'data', 'sessions.json'),
  // Contato exigido pelo protocolo Web Push (VAPID): URL do site ou mailto:.
  pushSubject: process.env.PUSH_SUBJECT || 'https://converse.updown.com.br',
  socketOptions: {}, // testes injetam opções extras aqui
  pushSend: (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 3600, urgency: 'high' }),
};

const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 16 * 1024;
const MAX_TEXT = 2000;
const MAX_FILE = 16 * 1024 * 1024;

// ---------- armazenamento (arquivo JSON) ----------
// shortcut: um arquivo JSON e um único processo; trocar por banco (Redis/Postgres) se rodar em mais de uma instância.
let sessions = {}; // token -> conversa
function load() {
  try { sessions = JSON.parse(fs.readFileSync(cfg.dataFile, 'utf8')); } catch { sessions = {}; }
}
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(cfg.dataFile), { recursive: true });
    const tmp = cfg.dataFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(sessions));
    fs.renameSync(tmp, cfg.dataFile);
  }, 200);
}

function addMessage(s, from, text, extra = {}) {
  const m = { seq: s.messages.length + 1, from, text, at: new Date().toISOString(), ...extra };
  s.messages.push(m);
  s.updatedAt = m.at;
  save();
  return m;
}

// ---------- notificações Web Push (chegam com a aba fechada / celular bloqueado) ----------
// Chaves VAPID geradas na primeira execução e guardadas ao lado do arquivo de dados.
let vapidKeys;
function vapid() {
  if (vapidKeys) return vapidKeys;
  const f = path.join(path.dirname(cfg.dataFile), 'vapid.json');
  try { vapidKeys = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {
    vapidKeys = webpush.generateVAPIDKeys();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(vapidKeys), { mode: 0o600 });
  }
  webpush.setVapidDetails(cfg.pushSubject, vapidKeys.publicKey, vapidKeys.privateKey);
  return vapidKeys;
}
// Só serviços de push dos navegadores: o servidor faz POST no endpoint, então não aceitamos URL qualquer.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
function validSub(sub) {
  try {
    const u = new URL(sub.endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string'
      && sub.endpoint.length < 1024 && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 100;
  } catch { return false; }
}
function pushTo(s, title, body) {
  if (!s.push?.length) return;
  vapid();
  const payload = JSON.stringify({ title, body: body.slice(0, 140) });
  for (const sub of s.push) {
    Promise.resolve().then(() => cfg.pushSend(sub, payload)).catch((e) => {
      if (e.statusCode === 404 || e.statusCode === 410) { s.push = s.push.filter((x) => x !== sub); save(); } // inscrição expirou
      else console.error('[push] falha:', e.statusCode || e.message);
    });
  }
}

// ---------- Opa (socket.io do webchat) ----------
const live = new Map(); // token -> socket

const fileUrl = (o) => `${cfg.opaUrl}/atendente/services/download/file/${encodeURIComponent(o._id)}?signature=${encodeURIComponent(o.signature)}`;

// Converte uma mensagem do Opa (formato do webchat oficial) para o formato do nosso chat.
function fromOpa(raw) {
  const out = { text: typeof raw.mensagem === 'string' ? raw.mensagem : '' };
  if (raw.tipo === 'menuInterativo') {
    const m = raw.menusInterativos ?? raw.mensagem;
    if (m && typeof m === 'object') {
      out.text = typeof m.titulo === 'string' ? m.titulo : '';
      out.options = (Array.isArray(m.opcoes) ? m.opcoes : []).map((o) => ({ id: String(o.id), text: String(o.texto ?? o.id) }));
    }
  }
  if (raw.tipo === 'localizacao' && raw.mensagem && typeof raw.mensagem === 'object') {
    const { latitude, longitude, fullAddress } = raw.mensagem;
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      out.text = '';
      out.location = { latitude, longitude, address: typeof fullAddress === 'string' ? fullAddress : '' };
    }
  }
  const o = raw.objeto;
  if (o?._id && o.signature) {
    out.attachment = { url: fileUrl(o), name: o.nome || 'arquivo', mime: o.tipo || '', size: o.size || 0 };
    if (!out.text && o.descricao) out.text = o.descricao;
    if (out.text.trim() === o.nome) out.text = ''; // o Opa repete o nome do arquivo como texto; o WhatsApp não mostra
  }
  if (raw.id_mensagem_citada) out.quotedOpaId = String(raw.id_mensagem_citada);
  return out;
}

// Mesma mensagem pode chegar ao vivo e de novo na lista "em andamento": deduplica pelo id e pelo conteúdo+data.
const keysOf = (raw) => [raw._id && 'id:' + raw._id, raw.data && 'c:' + raw.data + '|' + JSON.stringify(raw.mensagem ?? '') + '|' + (raw.objeto?._id || '')].filter(Boolean);

function quoteOf(s, opaId) {
  const q = opaId && s.messages.find((m) => m.opaId === opaId);
  return q ? { opaId, name: q.from === 'client' ? 'Você' : q.name || 'updown internet', text: (q.text || (q.attachment ? '📎 ' + q.attachment.name : q.location ? '📍 Localização' : '')).slice(0, 140) } : undefined;
}

function onOpaMessage(s, raw) {
  if (!raw) return;
  const keys = keysOf(raw);
  if (keys.some((k) => s.seen.includes(k))) return;
  s.seen.push(...keys);
  const m = fromOpa(raw);
  console.log('[opa] msg', s.id, raw._id || '-', raw.tipo || '-', raw.id_user ? 'cliente' : 'atendente', m.attachment ? 'anexo' : '');
  if (raw.id_user) {
    // Eco do que o cliente enviou: só usamos para guardar o id do Opa (respostas citando) e o link do anexo.
    const mine = [...s.messages].reverse().find((x) => x.from === 'client' && !x.opaId &&
      (m.attachment ? x.attachment && x.attachment.name === m.attachment.name : x.sentText === raw.mensagem || x.text === raw.mensagem));
    if (mine) { mine.opaId = raw._id ? String(raw._id) : undefined; if (m.attachment) mine.attachment = m.attachment; save(); }
    return;
  }
  if (!m.text && !m.options?.length && !m.attachment && !m.location) return;
  const msg = addMessage(s, 'agent', m.text, {
    ...(raw._id && { opaId: String(raw._id) }),
    ...(m.options?.length && { options: m.options }),
    ...(m.attachment && { attachment: m.attachment }),
    ...(m.location && { location: m.location }),
    ...(quoteOf(s, m.quotedOpaId) && { quote: quoteOf(s, m.quotedOpaId) }),
    ...(raw.id_atend?.nome && { name: raw.id_atend.nome }),
  });
  pushTo(s, msg.name || 'updown internet', msg.text?.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()
    || (msg.attachment ? '📎 ' + msg.attachment.name : msg.location ? '📍 Localização' : msg.options ? 'Escolha uma opção' : 'Nova mensagem'));
}

function closeConversation(token, s) {
  if (s.status !== 'open') return;
  s.status = 'closed';
  addMessage(s, 'system', 'Atendimento encerrado pela equipe updown.');
  pushTo(s, 'updown internet', 'Atendimento encerrado.');
  live.get(token)?.close();
  live.delete(token);
}

function connectOpa(token, s) {
  s.seen ||= [];
  const query = { opa_tipo: 'page', opa_token: s.opaChannel || cfg.opaChannel };
  if (s.opaSession) query.opa_session = s.opaSession;
  // forceNew: uma conexão (e uma sessão do Opa) por conversa, nunca compartilhada
  const sock = io(`${cfg.opaUrl}/webchat`, { query, forceNew: true, transports: ['websocket', 'polling'], ...cfg.socketOptions });
  live.set(token, sock);

  // O Opa devolve a sessão (64 hex) que identifica esta conversa nas reconexões.
  sock.on('opa_session', (v) => { s.opaSession = query.opa_session = v; save(); });
  sock.on('opa_channel', (v) => { s.opaChannel = query.opa_token = v; save(); });
  sock.on('Message', (_a, _b, raw) => onOpaMessage(s, raw));
  sock.on('customer-service-status', (st) => {
    const status = st?.status;
    if (status === 'in-chat') {
      s.inChat = true;
      // recupera respostas enviadas enquanto estávamos desconectados
      sock.emit('webchat:get-customer-service-messages-in-progress', (list) => {
        if (Array.isArray(list)) list.forEach((raw) => onOpaMessage(s, raw));
      });
    }
    // "finished" chega ao vivo; após reconexão, um atendimento já encerrado volta como can-open/can-continue.
    if (status === 'finished' || (s.inChat && (status === 'can-open' || status === 'can-continue'))) {
      closeConversation(token, s);
    }
  });
  sock.on('error', (e) => console.warn('[opa] erro na conversa', s.id, e?.message || e));
  sock.on('connect_error', (e) => console.warn('[opa] falha de conexão', s.id, e.message));
  return sock;
}

const emitToOpa = (sock, payload) => sock.emit('mensagem', '', '', payload);

// Abre o atendimento como o webchat oficial: um único /start com o nome (aqui já com o telefone).
function openConversation(token, s, nomeUsuario) {
  return new Promise((resolve, reject) => {
    const sock = connectOpa(token, s);
    let settled = false;
    const fail = (msg) => {
      if (settled) return;
      settled = true; clearTimeout(timer); sock.close(); live.delete(token); reject(new Error(msg));
    };
    const timer = setTimeout(() => fail('Opa não respondeu em 15 s'), 15000);
    sock.on('error', (e) => { if (e?.message === 'ANONYMOUS_LOGIN_NOT_ALLOWED') fail('login anônimo desativado no canal'); });
    sock.once('customer-service-status', (st) => {
      if (st?.status === 'channel-inactive') return fail('canal de webchat inativo no Opa');
      if (st?.login?.allowed === false) return fail('o canal exige login');
      if (settled) return;
      settled = true; clearTimeout(timer);
      emitToOpa(sock, { tipo: 'texto', conteudo: '/start', dadosLogin: { nomeUsuario } });
      resolve();
    });
  });
}

// Envia um arquivo como o webchat oficial: pede um token pelo socket e faz o upload por HTTP.
function uploadToOpa(sock, { buf, name, mime, voice, quotedOpaId }) {
  return new Promise((resolve, reject) => {
    sock.timeout(10000).emit('webchat:upload:request-token',
      { fileName: name, size: buf.length, mimeType: mime, isVoiceRecording: voice, description: '', quotedMessageId: quotedOpaId },
      async (err, resp) => {
        if (err || !resp?.token) return reject(new Error('Opa não liberou o envio do arquivo'));
        try {
          const form = new FormData();
          form.append('file', new Blob([buf], { type: mime }), name);
          const r = await fetch(`${cfg.opaUrl}/services/webchat/upload`, {
            method: 'POST', headers: { Authorization: `Bearer ${resp.token}` }, body: form, signal: AbortSignal.timeout(60000),
          });
          const data = await r.json().catch(() => ({}));
          data?.success ? resolve() : reject(new Error(`upload recusado (${r.status})`));
        } catch (e) { reject(e); }
      });
  });
}

// ---------- utilidades HTTP ----------
function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Corpo muito grande'), { code: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('JSON inválido'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}

// Limite simples por chave e janela, em memória.
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now); hits.set(key, list);
  return list.length > max;
}
setInterval(() => hits.clear(), 60 * 60 * 1000).unref();

const ip = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

function auth(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return t && Object.hasOwn(sessions, t) ? [t, sessions[t]] : [];
}

const publicView = (s) => ({ id: s.id, nome: s.nome, status: s.status, createdAt: s.createdAt });
const publicMsg = ({ seq, from, text, at, clientId, options, name, opaId, attachment, location, quote }) =>
  ({ seq, from, text, at, clientId, options, name, opaId, attachment, location, quote });

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Arquivo maior que 16 MB'), { code: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res) {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(PUBLIC, url === '/' || url === '/app' ? 'index.html' : url); // /app: link de instalação
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'Não encontrado' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'Não encontrado' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

// ---------- rotas ----------
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // Nova conversa: o /start ao Opa leva nome e telefone.
  if (req.method === 'POST' && p === '/api/sessions') {
    if (limited('s:' + ip(req), 5, 60 * 60 * 1000)) return send(res, 429, { error: 'Muitas conversas iniciadas. Tente mais tarde.' });
    const body = await readJson(req);
    const nome = String(body.nome || '').trim().replace(/\s+/g, ' ');
    const telefone = String(body.telefone || '').replace(/\D/g, '');
    if (nome.length < 2 || nome.length > 80) return send(res, 400, { error: 'Informe seu nome.' });
    if (!/^\d{10,11}$/.test(telefone)) return send(res, 400, { error: 'Informe um telefone com DDD.' });

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const s = { id: crypto.randomUUID(), nome, telefone, status: 'open', createdAt: now, updatedAt: now, messages: [], seen: [] };
    const fone = telefone.replace(/^(\d\d)(\d{4,5})(\d{4})$/, '($1) $2-$3');
    addMessage(s, 'system', `Conversa iniciada por ${nome} · ${fone}`);
    try { await openConversation(token, s, `${nome} - ${fone}`); } catch (e) {
      console.error('[opa] falha ao abrir conversa:', e.message);
      return send(res, 502, { error: 'Não foi possível conectar ao atendimento. Tente novamente.' });
    }
    sessions[token] = s;
    save();
    return send(res, 201, { token, session: publicView(s), messages: s.messages.map(publicMsg) });
  }

  if (req.method === 'GET' && p === '/api/push/key') return send(res, 200, { key: vapid().publicKey });
  if (req.method === 'POST' && p === '/api/push') {
    const [, s] = auth(req);
    if (!s) return send(res, 401, { error: 'Conversa não encontrada.' });
    const { subscription: sub } = await readJson(req);
    if (!validSub(sub)) return send(res, 400, { error: 'Inscrição inválida.' });
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    s.push = [clean, ...(s.push || []).filter((x) => x.endpoint !== sub.endpoint)].slice(0, 3);
    save();
    return send(res, 201, { ok: true });
  }

  if (p === '/api/messages') {
    const [token, s] = auth(req);
    if (!s) return send(res, 401, { error: 'Conversa não encontrada.' });

    if (req.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      return send(res, 200, { session: publicView(s), messages: s.messages.slice(after).map(publicMsg) });
    }
    if (req.method === 'POST') {
      if (s.status !== 'open') return send(res, 409, { error: 'Este atendimento foi encerrado.' });
      if (limited('m:' + s.id, 30, 60 * 1000)) return send(res, 429, { error: 'Calma! Muitas mensagens em pouco tempo.' });
      const body = await readJson(req);
      const sock = live.get(token);
      if (!sock?.connected) return send(res, 503, { error: 'Reconectando ao atendimento. Tente novamente.' });
      const clientId = String(body.clientId || '').slice(0, 64);
      const quote = quoteOf(s, String(body.quoted || ''));
      const quotedMessageId = quote?.opaId;

      if (body.location) {
        const latitude = Number(body.location.latitude), longitude = Number(body.location.longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return send(res, 400, { error: 'Localização inválida.' });
        emitToOpa(sock, { tipo: 'localizacao', conteudo: { latitude, longitude, fullAddress: '' }, quotedMessageId });
        const m = addMessage(s, 'client', '', { clientId, location: { latitude, longitude, address: '' }, ...(quote && { quote }) });
        return send(res, 201, { message: publicMsg(m) });
      }

      const text = String(body.text || '').trim();
      if (!text || text.length > MAX_TEXT) return send(res, 400, { error: 'Mensagem vazia ou muito longa.' });
      // Opção de menu: o Opa espera o id da opção; o cliente vê o texto dela.
      const label = String(body.label || '').trim().slice(0, 200);
      emitToOpa(sock, { tipo: 'texto', conteudo: text, quotedMessageId });
      const m = addMessage(s, 'client', label || text, { clientId, sentText: text, ...(quote && { quote }) });
      return send(res, 201, { message: publicMsg(m) });
    }
  }

  // Arquivo ou áudio gravado: corpo bruto, nome e tipo nos parâmetros/cabeçalho.
  if (req.method === 'POST' && p === '/api/upload') {
    const [token, s] = auth(req);
    if (!s) return send(res, 401, { error: 'Conversa não encontrada.' });
    if (s.status !== 'open') return send(res, 409, { error: 'Este atendimento foi encerrado.' });
    if (limited('u:' + s.id, 10, 60 * 1000)) return send(res, 429, { error: 'Muitos arquivos em pouco tempo.' });
    const buf = await readRaw(req, MAX_FILE);
    if (!buf.length) return send(res, 400, { error: 'Arquivo vazio.' });
    const name = (url.searchParams.get('name') || 'arquivo').replace(/[\\/\r\n"]/g, '_').slice(0, 120);
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].slice(0, 100);
    const voice = url.searchParams.get('voice') === '1';
    const quote = quoteOf(s, url.searchParams.get('quoted') || '');
    const sock = live.get(token);
    if (!sock?.connected) return send(res, 503, { error: 'Reconectando ao atendimento. Tente novamente.' });
    try { await uploadToOpa(sock, { buf, name, mime, voice, quotedOpaId: quote?.opaId }); } catch (e) {
      console.error('[opa] falha no upload:', e.message);
      return send(res, 502, { error: 'Não foi possível enviar o arquivo.' });
    }
    const m = addMessage(s, 'client', '', {
      clientId: String(url.searchParams.get('clientId') || '').slice(0, 64),
      attachment: { name, mime, size: buf.length, voice }, ...(quote && { quote }),
    });
    return send(res, 201, { message: publicMsg(m) });
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  send(res, 405, { error: 'Método não permitido' });
}

function createServer() {
  return http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (!e.code) console.error(e);
      if (!res.headersSent) send(res, e.code || 500, { error: e.code ? e.message : 'Erro interno' });
    });
  });
}

// Reabre a conexão com o Opa das conversas que estavam em andamento.
function resumeOpen() {
  for (const [token, s] of Object.entries(sessions)) if (s.status === 'open') connectOpa(token, s);
}

if (require.main === module) {
  load();
  resumeOpen();
  const host = process.env.HOST || undefined; // em produção HOST=127.0.0.1: só o proxy acessa (o X-Forwarded-For vem dele)
  createServer().listen(cfg.port, host, () => console.log(`Webchat updown em http://${host || 'localhost'}:${cfg.port} → Opa ${cfg.opaUrl}`));
}

module.exports = { createServer, cfg, load, resumeOpen, fromOpa, _sessions: () => sessions, _live: live };
