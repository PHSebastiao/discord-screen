# Hospedar num VPS

Este é o caminho recomendado para deixar a Sala de Tela no ar sem depender do
computador de ninguém. O programa é um relay de vídeo: a saída é
`bitrate × espectadores`, e isso não cabe bem em hospedagem compartilhada. Um
VPS pequeno — 1 vCPU, 2 GB, tráfego generoso — resolve por poucos euros ao mês.

O que **não** funciona bem, e por que este documento existe: PaaS com borda
própria (Square Cloud, e provavelmente outros) carimba
`X-Frame-Options: SAMEORIGIN` em toda resposta. O Discord embute a Activity num
iframe, o navegador obedece ao header, e o resultado é um retângulo branco sem
erro nenhum no log. Não há conserto pelo código: o proxy do Discord repassa
aquele header e substitui o nosso CSP pelo dele. Num VPS o problema não existe,
porque a borda é sua.

## Com Docker (recomendado)

A mesma coisa em dois containers — o servidor e o Caddy — que sobem com um
comando. O Caddy é a borda: TLS do Let's Encrypt, WebSocket, e nenhum header
que quebre o iframe do Discord.

O roteiro abaixo é da Oracle Cloud. Em outro provedor muda só a criação da
máquina e o firewall dela.
Se preferir ser guiado em cada passo, rode da raiz do repositório:
`bash scripts/vps-migrar.sh`.

### 0. Criar a máquina (Oracle Cloud)

O Always Free da Oracle dá Ampere A1 (ARM) — hoje 2 OCPU e 12 GB no total,
desde junho de 2026 — com 10 TB/mês de saída, que é o que importa para um
relay de vídeo. Uma A1.Flex de 1 OCPU e 6 GB resolve folgado.

No console da Oracle: **Compute → Instances → Create instance**.

- Imagem: **Ubuntu 24.04** (Canonical).
- Shape: **Ampere A1.Flex**, 1 OCPU / 6 GB de RAM.
- Chave SSH: cole a pública, ou deixe a Oracle gerar e baixe a privada.
- Rede: a subnet precisa de uma **Security List** que permita **TCP 80 e 443**
  de `0.0.0.0/0` (a padrão só abre o 22). Para o servidor de mídia (passo 4.1),
  também **TCP 7881** e **UDP 7882**.
- Crie e anote o **IP público**.

### 1. Firewall da máquina

A imagem Ubuntu da Oracle vem com firewall próprio fechado — só o SSH passa.
Abra 80 e 443:

```bash
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport "$p" -j ACCEPT 2>/dev/null || \
    sudo iptables -I INPUT -p tcp --dport "$p" -j ACCEPT
done
sudo netfilter-persistent save
```

Se o `netfilter-persistent` não existir, persiste com
`sudo sh -c 'iptables-save > /etc/iptables/rules.v4'`.

### 2. Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
```

Saia e entre de novo para o grupo `docker` valer, ou use `sudo` nos comandos
seguintes.

### 3. Código e configuração

```bash
git clone https://github.com/PHSebastiao/discord-screen.git
cd discord-screen
```

Crie o `.env` com as mesmas variáveis de produção de antes (Railway):

```
PORT=3001
PUBLIC_ORIGIN=https://tela.brejelinha.net
NODE_ENV=production
SESSION_SECRET=<o mesmo de antes — trocar desconecta todo mundo>
DISCORD_CLIENT_ID=...
DISCORD_CLIENT_SECRET=...
DISCORD_BOT_TOKEN=...
DISCORD_ADMIN_ID=...
```

`PORT=3001` e não 80/443: quem atende na borda é o Caddy. O `SESSION_SECRET`
mantido de propósito — com outro, os crachás de sala e o login do painel
deixam de valer.

```bash
sudo chmod 600 .env
```

### 4. Subir

```bash
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
docker compose --env-file .env -f infra/docker-compose.yml ps   # dois "running", app "healthy"
```

O Caddy pede o certificado do Let's Encrypt sozinho. Para isso as portas 80 e
443 precisam estar abertas na Security List **e** no firewall da máquina, e o
DNS já apontando — se o certificado falhar, quase sempre é uma dessas três.

### 4.1 Servidor de mídia (LiveKit)

Sem ele, quem transmite envia a tela duas vezes assim que há dois assistindo.
Com ele, uma — sejam dois ou dez: quem multiplica é a conexão do VPS.

No `.env`:

```
LIVEKIT_CHAVE=sala
LIVEKIT_SEGREDO=<gere com: openssl rand -hex 32>
COMPOSE_PROFILES=transmissao
```

Abra **TCP 7881** e **UDP 7882** na Security List da Oracle e no firewall:

```bash
sudo iptables -I INPUT -p tcp --dport 7881 -j ACCEPT
sudo iptables -I INPUT -p udp --dport 7882 -j ACCEPT
sudo netfilter-persistent save
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
```

Se outro LiveKit já roda na mesma máquina, essas portas estão ocupadas. Escolha
outras no `.env`, e abra essas no lugar:

```
LIVEKIT_PORTA_TCP=7883
LIVEKIT_PORTA_UDP=7884
```

Rode da raiz do repositório, que é onde está o `.env`. Para conferir, assista a uma
transmissão: o painel de estatísticas diz **WebRTC (servidor)**. Se disser relay ou
direto, quase sempre é a UDP 7882 fechada na Security List.

Não precisa de nada no Caddy nem no portal do Discord: a sinalização passa pelo
próprio servidor. A saída do VPS é a taxa escolhida vezes quem assiste — quatro
pessoas a 4 Mbps dão uns 7 GB por hora, dos 10 TB por mês da Oracle.

### 5. Domínio e Discord

O registro A e as configurações no portal do Discord são os mesmos do caminho
sem Docker, logo abaixo. Se o domínio é o mesmo de antes (tela.brejelinha.net),
**nada muda no portal** — só o DNS passa a apontar para o VPS.

## Caminho sem Docker (systemd)

O mesmo servidor gerido pelo systemd, com o Caddy instalado no host. É o guia
original, um pouco mais longo: cada peça instalada e atualizada à mão.

## 1. Domínio

Um registro **A** apontando para o IP do VPS.

Se o domínio estiver na Cloudflare, deixe em **DNS only** (nuvem cinza). Não é
capricho: o proxy da Cloudflare no plano gratuito não é para tráfego de vídeo
(seção 2.8 dos termos deles), e ele acrescenta uma borda que você não controla
entre o Discord e o seu servidor — foi exatamente esse tipo de borda que
custou um dia de depuração.

## 2. Node

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git
node -v   # precisa ser 22 ou mais novo
```

Versão 22 ou superior porque o servidor usa `fetch` nativo e `--watch`.

## 3. Usuário e código

Um usuário de sistema sem shell e sem senha: se um dia alguém escapar do
processo, escapa para um usuário que não pode fazer nada.

```bash
sudo adduser --system --group --home /opt/sala-de-tela sala

sudo -u sala git clone https://github.com/Jc007zZ/discord-screen.git /opt/sala-de-tela
cd /opt/sala-de-tela
sudo -u sala npm ci
sudo -u sala npm run build
```

O home do usuário é a própria pasta do projeto de propósito: sem home, o npm
não tem onde escrever o cache e o `npm ci` falha com um erro sobre
`/nonexistent` que não diz nada a ninguém.

O `npm ci` respeita o `package-lock.json` — em servidor isso importa, porque
`npm install` pode subir uma versão menor sem ninguém pedir.

## 4. Configuração

```bash
sudo -u sala npm run configurar
```

O assistente pergunta o essencial e escreve o `.env`. Confira ao final que
ficou assim:

```
PORT=3001
PUBLIC_ORIGIN=https://seu-dominio
NODE_ENV=production
SESSION_SECRET=<hex de 64 caracteres, gerado pelo assistente>
DISCORD_CLIENT_ID=...
DISCORD_CLIENT_SECRET=...
```

`PORT=3001` e não 80: quem atende na 80 e na 443 é o Caddy, no passo 6. E o
`SESSION_SECRET` não é opcional aqui — com `NODE_ENV=production` o servidor
recusa subir sem ele, porque sem segredo os crachás de sala seriam forjáveis.

```bash
sudo chmod 600 /opt/sala-de-tela/.env
```

## 5. Serviço

```bash
sudo cp infra/sala-de-tela.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sala-de-tela
systemctl status sala-de-tela
```

Se o `ExecStart` reclamar, confira o caminho do node com `which node` — o
systemd não tem PATH de shell e precisa do caminho absoluto.

## 6. Caddy

```bash
sudo apt install -y caddy
sudo cp infra/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile      # troque o domínio
sudo systemctl reload caddy
```

O certificado do Let's Encrypt é pedido e renovado sozinho. Para isso as portas
80 e 443 precisam estar abertas e o DNS já apontando — se o certificado falhar,
quase sempre é uma dessas duas coisas.

## 7. Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

A 3001 fica fechada de propósito: só o Caddy fala com ela, pelo localhost.

O servidor de mídia também serve aqui: rode o `livekit-server` na mesma máquina,
com as chaves do `.env`, e abra `7881/tcp` e `7882/udp`. O `LIVEKIT_INTERNO` já
aponta para `http://127.0.0.1:7880` — a 7880 não se abre para fora.

## 8. Discord

No portal, em https://discord.com/developers/applications:

- **Activities → URL Mappings**: prefixo `/`, target `seu-dominio` (sem o `https://`)
- **OAuth2 → Redirects**: `https://seu-dominio/auth/callback`

Feche e reabra a Activity depois de salvar — o cliente do Discord guarda o
iframe e o mapeamento em cache.

## Atualizar

```bash
cd /opt/sala-de-tela
sudo -u sala git pull
sudo -u sala npm ci
sudo -u sala npm run build
sudo systemctl restart sala-de-tela
```
Com Docker:

```bash
cd ~/discord-screen
git pull
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
```

## Quando algo der errado

```bash
journalctl -u sala-de-tela -f      # o servidor
journalctl -u caddy -f             # certificado e proxy
curl -sI https://seu-dominio | grep -i x-frame   # não deve devolver nada
```
Com Docker, os logs são do compose:

```bash
cd ~/discord-screen
docker compose --env-file .env -f infra/docker-compose.yml logs -f app     # o servidor
docker compose --env-file .env -f infra/docker-compose.yml logs -f caddy   # certificado e proxy
curl -sI https://seu-dominio | grep -i x-frame             # não deve devolver nada
```

Aquele `curl` é o teste que faltou fazer cedo demais neste projeto: se aparecer
um `x-frame-options`, a Activity vai abrir branca, e o problema está em quem
está na frente do servidor — não no código.
