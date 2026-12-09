// Webchat updown <-> Opa! Suite. Node >= 22, sem dependências.
// Os tokens do Opa ficam só aqui no servidor; o navegador recebe apenas o token da conversa.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const cfg = {
  port: Number(process.env.PORT) || 3000,
  // Endpoint do Opa que recebe as mensagens do cliente (canal API), autenticado com OPA_AUTH_TOKEN.
  opaInboundUrl: process.env.OPA_INBOUND_URL || '',
  opaAuthToken: process.env.OPA_AUTH_TOKEN || '',
  // Enviado pelo Opa ao chamar nosso webhook ("Token de segurança").
  opaSecurityToken: process.env.OPA_SECURITY_TOKEN || '',
  // Último trecho da "API de envio de mensagens": /integracoes/opa/mensagens/<OPA_WEBHOOK_KEY>
  opaWebhookKey: process.env.OPA_WEBHOOK_KEY || '',
  dataFile: process.env.DATA_FILE || path.join(__dirname, 'data', 'sessions.json'),
};

const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 16 * 1024;
const MAX_TEXT = 2000;

// ---------- armazenamento (arquivo JSON) ----------
// shortcut: um arquivo JSON e um único processo; trocar por banco (Redis/Postgres) se rodar em mais de uma instância.
let sessions = {}; // token -> sessão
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

const findById = (id) => Object.values(sessions).find((s) => s.id === id);
const findOpenByPhone = (digits) =>
  Object.values(sessions).filter((s) => s.status === 'open' && s.telefone === digits)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

// ---------- integração Opa ----------
// shortcut: formato do payload do canal API do Opa não confirmado (documentação inacessível ao escrever);
// ajuste só aqui e em parseOpaEvent quando validar com o Opa.
async function sendToOpa(s, text) {
  if (!cfg.opaInboundUrl) throw new Error('OPA_INBOUND_URL não configurada');
  const res = await fetch(cfg.opaInboundUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.opaAuthToken}` },
    body: JSON.stringify({
      id: s.id,
      nome: s.nome,
      telefone: s.telefone,
      tipo: 'text',
      mensagem: text,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Opa respondeu ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

function pick(obj, paths) {
  for (const p of paths) {
    const v = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (v != null && v !== '') return v;
  }
}

// Lê o evento que o Opa envia ao webhook. Aceita os nomes de campo mais prováveis.
function parseOpaEvent(body) {
  const id = pick(body, ['id_externo', 'chatId', 'chat_id', 'id_chat', 'id', 'cliente.id', 'contato.id', 'to']);
  const phone = pick(body, ['telefone', 'numero', 'phone', 'to', 'cliente.telefone', 'contato.telefone']);
  let text = pick(body, ['mensagem', 'message', 'texto', 'text', 'content', 'body']);
  if (text && typeof text === 'object') text = pick(text, ['texto', 'text', 'mensagem', 'body', 'conteudo']);
  const marker = String(pick(body, ['evento', 'event', 'tipo', 'type', 'acao', 'action']) || '');
  const status = String(pick(body, ['status', 'atendimento.status']) || '');
  const closed = /finaliz|encerr|clos|end/i.test(marker) || status.toUpperCase() === 'F';
  return {
    id: id == null ? '' : String(id),
    phone: phone == null ? '' : String(phone).replace(/\D/g, ''),
    text: typeof text === 'string' ? text : '',
    closed,
  };
}

function handleOpaEvent(body) {
  const ev = parseOpaEvent(body);
  const s = findById(ev.id) || (ev.phone && findOpenByPhone(ev.phone.replace(/^55(?=\d{10,11}$)/, '')));
  if (!s) return false;
  if (ev.text) addMessage(s, 'agent', ev.text.slice(0, 10000));
  if (ev.closed && s.status === 'open') {
    s.status = 'closed';
    addMessage(s, 'system', 'Atendimento encerrado pela equipe updown.');
  }
  return true;
}

// ---------- utilidades HTTP ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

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
  return t && Object.hasOwn(sessions, t) ? sessions[t] : null;
}

const publicView = (s) => ({ id: s.id, nome: s.nome, status: s.status, createdAt: s.createdAt });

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
    const s = { id: crypto.randomUUID(), nome, telefone, status: 'open', createdAt: now, updatedAt: now, messages: [] };
    const first = `Nome: ${nome}\nTelefone: ${telefone}`;
    try { await sendToOpa(s, first); } catch (e) {
      console.error('[opa] falha ao abrir conversa:', e.message);
      return send(res, 502, { error: 'Não foi possível conectar ao atendimento. Tente novamente.' });
    }
    sessions[token] = s;
    addMessage(s, 'client', first);
    return send(res, 201, { token, session: publicView(s), messages: s.messages });
  }

  if (p === '/api/messages') {
    const s = auth(req);
    if (!s) return send(res, 401, { error: 'Conversa não encontrada.' });

    if (req.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      return send(res, 200, { session: publicView(s), messages: s.messages.slice(after) });
    }
    if (req.method === 'POST') {
      if (s.status !== 'open') return send(res, 409, { error: 'Este atendimento foi encerrado.' });
      if (limited('m:' + s.id, 30, 60 * 1000)) return send(res, 429, { error: 'Calma! Muitas mensagens em pouco tempo.' });
      const body = await readJson(req);
      const text = String(body.text || '').trim();
      if (!text || text.length > MAX_TEXT) return send(res, 400, { error: 'Mensagem vazia ou muito longa.' });
      try { await sendToOpa(s, text); } catch (e) {
        console.error('[opa] falha ao enviar mensagem:', e.message);
        return send(res, 502, { error: 'Mensagem não enviada.' });
      }
      const m = addMessage(s, 'client', text, { clientId: String(body.clientId || '').slice(0, 64) });
      return send(res, 201, { message: m });
    }
  }

  // Webhook "API de envio de mensagens": o Opa entrega aqui as respostas do atendente e o encerramento.
  const hook = p.match(/^\/integracoes\/opa\/mensagens\/([^/]+)$/);
  if (hook && req.method === 'POST') {
    if (!cfg.opaWebhookKey || !safeEqual(hook[1], cfg.opaWebhookKey)) return send(res, 404, { error: 'Não encontrado' });
    const body = await readJson(req);
    const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
      req.headers['x-token'] || req.headers.token || body.token || '';
    if (!cfg.opaSecurityToken || !safeEqual(given, cfg.opaSecurityToken)) {
      console.warn('[opa] webhook recusado: token de segurança ausente ou inválido');
      return send(res, 401, { error: 'Token inválido' });
    }
    const { token, ...logged } = body;
    console.log('[opa] webhook', JSON.stringify(logged).slice(0, 1000));
    const ok = handleOpaEvent(body);
    if (!ok) console.warn('[opa] webhook sem conversa correspondente');
    return send(res, 200, { ok });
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

if (require.main === module) {
  load();
  for (const k of ['opaInboundUrl', 'opaAuthToken', 'opaSecurityToken', 'opaWebhookKey']) {
    if (!cfg[k]) console.warn(`[config] ${k} não definido — veja .env.example`);
  }
  const host = process.env.HOST || undefined; // em produção HOST=127.0.0.1: só o nginx acessa (o X-Forwarded-For vem dele)
  createServer().listen(cfg.port, host, () => console.log(`Webchat updown em http://${host || "localhost"}:${cfg.port}`));
}

module.exports = { createServer, parseOpaEvent, cfg, load, _sessions: () => sessions };
