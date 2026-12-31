import crypto from 'node:crypto';
import { WebSocket } from 'ws';

/**
 * Servidor de mídia (LiveKit): quem transmite envia uma vez, e ele repassa a todos.
 *
 * Na conexão direta cada espectador custa um envio e uma codificação inteiros:
 * quatro pessoas a 4 Mbps são 16 Mbps de subida, que casa nenhuma tem. Aqui o
 * preço da plateia sai da conexão de quem transmite e vai para a do servidor.
 *
 * O navegador nunca vê a chave nem fala com o LiveKit direto: a sinalização passa
 * por este processo, na mesma origem, que é o que o proxy do Discord permite. Só
 * a mídia vai direto, pelas portas 7881/tcp e 7882/udp.
 *
 * A permissão e o repasse vieram do Shausjat Hub, onde já rodam em produção.
 */

/** Só para entrar, logo em seguida; depois o próprio LiveKit renova. */
const SEGUNDOS_PERMISSAO = 120;
/** Folga para relógios um pouco diferentes. */
const FOLGA_RELOGIO = 30;

/** O que passa para o LiveKit. O resto da API dele, a de administrar salas, não. */
const CAMINHOS = new Set(['/sfu/rtc', '/sfu/rtc/v1']);
const VALIDACAO = new Set(['/sfu/rtc/validate', '/sfu/rtc/v1/validate']);

const MAX_ENDERECO = 12 * 1024;
/** O que o navegador manda antes de o LiveKit atender espera até este tanto. */
const MAX_GUARDADO = 512 * 1024;

/** A configuração, ou null quando não há servidor de mídia. */
export function lerConfig(env = process.env) {
  const chave = env.LIVEKIT_CHAVE?.trim();
  const segredo = env.LIVEKIT_SEGREDO?.trim();
  if (!chave && !segredo) return null;
  if (!chave || !segredo || segredo.length < 32) {
    // Desligar em silêncio faria a subida multiplicar de novo sem ninguém saber.
    console.warn(
      'aviso: LIVEKIT_CHAVE e LIVEKIT_SEGREDO (32+ caracteres) andam juntas — servidor de mídia desligado.',
    );
    return null;
  }
  const interno = (env.LIVEKIT_INTERNO?.trim() || 'http://127.0.0.1:7880').replace(/\/+$/, '');
  return { chave, segredo, interno };
}

const b64 = (texto) => Buffer.from(texto).toString('base64url');
const hmac = (segredo, dados) =>
  crypto.createHmac('sha256', segredo).update(dados).digest('base64url');

/** O JWT de entrada. Quem publica não assiste, e quem assiste não publica. */
export function permissao(lk, { sala, identidade, publica }) {
  const agora = Math.floor(Date.now() / 1000);
  const corpo = {
    iss: lk.chave,
    sub: identidade,
    nbf: agora - FOLGA_RELOGIO,
    exp: agora + SEGUNDOS_PERMISSAO,
    video: {
      room: sala,
      roomJoin: true,
      canSubscribe: !publica,
      canPublish: publica,
      canPublishData: false,
      canPublishSources: publica ? ['screen_share', 'screen_share_audio'] : [],
      canUpdateOwnMetadata: false,
    },
  };
  const dados = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify(corpo))}`;
  return `${dados}.${hmac(lk.segredo, dados)}`;
}

/** A permissão do endereço é nossa e ainda vale? */
function assinada(lk, url) {
  const tokens = url.searchParams.getAll('access_token');
  // Duas no mesmo pedido: o LiveKit leria uma, e aqui se teria conferido a outra.
  if (tokens.length !== 1) return false;
  const [cabecalho, corpo, assinatura, ...resto] = tokens[0].split('.');
  if (!assinatura || resto.length) return false;
  const certa = Buffer.from(hmac(lk.segredo, `${cabecalho}.${corpo}`));
  const veio = Buffer.from(assinatura);
  if (certa.length !== veio.length || !crypto.timingSafeEqual(certa, veio)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(corpo, 'base64url').toString());
    return exp + FOLGA_RELOGIO > Date.now() / 1000;
  } catch {
    return false;
  }
}

const recusar = (socket, texto) => {
  socket.write(`HTTP/1.1 ${texto}\r\n\r\n`);
  socket.destroy();
};

/**
 * Atende o upgrade da sinalização. Devolve false quando o caminho não é daqui.
 */
export function atenderUpgrade(lk, wss, req, socket, head, url, pathname) {
  if (!lk || !CAMINHOS.has(pathname)) return false;
  if (req.url.length > MAX_ENDERECO) recusar(socket, '414 URI Too Long');
  else if (!assinada(lk, url)) recusar(socket, '401 Unauthorized');
  else {
    wss.handleUpgrade(req, socket, head, (ws) =>
      repassar(lk, ws, pathname.slice('/sfu'.length) + url.search),
    );
  }
  return true;
}

/** Códigos que o `ws` aceita mandar; 1005 e 1006, por exemplo, são só de leitura. */
const codigoValido = (c) =>
  (c >= 1000 && c <= 1014 && ![1004, 1005, 1006].includes(c)) || (c >= 3000 && c <= 4999);

function repassar(lk, site, destino) {
  const midia = new WebSocket(lk.interno.replace(/^http/, 'ws') + destino, {
    perMessageDeflate: false,
    handshakeTimeout: 10_000,
    maxPayload: 4 * 1024 * 1024,
  });
  let guardadas = [];
  let bytes = 0;
  let acabou = false;

  const encerrar = (codigo) => {
    if (acabou) return;
    acabou = true;
    guardadas = [];
    const c = codigoValido(codigo) ? codigo : 1011;
    if (site.readyState <= WebSocket.OPEN) site.close(c);
    if (midia.readyState === WebSocket.OPEN) midia.close(1000);
    else if (midia.readyState === WebSocket.CONNECTING) midia.terminate();
  };

  site.on('message', (dados, binary) => {
    if (acabou) return;
    if (midia.readyState === WebSocket.OPEN) return midia.send(dados, { binary });
    bytes += dados.length;
    if (bytes > MAX_GUARDADO) return encerrar(1009);
    guardadas.push([dados, binary]);
  });
  site.on('close', () => encerrar(1000));
  site.on('error', () => encerrar(1011));

  midia.on('open', () => {
    for (const [dados, binary] of guardadas) midia.send(dados, { binary });
    guardadas = [];
  });
  midia.on('message', (dados, binary) => {
    if (!acabou && site.readyState === WebSocket.OPEN) site.send(dados, { binary });
  });
  midia.on('close', (codigo) => encerrar(codigo));
  midia.on('error', (err) => {
    if (!acabou) console.warn('[sfu] sinalização falhou:', err.message);
    encerrar(1011);
  });
}

/** Rotas HTTP: por que uma conexão falhou, que o livekit-client pergunta sozinho. */
export function rotas(app, lk) {
  app.get(/^\/sfu\//, async (req, res) => {
    const url = new URL(req.originalUrl, 'http://localhost');
    const caminho = url.pathname.replace(/^\/\.proxy/, '');
    if (!lk || !VALIDACAO.has(caminho)) return res.status(404).end();
    if (!assinada(lk, url)) return res.status(401).end();
    try {
      const r = await fetch(lk.interno + caminho.slice('/sfu'.length) + url.search, {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      res
        .status(r.status)
        .type('text/plain')
        .send((await r.text()).slice(0, 4096));
    } catch {
      res.status(502).end();
    }
  });
}
