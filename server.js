// Webchat updown <-> Opa! Suite. Node >= 20.
// Fala com o Opa pelo mesmo protocolo do webchat oficial (socket.io, namespace /webchat):
// o servidor mantém uma conexão por conversa; o navegador só conhece o token da conversa.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');

const cfg = {
  port: Number(process.env.PORT) || 3000,
  opaUrl: process.env.OPA_URL || 'https://opasuite.updown.com.br',
  // Token público do canal de webchat (o mesmo do script opa.init do site).
  opaChannel: process.env.OPA_CHANNEL || '6abd624bfe49f085ce460eb5',
  dataFile: process.env.DATA_FILE || path.join(__dirname, 'data', 'sessions.json'),
  socketOptions: {}, // testes injetam opções extras aqui
};

const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 16 * 1024;
const MAX_TEXT = 2000;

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

// ---------- Opa (socket.io do webchat) ----------
const live = new Map(); // token -> socket

// Converte uma mensagem do Opa (formato do webchat oficial) em texto + opções de menu.
function fromOpa(raw) {
  if (raw.tipo === 'menuInterativo') {
    const m = raw.menusInterativos ?? raw.mensagem;
    if (m && typeof m === 'object') {
      return {
        text: typeof m.titulo === 'string' ? m.titulo : '',
        options: (Array.isArray(m.opcoes) ? m.opcoes : []).map((o) => ({ id: String(o.id), text: String(o.texto ?? o.id) })),
      };
    }
  }
  if (typeof raw.mensagem === 'string' && raw.mensagem) return { text: raw.mensagem };
  if (raw.tipo === 'localizacao' && raw.mensagem?.fullAddress) return { text: `📍 ${raw.mensagem.fullAddress}` };
  if (raw.objeto) return { text: `📎 ${raw.objeto.descricao || raw.objeto.nome || 'Arquivo'}` };
  return { text: '' };
}

function onOpaMessage(s, raw) {
  if (!raw || raw.id_user) return; // id_user = mensagem do próprio cliente (eco)
  const id = raw._id ? String(raw._id) : '';
  if (id && s.seen.includes(id)) return;
  const { text, options } = fromOpa(raw);
  if (!text && !options?.length) return;
  if (id) s.seen.push(id);
  addMessage(s, 'agent', text, { ...(options?.length && { options }), ...(raw.id_atend?.nome && { name: raw.id_atend.nome }) });
}

function closeConversation(token, s) {
  if (s.status !== 'open') return;
  s.status = 'closed';
  addMessage(s, 'system', 'Atendimento encerrado pela equipe updown.');
  live.get(token)?.close();
  live.delete(token);
}

function connectOpa(token, s) {
  s.seen ||= [];
  const query = { opa_tipo: 'page', opa_token: s.opaChannel || cfg.opaChannel };
  if (s.opaSession) query.opa_session = s.opaSession;
  const sock = io(`${cfg.opaUrl}/webchat`, { query, transports: ['websocket', 'polling'], ...cfg.socketOptions });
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

const sendToOpa = (sock, conteudo, dadosLogin) =>
  sock.emit('mensagem', '', '', { tipo: 'texto', conteudo, ...(dadosLogin && { dadosLogin }) });

// Abre o atendimento: espera o status inicial do Opa, envia /start com o nome e a 1ª mensagem com nome e telefone.
function openConversation(token, s) {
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
      sendToOpa(sock, '/start', { nomeUsuario: s.nome });
      sendToOpa(sock, s.messages[0].text);
      resolve();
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
const publicMsg = ({ seq, from, text, at, clientId, options, name }) => ({ seq, from, text, at, clientId, options, name });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res) {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(PUBLIC, url === '/' ? 'index.html' : url);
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

  // Nova conversa: a 1ª mensagem ao Opa leva nome e telefone.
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
    addMessage(s, 'client', `Nome: ${nome}\nTelefone: ${fone}`);
    try { await openConversation(token, s); } catch (e) {
      console.error('[opa] falha ao abrir conversa:', e.message);
      return send(res, 502, { error: 'Não foi possível conectar ao atendimento. Tente novamente.' });
    }
    sessions[token] = s;
    save();
    return send(res, 201, { token, session: publicView(s), messages: s.messages.map(publicMsg) });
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
      const text = String(body.text || '').trim();
      if (!text || text.length > MAX_TEXT) return send(res, 400, { error: 'Mensagem vazia ou muito longa.' });
      // Opção de menu: o Opa espera o id da opção; o cliente vê o texto dela.
      const label = String(body.label || '').trim().slice(0, 200);
      const sock = live.get(token);
      if (!sock?.connected) return send(res, 503, { error: 'Reconectando ao atendimento. Tente novamente.' });
      sendToOpa(sock, text);
      const m = addMessage(s, 'client', label || text, { clientId: String(body.clientId || '').slice(0, 64) });
      return send(res, 201, { message: publicMsg(m) });
    }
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
