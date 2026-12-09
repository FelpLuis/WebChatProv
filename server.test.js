const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Server } = require('socket.io');

// Opa falso que fala o protocolo do webchat oficial (namespace /webchat).
function fakeOpa() {
  const uploads = [];
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/services/webchat/upload' && req.headers.authorization === 'Bearer up-token') {
      let n = 0; req.on('data', (c) => (n += c.length));
      req.on('end', () => { uploads.push(n); res.end('{"success":true}'); });
    } else { res.statusCode = 404; res.end(); }
  });
  const ioServer = new Server(httpServer);
  const state = { received: [], sockets: [], queries: [], uploads, tokenReqs: [] };
  ioServer.of('/webchat').on('connection', (sock) => {
    const q = sock.handshake.query;
    state.queries.push(q);
    state.sockets.push(sock);
    sock.emit('opa_session', 'a'.repeat(64));
    sock.emit('customer-service-status', { status: q.opa_session ? 'in-chat' : 'can-open', login: { allowed: true, allowAnonymous: true } });
    sock.on('mensagem', (_a, _b, msg) => {
      state.received.push(msg);
      sock.emit('Message', '', '', { _id: 'eco' + state.received.length, id_user: { nome: 'cliente' }, mensagem: msg.conteudo });
    });
    sock.on('webchat:upload:request-token', (req, cb) => { state.tokenReqs.push(req); cb({ token: 'up-token' }); });
    sock.on('webchat:get-customer-service-messages-in-progress', (cb) => cb([{ _id: 'm1', mensagem: 'Olá, Maria!', id_atend: { nome: 'Lucas' } }]));
  });
  return { httpServer, ioServer, state };
}

const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('timeout esperando condição');
};

test('conversa completa com o Opa via socket.io', async (t) => {
  const opa = fakeOpa();
  await new Promise((r) => opa.httpServer.listen(0, r));
  process.env.DATA_FILE = path.join(os.tmpdir(), `webchat-test-${process.pid}.json`);
  const app = require('./server');
  Object.assign(app.cfg, { opaUrl: `http://127.0.0.1:${opa.httpServer.address().port}`, opaChannel: 'c'.repeat(24) });
  const srv = app.createServer();
  await new Promise((r) => srv.listen(0, r));
  t.after(() => { for (const s of app._live.values()) s.close(); srv.close(); opa.ioServer.close(); });

  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, body, headers = {}) => fetch(base + p, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

  assert.equal((await call('/api/sessions', { nome: 'A', telefone: '1' })).status, 400);

  // 1) abre como o webchat oficial: um único /start com nome e telefone
  const start = await call('/api/sessions', { nome: 'Maria Silva', telefone: '(11) 98765-4321' });
  assert.equal(start.status, 201);
  assert.match(start.data.token, /^[0-9a-f]{64}$/);
  assert.equal(opa.state.queries[0].opa_token, 'c'.repeat(24));
  await until(() => opa.state.received.length === 1);
  assert.deepEqual(opa.state.received[0], { tipo: 'texto', conteudo: '/start', dadosLogin: { nomeUsuario: 'Maria Silva - (11) 98765-4321' } });
  const auth = { Authorization: `Bearer ${start.data.token}` };
  assert.equal((await call('/api/messages', null, { Authorization: 'Bearer x' })).status, 401);

  // Web Push: só aceita endpoints de serviços de push dos navegadores; cada mensagem do atendente gera um push
  const pushes = []; app.cfg.pushSend = async (sub, payload) => { pushes.push([sub.endpoint, JSON.parse(payload)]); };
  assert.match((await call('/api/push/key')).data.key, /^[A-Za-z0-9_-]{80,}$/);
  const keys = { p256dh: 'BPk', auth: 'au' };
  assert.equal((await call('/api/push', { subscription: { endpoint: 'https://evil.example/x', keys } }, auth)).status, 400);
  assert.equal((await call('/api/push', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys } }, { Authorization: 'Bearer x' })).status, 401);
  assert.equal((await call('/api/push', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys } }, auth)).status, 201);

  // 2) cliente envia; atendente responde (com menu); ecos do cliente são ignorados
  assert.equal((await call('/api/messages', { text: 'Sem internet' }, auth)).status, 201);
  await until(() => opa.state.received.length === 2);
  const sock = opa.state.sockets[0];
  sock.emit('Message', '', '', { _id: 'm2', data: 't2', mensagem: 'Pode reiniciar o roteador?', id_atend: { nome: 'Lucas' } });
  sock.emit('Message', '', '', { _id: 'm3', tipo: 'menuInterativo', mensagem: { titulo: 'Resolveu?', opcoes: [{ id: 1, texto: 'Sim' }, { id: 2, texto: 'Não' }] } });
  sock.emit('Message', '', '', { _id: 'm2', mensagem: 'Pode reiniciar o roteador?' }); // repetida (mesmo id)
  sock.emit('Message', '', '', { data: 't2', mensagem: 'Pode reiniciar o roteador?' }); // repetida (sem id, mesmo conteúdo+data)
  sock.emit('Message', '', '', { _id: 'm4', objeto: { _id: 'f1', signature: 'sig', nome: 'boleto.pdf', tipo: 'application/pdf', size: 10 } });
  await until(async () => (await call('/api/messages?after=0', null, auth)).data.messages.length === 5);
  const msgs = (await call('/api/messages?after=0', null, auth)).data.messages;
  await until(() => pushes.length === 3);
  assert.deepEqual(pushes[0], ['https://fcm.googleapis.com/fcm/send/abc', { title: 'Lucas', body: 'Pode reiniciar o roteador?' }]);
  assert.equal(pushes[2][1].body, '📎 boleto.pdf');
  assert.deepEqual(msgs.map((m) => [m.from, m.text]), [
    ['system', 'Conversa iniciada por Maria Silva · (11) 98765-4321'], ['client', 'Sem internet'],
    ['agent', 'Pode reiniciar o roteador?'], ['agent', 'Resolveu?'], ['agent', ''],
  ]);
  assert.deepEqual(msgs[3].options, [{ id: '1', text: 'Sim' }, { id: '2', text: 'Não' }]);
  assert.equal(msgs[4].attachment.url, `${app.cfg.opaUrl}/atendente/services/download/file/f1?signature=sig`);
  assert.equal(msgs[1].opaId, 'eco2'); // eco do Opa guarda o id da mensagem do cliente

  // resposta citando a mensagem do atendente
  await call('/api/messages', { text: 'Já reiniciei', quoted: 'm2' }, auth);
  await until(() => opa.state.received.length === 3);
  assert.equal(opa.state.received[2].quotedMessageId, 'm2');
  // localização
  await call('/api/messages', { location: { latitude: -23.9, longitude: -46.3 } }, auth);
  await until(() => opa.state.received.length === 4);
  assert.deepEqual(opa.state.received[3], { tipo: 'localizacao', conteudo: { latitude: -23.9, longitude: -46.3, fullAddress: '' } });
  // arquivo/áudio: token pelo socket + upload HTTP
  const up = await fetch(`${base}/api/upload?name=foto.jpg&voice=1`, { method: 'POST', headers: { ...auth, 'Content-Type': 'image/jpeg' }, body: Buffer.alloc(1234) });
  assert.equal(up.status, 201);
  assert.equal(opa.state.tokenReqs[0].fileName, 'foto.jpg');
  assert.equal(opa.state.tokenReqs[0].isVoiceRecording, true);
  assert.ok(opa.state.uploads[0] > 1234);

  // 3) opção de menu: Opa recebe o id, cliente vê o texto
  const opt = await call('/api/messages', { text: '2', label: 'Não' }, auth);
  assert.equal(opt.data.message.text, 'Não');
  await until(() => opa.state.received.at(-1)?.conteudo === '2');
  const afterMenu = (await call('/api/messages?after=0', null, auth)).data.messages.length;

  // 4) reconexão (ex.: servidor reiniciado) usa a sessão do Opa e recupera mensagens perdidas sem duplicar
  sock.conn.close(); // queda de conexão: o cliente reconecta sozinho
  await until(() => opa.state.queries.length === 2);
  assert.equal(opa.state.queries[1].opa_session, 'a'.repeat(64));
  await until(async () => (await call(`/api/messages?after=${afterMenu}`, null, auth)).data.messages.some((m) => m.text === 'Olá, Maria!'));

  // 5) encerramento pelo atendente
  opa.state.sockets[1].emit('customer-service-status', { status: 'finished' });
  await until(async () => (await call('/api/messages?after=0', null, auth)).data.session.status === 'closed');
  assert.equal((await call('/api/messages', { text: 'oi?' }, auth)).status, 409);
});

test('fromOpa: anexos e textos', () => {
  const { fromOpa } = require('./server');
  assert.equal(fromOpa({ objeto: { _id: 'x', signature: 's', nome: 'boleto.pdf', descricao: 'segue' } }).text, 'segue');
  assert.deepEqual(fromOpa({ tipo: 'localizacao', mensagem: { latitude: 1, longitude: 2 } }).location, { latitude: 1, longitude: 2, address: '' });
  assert.equal(fromOpa({ mensagem: 'oi' }).text, 'oi');
  assert.equal(fromOpa({}).text, '');
  assert.equal(fromOpa({ mensagem: 'foto.jpg', objeto: { _id: 'x', signature: 's', nome: 'foto.jpg' } }).text, '');
});
