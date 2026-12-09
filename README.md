# Webchat updown internet × Opa! Suite

Webchat mobile-first no estilo WhatsApp, com a identidade visual da updown, integrado ao Opa! Suite.

## Como funciona

O servidor fala com o Opa pelo **mesmo protocolo do webchat oficial** (socket.io em
`https://opasuite.updown.com.br`, namespace `/webchat`, com o token público do canal `6abd624bfe49f085ce460eb5`).
Não usa os tokens do "canal API".

1. O cliente informa **nome e telefone**. O servidor abre o atendimento no Opa (`/start` com
   `Nome - (DD) telefone` como nome do contato).
2. O navegador recebe um **token de conversa** (64 caracteres hex, guardado no aparelho). Com ele o cliente
   envia mensagens (`POST /api/messages`) e recebe as respostas (`GET /api/messages`, a cada 3 s).
3. O servidor mantém uma conexão com o Opa por conversa; respostas do atendente e menus do bot (exibidos como
   botões) chegam por ela. Se o servidor reiniciar, ele reconecta com a sessão do Opa e recupera o que perdeu.
4. Quando o atendente **encerra** o atendimento no Opa, a conversa é fechada e o token deixa de aceitar mensagens.
   O cliente vê "Atendimento encerrado" e pode iniciar outra conversa.
5. **Notificações:** cada mensagem do atendente gera um Web Push (pop-up no PC, barra de notificações no
   celular), mesmo com a aba fechada ou o celular bloqueado. Exige HTTPS e que o cliente permita notificações.
   As chaves VAPID são criadas sozinhas em `vapid.json`, na pasta dos dados (não apague: invalida as inscrições).
   No iPhone (iOS 16.4+) só funciona com o site adicionado à Tela de Início.
6. **Link de instalação:** `https://converse.updown.com.br/app` mostra a tela "instalar app" (botão no Android/PC,
   passo a passo no iPhone) e depois segue para o webchat. Instalação exige HTTPS.
   Para já abrir com nome e telefone preenchidos: `/app?nome=Maria%20Silva&tel=5511987654321`
   (o `55` do início é removido; também funciona em `/?nome=…&tel=…`).

## Rodar localmente

Requer Node 20+.

```bash
npm ci
npm start   # http://localhost:3000
npm test
```

## Deploy em produção (container LXC no Proxmox)

Pelo console do container no Proxmox (Debian 12 ou Ubuntu 22.04+), como root:

```bash
apt update && apt install -y curl
bash <(curl -fsSL https://raw.githubusercontent.com/FelpLuis/WebChatProv/refs/heads/claude/lucid-hopper-2i16e6/deploy/install.sh)
```

O script instala o Node (usa `/usr/bin/node`, 20+), as dependências, cria o serviço `updown-webchat`
(systemd, usuário sem privilégios, porta 38090 só em 127.0.0.1) e publica `http://converse.updown.com.br/`.
Se o **Caddy** já ocupa a porta 80, o site é acrescentado nele (`import /etc/caddy/updown-webchat.caddy`,
validado antes do reload, com backup); senão, instala e configura o nginx.

- Com HTTPS (recomendado; DNS e portas 80/443 abertos): `HTTPS=1 bash /opt/updown-webchat/deploy/install.sh`
  (com nginx, informe também `EMAIL=voce@updown.com.br`; o Caddy emite o certificado sozinho)
- Outra porta interna: `PORT=38091 bash /opt/updown-webchat/deploy/install.sh` (fica gravada para as próximas atualizações)
- Atualizar: `bash /opt/updown-webchat/deploy/install.sh`
- Logs: `journalctl -u updown-webchat -f`
- Outro Opa/canal: `nano /etc/updown-webchat.env` (`OPA_URL`, `OPA_CHANNEL`) e `systemctl restart updown-webchat`

O servidor precisa acessar `https://opasuite.updown.com.br` (saída HTTPS/WebSocket).

## Arquivos

- `server.js`: API, conexão com o Opa e arquivos estáticos. As conversas ficam em `/var/lib/updown-webchat/sessions.json`.
- `public/`: interface (HTML/CSS/JS puros), logos, favicon e manifest (dá para instalar como app no celular).
- `deploy/install.sh`: instalação/atualização.
