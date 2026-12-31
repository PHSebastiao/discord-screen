#!/usr/bin/env bash
#
# A wizard — walks a human through a manual procedure step by step.
#
# Migra a Sala de Tela do Railway para um VPS da Oracle com Docker.
# Rode da raiz do repositório:  bash scripts/vps-migrar.sh
#
# Everything above the "STAGES" marker is the wizard library: do not hand-edit
# it. Author the per-step stages below the marker.

set -euo pipefail

# ──────────────────────────────────────────────────────────────────────────
# Wizard library — delightful, consistent UX. Identical across every wizard.
# ──────────────────────────────────────────────────────────────────────────

if [[ -t 1 ]] && command -v tput >/dev/null 2>&1 && [[ "$(tput colors 2>/dev/null || echo 0)" -ge 8 ]]; then
  BOLD=$(tput bold); DIM=$(tput dim); RESET=$(tput sgr0)
  BLUE=$(tput setaf 4); GREEN=$(tput setaf 2); YELLOW=$(tput setaf 3); RED=$(tput setaf 1)
else
  BOLD=""; DIM=""; RESET=""; BLUE=""; GREEN=""; YELLOW=""; RED=""
fi

# Author sets this at the top of the stages section.
TOTAL_STAGES=0

_STAGE_INDEX=0
ENV_FILE="${ENV_FILE:-.env}"
WRITTEN_ENV=()    # KEYs written to ENV_FILE this run
WRITTEN_SECRET=() # secret NAMEs set this run
SKIPPED=()        # things we couldn't do (e.g. gh missing)

# _clear — wipe the terminal so only the current step is on screen. No-op when
# output isn't a terminal, so piped logs stay readable.
_clear() {
  [[ -t 1 ]] || return 0
  if command -v tput >/dev/null 2>&1; then tput clear; else printf '\033[2J\033[3J\033[H'; fi
}

# banner "Title" — opening frame: what this wizard does.
banner() {
  _clear
  printf '\n%s%s  %s%s\n' "$BOLD" "$BLUE" "$1" "$RESET"
  printf '%s  %s stages%s\n\n' "$DIM" "$TOTAL_STAGES" "$RESET"
  printf '%s  You drive the browser; this wizard tells you exactly what to do and\n' "$DIM"
  printf '  captures the values you copy back. Stop any time with Ctrl-C and re-run\n'
  printf '  later — it remembers values already saved.%s\n' "$RESET"
  pause "Ready to start?"
}

# stage "Name" — clear the screen, then announce a stage and show progress.
# Clearing keeps only the current step on screen.
stage() {
  _clear
  _STAGE_INDEX=$((_STAGE_INDEX + 1))
  printf '\n%s%s▸ Stage %s/%s · %s%s\n' \
    "$BOLD" "$BLUE" "$_STAGE_INDEX" "$TOTAL_STAGES" "$1" "$RESET"
}

# say "..." — a plain instruction line.
say()  { printf '  %s\n' "$1"; }
# step "..." — a numbered-feeling action the human takes in the browser.
step() { printf '  %s•%s %s\n' "$BLUE" "$RESET" "$1"; }
note() { printf '  %s%s%s\n' "$DIM" "$1" "$RESET"; }
warn() { printf '  %s⚠ %s%s\n' "$YELLOW" "$1" "$RESET"; }

# open_url URL — open in the human's browser, cross-platform incl. WSL.
open_url() {
  local url="$1"
  printf '  %s↗ opening%s %s\n' "$GREEN" "$RESET" "$url"
  { if   command -v wslview     >/dev/null 2>&1; then wslview "$url"
    elif command -v explorer.exe >/dev/null 2>&1; then explorer.exe "$url"
    elif command -v xdg-open    >/dev/null 2>&1; then xdg-open "$url"
    elif command -v open        >/dev/null 2>&1; then open "$url"
    else warn "couldn't open a browser — visit it manually: $url"; fi
  } >/dev/null 2>&1 || warn "couldn't open a browser — visit it manually: $url"
}

# pause "msg" — wait for the human to confirm they've done the manual part.
pause() {
  printf '  %s%s%s ' "$DIM" "${1:-Press Enter to continue}" "$RESET"
  read -r _ || true
}

# confirm "question" — y/N gate; returns success on yes.
confirm() {
  local reply=""
  printf '  %s? %s [y/N] ' "$YELLOW" "$1"
  read -r reply || true
  [[ "$reply" =~ ^[Yy] ]]
}

# _existing KEY — current value of KEY in ENV_FILE, if any.
_existing() {
  [[ -f "$ENV_FILE" ]] || return 1
  local line; line=$(grep -E "^${1}=" "$ENV_FILE" | tail -n1) || return 1
  printf '%s' "${line#*=}"
}

# ask KEY "Prompt" — read a value into $KEY. Offers the existing .env value as
# a default on re-runs (Enter keeps it). Visible input (non-secret).
ask() {
  local key="$1" prompt="$2" current input
  current=$(_existing "$key" || true)
  if [[ -n "$current" ]]; then
    printf '  %s%s%s %s[Enter keeps current]%s ' "$BOLD" "$prompt" "$RESET" "$DIM" "$RESET"
  else
    printf '  %s%s%s ' "$BOLD" "$prompt" "$RESET"
  fi
  read -r input || true
  [[ -z "$input" && -n "$current" ]] && input="$current"
  printf -v "$key" '%s' "$input"
}

# ask_secret KEY "Prompt" — like ask, but input is hidden.
ask_secret() {
  local key="$1" prompt="$2" current input
  current=$(_existing "$key" || true)
  if [[ -n "$current" ]]; then
    printf '  %s%s%s %s[Enter keeps current]%s ' "$BOLD" "$prompt" "$RESET" "$DIM" "$RESET"
  else
    printf '  %s%s%s ' "$BOLD" "$prompt" "$RESET"
  fi
  read -rs input || true
  printf '\n'
  [[ -z "$input" && -n "$current" ]] && input="$current"
  printf -v "$key" '%s' "$input"
}

# write_env KEY VALUE — upsert KEY=VALUE into ENV_FILE (creates it; replaces
# any existing line). Idempotent.
write_env() {
  local key="$1" value="$2" tmp
  touch "$ENV_FILE"
  tmp=$(mktemp)
  grep -vE "^${key}=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$ENV_FILE"
  WRITTEN_ENV+=("$key")
  printf '  %s✓ wrote%s %s → %s\n' "$GREEN" "$RESET" "$key" "$ENV_FILE"
}

# set_secret NAME VALUE — set a GitHub Actions repo secret via gh. Falls back
# to a warning (and records it) if gh is unavailable or unauthenticated.
set_secret() {
  local name="$1" value="$2"
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    if printf '%s' "$value" | gh secret set "$name" >/dev/null 2>&1; then
      WRITTEN_SECRET+=("$name")
      printf '  %s✓ set%s GitHub secret %s\n' "$GREEN" "$RESET" "$name"
      return
    fi
  fi
  SKIPPED+=("GitHub secret $name (set it manually: gh secret set $name)")
  warn "skipped GitHub secret $name — gh not ready; set it later"
}

# set_var NAME VALUE — set a GitHub Actions repo variable (non-secret).
set_var() {
  local name="$1" value="$2"
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    if gh variable set "$name" --body "$value" >/dev/null 2>&1; then
      printf '  %s✓ set%s GitHub variable %s\n' "$GREEN" "$RESET" "$name"
      return
    fi
  fi
  SKIPPED+=("GitHub variable $name")
  warn "skipped GitHub variable $name — gh not ready; set it later"
}

# finish — clear, then a closing summary of everything configured.
finish() {
  _clear
  printf '\n%s%s  ✓ Setup complete%s\n' "$BOLD" "$GREEN" "$RESET"
  (( ${#WRITTEN_ENV[@]} ))    && note "wrote ${#WRITTEN_ENV[@]} value(s) to $ENV_FILE: ${WRITTEN_ENV[*]}"
  (( ${#WRITTEN_SECRET[@]} )) && note "set ${#WRITTEN_SECRET[@]} GitHub secret(s): ${WRITTEN_SECRET[*]}"
  if (( ${#SKIPPED[@]} )); then
    printf '\n'; warn "still to do by hand:"
    for s in "${SKIPPED[@]}"; do note "  - $s"; done
  fi
  printf '\n'
}

# ──────────────────────────────────────────────────────────────────────────
# STAGES — author this section. One stage() per step the human takes.
# ──────────────────────────────────────────────────────────────────────────

TOTAL_STAGES=7

banner "Migração para VPS (Oracle + Docker)"

# ── helpers dos estágios ──────────────────────────────────────────────────

# mostra_bloco "texto" — imprime um bloco de comandos para colar, indentado.
mostra_bloco() {
  while IFS= read -r linha; do printf '    %s\n' "$linha"; done <<<"$1"
}

# valor_env CHAVE — valor do .env local sem aspas (configurar.mjs pode gravar
# com aspas), ou vazio.
valor_env() {
  local v
  v=$(_existing "$1" || true)
  v=${v//\"/}
  printf '%s' "$v"
}

# env_para_vps — monta o conteúdo do .env do VPS a partir do .env local.
# Obrigatórias são perguntadas se faltarem; opcionais só entram se existirem.
env_para_vps() {
  local k v
  for k in SESSION_SECRET DISCORD_CLIENT_ID DISCORD_CLIENT_SECRET; do
    v=$(valor_env "$k")
    if [[ -z "$v" ]]; then
      ask_secret "$k" "Falta $k no .env local — cole o valor:"
      v="${!k}"
    fi
    printf '%s=%s\n' "$k" "$v"
  done
  for k in DISCORD_BOT_TOKEN DISCORD_ADMIN_ID; do
    v=$(valor_env "$k")
    [[ -n "$v" ]] && printf '%s=%s\n' "$k" "$v"
  done
  # Servidor de mídia: as chaves só existem entre os dois containers, então dá
  # para gerar aqui em vez de perguntar.
  v=$(valor_env LIVEKIT_SEGREDO)
  [[ -z "$v" ]] && v=$(openssl rand -hex 32)
  printf 'LIVEKIT_CHAVE=sala\nLIVEKIT_SEGREDO=%s\nCOMPOSE_PROFILES=transmissao\n' "$v"
  printf 'PORT=3001\nPUBLIC_ORIGIN=%s\nNODE_ENV=production\n' "$ORIGEM"
}

ORIGEM=$(valor_env PUBLIC_ORIGIN)
[[ -z "$ORIGEM" ]] && ORIGEM="https://tela.brejelinha.net"
DOMINIO=${ORIGEM#https://}
DOMINIO=${DOMINIO%/}

# ── 1. Oracle: IP e portas ────────────────────────────────────────────────

stage "Oracle — IP e portas da VM"
say "A VM já existe (Ubuntu 24.04). Preciso do IP público e da confirmação das portas."
open_url "https://cloud.oracle.com"
step "Compute → Instances → copie o Public IP address da sua VM."
ask VPS_IP "IP público da VM:"
step "Networking → Virtual Cloud Networks → sua VCN → Security Lists → adicione quatro regras de Ingress, origem 0.0.0.0/0: TCP 80, TCP 443, TCP 7881 e UDP 7882 (as duas últimas são do servidor de mídia). A padrão só abre o 22."
warn "Os nomes dos menus mudam com o tempo — se não achar, procure \"Security Lists\" dentro da VCN."
ask VPS_SSH "Usuário SSH (Enter para ubuntu):"
[[ -z "$VPS_SSH" ]] && VPS_SSH="ubuntu"
write_env VPS_IP "$VPS_IP"
write_env VPS_SSH "$VPS_SSH"
if ssh -o BatchMode=yes -o ConnectTimeout=5 "${VPS_SSH}@${VPS_IP}" true 2>/dev/null; then
  note "SSH por chave funcionando."
else
  warn "SSH por chave não conectou. Configure a chave antes de seguir: ssh-copy-id ${VPS_SSH}@${VPS_IP}"
fi
pause

# ── 2. Firewall da VM ─────────────────────────────────────────────────────

stage "VPS — abrir as portas no firewall da VM"
say "A imagem Ubuntu da Oracle fecha tudo menos o SSH. Entre na VM por SSH"
say "(${VPS_SSH}@${VPS_IP}) e cole este bloco:"
bloco=$(cat <<'PASTE'
for p in tcp:80 tcp:443 tcp:7881 udp:7882; do
  sudo iptables -C INPUT -p "${p%:*}" --dport "${p#*:}" -j ACCEPT 2>/dev/null || \
    sudo iptables -I INPUT -p "${p%:*}" --dport "${p#*:}" -j ACCEPT
done
sudo netfilter-persistent save
PASTE
)
mostra_bloco "$bloco"
note "Se o netfilter-persistent não existir: sudo sh -c 'iptables-save > /etc/iptables/rules.v4'"
pause "Colei, rodei e não deu erro"

# ── 3. Docker e código ────────────────────────────────────────────────────

stage "VPS — Docker e o código"
say "Bloco 1 — instalar o Docker (ainda na sessão SSH):"
bloco=$(cat <<'PASTE'
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
PASTE
)
mostra_bloco "$bloco"
note "A sessão atual não herda o grupo docker: ou saia e entre de novo, ou use sudo nos comandos seguintes."
say "Bloco 2 — baixar o código:"
bloco=$(cat <<'PASTE'
git clone https://github.com/PHSebastiao/discord-screen.git ~/discord-screen
cd ~/discord-screen
PASTE
)
mostra_bloco "$bloco"
pause "Rodei os dois blocos"

# ── 4. .env, subir e conferir ─────────────────────────────────────────────

stage "VPS — .env, subir e conferir"
note "Vou montar o .env do VPS com as MESMAS credenciais de produção. O"
note "SESSION_SECRET é mantido de propósito: trocá-lo desconectaria todo mundo."
bloco=$(cat <<'PASTE'
cat > ~/discord-screen/.env <<'EOF'
@@ENV@@
EOF
chmod 600 ~/discord-screen/.env
cd ~/discord-screen
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
docker compose --env-file .env -f infra/docker-compose.yml ps
docker compose --env-file .env -f infra/docker-compose.yml exec app node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>r.json()).then(h=>console.log(h.ok?'saudavel':'ERRO',h))"
PASTE
)
bloco=${bloco//@@ENV@@/$(env_para_vps)}
warn "Este bloco contém segredos (Client Secret, Bot Token) — só aparece aqui na sua tela."
mostra_bloco "$bloco"
pause "Subiu e o health respondeu 'saudavel'"

# ── 5. Cloudflare: o corte ────────────────────────────────────────────────

stage "Cloudflare — apontar o domínio (CUTOVER)"
warn "A partir daqui o domínio sai do Railway. O serviço do Railway continua"
warn "de pé até você deletar (estágio 7), mas o DNS passa a mandar para o VPS."
open_url "https://dash.cloudflare.com"
step "Escolha o domínio brejelinha.net → DNS → Records."
step "Add record: Type A, Name \"tela\", IPv4 address ${VPS_IP}, Proxy status: DNS only (nuvem cinza, não laranja)."
step "Se houver um registro antigo apontando para o Railway, remova-o."
pause "DNS trocado e nuvem cinza"

# ── 6. Certificado e verificação ──────────────────────────────────────────

stage "Certificado e verificação"
say "O Caddy pede o certificado sozinho quando o DNS apontar; leva de 1 a 2"
say "minutos. No VPS, rode este bloco e espere o health responder:"
bloco=$(cat <<'PASTE'
for i in $(seq 1 30); do
  curl -sf https://@@DOMINIO@@/api/health && break
  sleep 5
done
PASTE
)
bloco=${bloco//@@DOMINIO@@/$DOMINIO}
mostra_bloco "$bloco"
say "No seu computador, confira:"
bloco=$(cat <<'PASTE'
curl -s https://@@DOMINIO@@/api/health
curl -sI https://@@DOMINIO@@ | grep -i x-frame   # nada deve aparecer
PASTE
)
bloco=${bloco//@@DOMINIO@@/$DOMINIO}
mostra_bloco "$bloco"
note "Nenhuma saída do grep é o esperado: um x-frame-options aqui significaria"
note "Activity branca no Discord. O painel fica em https://${DOMINIO}/admin."
step "No Discord: entre num canal de voz e abra a atividade pelo foguete 🚀."
pause "Atividade abrindo dentro do Discord"

# ── 7. Railway: desligar ──────────────────────────────────────────────────

stage "Railway — desligar (irreversível)"
warn "Deletar o projeto no Railway apaga o serviço, os logs e as variáveis."
warn "Irreversível — só faça depois do estágio anterior funcionar."
open_url "https://console.railway.app"
step "Projeto → Settings → Delete Project (ou remova só o serviço, se quiser manter o projeto)."
if confirm "Já deletou o projeto do Railway?"; then
  note "Pronto. O VPS agora é a casa da Sala de Tela."
else
  warn "Sem problema — o DNS já aponta para o VPS; delete quando quiser."
fi
note "Rollback antes do delete: volte o DNS para o Railway e ele volta a responder."

finish
