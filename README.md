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

## Deploy em produção (container LXC no Proxmox)

Pelo console do container no Proxmox (Debian 12 ou Ubuntu 22.04+), como root:

```bash
apt update && apt install -y curl
bash <(curl -fsSL https://raw.githubusercontent.com/FelpLuis/WebChatProv/refs/heads/claude/lucid-hopper-2i16e6/deploy/install.sh)
```

O script instala Node 22 e nginx, cria o serviço `updown-webchat` (systemd, usuário sem privilégios,
porta 3000 só em 127.0.0.1) e publica `http://converse.updown.com.br/`. Ele pergunta os tokens do Opa
uma única vez e os guarda em `/etc/updown-webchat.env` (permissão 600).

- Com HTTPS (recomendado; DNS e porta 80 precisam estar abertos):
  `HTTPS=1 EMAIL=voce@updown.com.br bash /opt/updown-webchat/deploy/install.sh`
- Atualizar: `bash /opt/updown-webchat/deploy/install.sh`
- Logs: `journalctl -u updown-webchat -f`
- Mudar tokens/URL: `nano /etc/updown-webchat.env && systemctl restart updown-webchat`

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
