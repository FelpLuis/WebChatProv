#!/usr/bin/env bash
# Instala ou atualiza o webchat updown em Debian 12 / Ubuntu 22.04+ (container LXC ou VM).
# Rodar como root DENTRO da máquina. Rodar de novo = atualizar para a versão mais nova do repositório.
#
# Variáveis opcionais: DOMAIN, BRANCH, REPO, HTTPS=1 + EMAIL (certificado Let's Encrypt),
# PORT (porta interna do app, padrão 38090), e para não perguntar: OPA_INBOUND_URL, OPA_AUTH_TOKEN, OPA_SECURITY_TOKEN, OPA_WEBHOOK_KEY.
set -euo pipefail

DOMAIN=${DOMAIN:-converse.updown.com.br}
SERVER_IP=${SERVER_IP:-190.111.110.14}
REPO=${REPO:-https://github.com/FelpLuis/WebChatProv.git}
BRANCH=${BRANCH:-claude/lucid-hopper-2i16e6}
APP=updown-webchat
APP_DIR=/opt/$APP
DATA_DIR=/var/lib/$APP
ENV_FILE=/etc/$APP.env
# mantém a porta da instalação anterior nas atualizações
PORT=${PORT:-$(sed -n "s/.* PORT=\([0-9]*\).*/\1/p" /etc/systemd/system/updown-webchat.service 2>/dev/null)}
PORT=${PORT:-38090}

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[aviso] %s\033[0m\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Rode como root."; exit 1; }
busy() { ss -ltnpH "sport = :$1"; }
# Se o Caddy já atende a porta 80, ele vira o proxy do webchat; senão, instalamos o nginx.
if busy 80 | grep -q '"caddy"'; then PROXY=caddy; else PROXY=nginx; fi

log "Instalando pacotes (git, Node.js; proxy: $PROXY)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git >/dev/null
[ "$PROXY" = nginx ] && apt-get install -y -qq nginx >/dev/null
# Sempre o node do sistema: um node instalado via nvm em /root não é acessível ao usuário do serviço.
NODE=/usr/bin/node
if ! "$NODE" -v 2>/dev/null | grep -qE '^v(2[0-9]|[3-9][0-9])\.'; then # o servidor roda em Node 20+
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "Node $("$NODE" -v) ($NODE)"

log "Baixando o código ($BRANCH)"
id "$APP" >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$APP"
install -d -o "$APP" -g "$APP" -m 750 "$DATA_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch -q --depth 1 origin "$BRANCH"
  git -C "$APP_DIR" reset -q --hard FETCH_HEAD   # pasta só de código; as conversas ficam em $DATA_DIR
else
  git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$APP_DIR"
fi
echo "Versão: $(git -C "$APP_DIR" log -1 --format='%h %s')"

if [ ! -f "$ENV_FILE" ]; then
  log "Configuração do Opa! Suite (fica só em $ENV_FILE, legível apenas pelo root)"
  ask() { # ask VAR "pergunta" [secreto]
    local v=${!1:-}
    if [ -z "$v" ]; then
      if [ -n "${3:-}" ]; then read -rsp "$2: " v </dev/tty; echo; else read -rp "$2: " v </dev/tty; fi
    fi
    printf -v "$1" '%s' "$v"
  }
  ask OPA_AUTH_TOKEN "Token de autenticação do Opa!" s
  ask OPA_SECURITY_TOKEN "Token de segurança" s
  ask OPA_WEBHOOK_KEY "API de envio de mensagens (URL completa ou só o código final)"
  ask OPA_INBOUND_URL "URL do Opa que recebe as mensagens do cliente (Enter para deixar em branco)"
  OPA_WEBHOOK_KEY=${OPA_WEBHOOK_KEY##*/}
  (umask 077; cat >"$ENV_FILE" <<EOF
OPA_INBOUND_URL=$OPA_INBOUND_URL
OPA_AUTH_TOKEN=$OPA_AUTH_TOKEN
OPA_SECURITY_TOKEN=$OPA_SECURITY_TOKEN
OPA_WEBHOOK_KEY=$OPA_WEBHOOK_KEY
EOF
  )
else
  echo "Usando a configuração existente em $ENV_FILE"
fi
# shellcheck disable=SC1090
. "$ENV_FILE"
[ -n "${OPA_INBOUND_URL:-}" ] || warn "OPA_INBOUND_URL vazio: as mensagens não chegarão ao Opa até você preencher em $ENV_FILE e rodar: systemctl restart $APP"

log "Serviço systemd"
cat >/etc/systemd/system/$APP.service <<EOF
[Unit]
Description=Webchat updown internet (Opa! Suite)
After=network-online.target
Wants=network-online.target

[Service]
User=$APP
Group=$APP
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
Environment=HOST=127.0.0.1 PORT=$PORT DATA_FILE=$DATA_DIR/sessions.json
ExecStart=$NODE $APP_DIR/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q "$APP"
systemctl stop "$APP" 2>/dev/null || true
if [ -n "$(busy "$PORT")" ]; then
  warn "A porta $PORT já está em uso por outro programa:"; busy "$PORT"
  echo "Rode de novo escolhendo outra porta, ex.: PORT=38091 bash $APP_DIR/deploy/install.sh"; exit 1
fi
systemctl restart "$APP"

if [ "$PROXY" = caddy ]; then
  log "Caddy para $DOMAIN"
  pid=$(busy 80 | grep -o '"caddy",pid=[0-9]*' | head -1 | cut -d= -f2)
  CADDY=$(readlink -f "/proc/$pid/exe")
  CADDYFILE=$(tr '\0' ' ' <"/proc/$pid/cmdline" | grep -oP -- '--config[ =]\K\S+' || true)
  CADDYFILE=${CADDYFILE:-/etc/caddy/Caddyfile}
  site="http://$DOMAIN"; [ "${HTTPS:-0}" = 1 ] && site="$DOMAIN" # sem http:// o Caddy emite o certificado HTTPS sozinho
  block="$site {
	reverse_proxy 127.0.0.1:$PORT {
		header_up X-Forwarded-For {remote_host}
	}
}"
  if [ ! -f "$CADDYFILE" ] || [[ "$CADDYFILE" == *.json ]]; then
    warn "Não achei um Caddyfile para editar ($CADDYFILE). Adicione este bloco na configuração do Caddy e recarregue:"
    echo "$block"; exit 1
  fi
  SNIPPET=$(dirname "$CADDYFILE")/$APP.caddy
  echo "$block" >"$SNIPPET"
  cp -a "$CADDYFILE" "$CADDYFILE.bak-$APP"
  grep -qxF "import $SNIPPET" "$CADDYFILE" || printf '\nimport %s\n' "$SNIPPET" >>"$CADDYFILE"
  if ! out=$("$CADDY" validate --config "$CADDYFILE" --adapter caddyfile 2>&1); then
    cp -a "$CADDYFILE.bak-$APP" "$CADDYFILE"  # nunca deixar os outros sites com config quebrada
    echo "$out" | tail -5
    warn "O Caddy recusou a configuração; o Caddyfile foi restaurado. Bloco que deve ser adicionado:"; echo "$block"; exit 1
  fi
  systemctl reload caddy 2>/dev/null || "$CADDY" reload --config "$CADDYFILE" --adapter caddyfile
  echo "Site adicionado via: import $SNIPPET (em $CADDYFILE; backup em $CADDYFILE.bak-$APP)"
  # nginx de uma instalação anterior: inativo, mas habilitado no boot, disputaria a porta 80 com o Caddy
  rm -f /etc/nginx/sites-enabled/$APP /etc/nginx/sites-available/$APP
  if ! systemctl is-active -q nginx 2>/dev/null && systemctl is-enabled -q nginx 2>/dev/null; then
    systemctl disable -q nginx
  fi
else
log "nginx para $DOMAIN"
LISTEN6="listen [::]:80;"
if [ ! -e /proc/net/if_inet6 ]; then # container sem IPv6: o nginx não sobe com "listen [::]"
  LISTEN6=""
  [ -f /etc/nginx/sites-available/default ] && sed -i 's/^\(\s*listen \[::\]\)/#\1/' /etc/nginx/sites-available/default
fi
cat >/etc/nginx/sites-available/$APP <<EOF
server {
    listen 80;
    $LISTEN6
    server_name $DOMAIN;
    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 30s;
    }
}
EOF
ln -sf /etc/nginx/sites-available/$APP /etc/nginx/sites-enabled/$APP
nginx -t -q
systemctl enable -q nginx
other80=$(busy 80 | grep -v '"nginx"' || true)
if [ -n "$other80" ]; then
  warn "A porta 80 está ocupada por outro servidor web, então o nginx não consegue subir:"
  echo "$other80"
  cat <<MSG
Escolha uma opção:
  a) Se esse programa não é usado: pare e desative-o (ex.: systemctl disable --now apache2) e rode este script de novo.
  b) Se ele serve outros sites: configure nele um proxy de converse.updown.com.br para http://127.0.0.1:$PORT.
MSG
  exit 1
fi
if ! { systemctl reload nginx 2>/dev/null || systemctl restart nginx; }; then
  journalctl -u nginx -n 20 --no-pager || true
  exit 1
fi
if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow 'Nginx Full' >/dev/null; fi

if [ "${HTTPS:-0}" = 1 ]; then
  log "Certificado HTTPS (Let's Encrypt)"
  [ -n "${EMAIL:-}" ] || { warn "Defina EMAIL=seu@email para emitir o certificado"; exit 1; }
  apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect
fi
fi

log "Verificando"
for _ in $(seq 1 15); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 1; done
if ! curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then
  warn "O serviço não respondeu. Últimas linhas do log:"
  journalctl -u "$APP" -n 25 --no-pager || true
  exit 1
fi
curl -fsS -o /dev/null -H "Host: $DOMAIN" http://127.0.0.1/ || { warn "$PROXY não respondeu para $DOMAIN"; exit 1; }
echo "Serviço e $PROXY OK."
resolved=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)
[ "$resolved" = "$SERVER_IP" ] || warn "DNS: $DOMAIN aponta para '${resolved:-nada}', esperado $SERVER_IP. Crie/ajuste o registro A."

scheme=http; [ "${HTTPS:-0}" = 1 ] && scheme=https
cat <<EOF

Pronto!
  Webchat:  $scheme://$DOMAIN/
  Cadastre no Opa (campo "API de envio de mensagens"):
            $scheme://$DOMAIN/integracoes/opa/mensagens/$OPA_WEBHOOK_KEY

  Logs:       journalctl -u $APP -f
  Configurar: nano $ENV_FILE  &&  systemctl restart $APP
  Atualizar:  bash $APP_DIR/deploy/install.sh
EOF
