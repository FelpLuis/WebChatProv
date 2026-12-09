# Webchat updown internet × Opa! Suite

Webchat mobile-first no estilo WhatsApp, com a identidade visual da updown, integrado ao Opa! Suite.

## Como funciona

1. O cliente informa **nome e telefone**. O servidor envia ao Opa a 1ª mensagem (`Nome: …\nTelefone: …`)
   e devolve um **token de conversa** (64 caracteres hex) guardado no navegador.
2. Com esse token o cliente envia mensagens (`POST /api/messages`) e recebe as respostas (`GET /api/messages`, a cada 3 s).
3. O Opa entrega as respostas do atendente no webhook **"API de envio de mensagens"**:
   `POST /integracoes/opa/mensagens/<OPA_WEBHOOK_KEY>`, validado pelo **Token de segurança**.
4. Quando o atendente **encerra** o atendimento no Opa, a conversa é fechada e o token deixa de aceitar mensagens.
   O cliente vê "Atendimento encerrado" e pode iniciar outra conversa.

Os tokens do Opa ficam só no servidor (`.env`), nunca no navegador.

## Rodar

Requer Node 22+. Não tem dependências.

```bash
cp .env.example .env   # preencha os valores
npm start              # http://localhost:3000
npm test
```

Para a URL configurada no Opa (`https://api.updown.com.br/integracoes/opa/mensagens/...`) funcionar,
publique este servidor em `api.updown.com.br` (ou aponte um proxy reverso para ele) com HTTPS.

## ⚠️ Validar com o Opa antes de produção

A documentação do canal API do Opa não estava acessível durante o desenvolvimento. Confirme e, se preciso, ajuste em `server.js`:

- **`OPA_INBOUND_URL`** e o corpo enviado em `sendToOpa()` (hoje: `{ id, nome, telefone, tipo, mensagem }`).
- O formato que o Opa envia ao webhook: `parseOpaEvent()` aceita os nomes de campo mais comuns
  (`id`/`chatId`/`id_externo`, `telefone`, `mensagem`/`texto`/`text`, `evento`/`status: "F"` para encerramento).
  Cada chamada recebida é registrada no log (`[opa] webhook …`) para facilitar o ajuste.
- Onde o Opa manda o Token de segurança: aceito em `Authorization: Bearer`, `x-token`, `token` ou no corpo (`token`).

## Arquivos

- `server.js`: API, webhook do Opa e arquivos estáticos. As conversas ficam em `data/sessions.json`.
- `public/`: interface (HTML/CSS/JS puros), logos, favicon e manifest (dá para instalar como app no celular).
