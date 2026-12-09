const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Opa falso: registra o que recebe.
const received = [];
const fakeOpa = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c));
  req.on('end', () => { received.push({ auth: req.headers.authorization, body: JSON.parse(b) }); res.end('{}'); });
});

test('fluxo completo: abrir, enviar, receber resposta e encerrar', async (t) => {
  await new Promise((r) => fakeOpa.listen(0, r));
  Object.assign(process.env, {
    OPA_INBOUND_URL: `http://127.0.0.1:${fakeOpa.address().port}/in`,
    OPA_AUTH_TOKEN: 'auth', OPA_SECURITY_TOKEN: 'sec', OPA_WEBHOOK_KEY: 'hook',
    DATA_FILE: path.join(os.tmpdir(), `webchat-test-${process.pid}.json`),
  });
  const { createServer, parseOpaEvent } = require('./server');
  const srv = createServer();
  await new Promise((r) => srv.listen(0, r));
  t.after(() => { srv.close(); fakeOpa.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, body, headers = {}) => fetch(base + p, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

  assert.equal((await call('/api/sessions', { nome: 'A', telefone: '1' })).status, 400);

  const start = await call('/api/sessions', { nome: 'Maria Silva', telefone: '(11) 98765-4321' });
  assert.equal(start.status, 201);
  assert.match(start.data.token, /^[0-9a-f]{64}$/);
  assert.equal(received[0].auth, 'Bearer auth');
  assert.match(received[0].body.mensagem, /Maria Silva[\s\S]*11987654321/);
  const auth = { Authorization: `Bearer ${start.data.token}` };
  const id = start.data.session.id;

  assert.equal((await call('/api/messages', null, { Authorization: 'Bearer x' })).status, 401);
  assert.equal((await call('/api/messages', { text: 'Sem internet' }, auth)).status, 201);
  assert.equal(received[1].body.mensagem, 'Sem internet');

  // webhook: chave e token de segurança
  assert.equal((await call('/integracoes/opa/mensagens/errada', { id, mensagem: 'x' }, { Authorization: 'Bearer sec' })).status, 404);
  assert.equal((await call('/integracoes/opa/mensagens/hook', { id, mensagem: 'x' })).status, 401);
  assert.equal((await call('/integracoes/opa/mensagens/hook', { id, mensagem: 'Olá, Maria!' }, { Authorization: 'Bearer sec' })).data.ok, true);
  // resposta casada pelo telefone com DDI
  await call('/integracoes/opa/mensagens/hook', { telefone: '5511987654321', texto: 'Pode reiniciar o roteador?' }, { 'x-token': 'sec' });

  const msgs = await call('/api/messages?after=2', null, auth);
  assert.deepEqual(msgs.data.messages.map((m) => [m.from, m.text]), [['agent', 'Olá, Maria!'], ['agent', 'Pode reiniciar o roteador?']]);

  await call('/integracoes/opa/mensagens/hook', { id, evento: 'atendimento_finalizado' }, { Authorization: 'Bearer sec' });
  const after = await call('/api/messages?after=0', null, auth);
  assert.equal(after.data.session.status, 'closed');
  assert.equal((await call('/api/messages', { text: 'oi?' }, auth)).status, 409);

  assert.equal(parseOpaEvent({ status: 'F', content: { text: 'tchau' } }).closed, true);
  assert.equal(parseOpaEvent({ content: { text: 'tchau' } }).text, 'tchau');
});
