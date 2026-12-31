/**
 * Camada WebRTC: o vídeo sai do transmissor direto para quem assiste.
 *
 * O relay por WebSocket continua existindo e continua sendo o caminho padrão —
 * este módulo é o atalho. A diferença que importa não é "P2P é mais curto": é
 * que o WebSocket anda sobre TCP, e TCP não tem como descartar um quadro
 * atrasado. Quando a rede aperta, o socket enfileira; a imagem não fica pior,
 * ela fica no passado, e o que se vê é a transmissão andando aos saltos. O
 * WebRTC roda sobre SRTP/UDP, abaixa o bitrate sozinho quando detecta perda e
 * repõe pacote perdido com NACK — degrada a qualidade em vez do tempo.
 *
 * Nada aqui é obrigatório. Se a negociação não fechar (NAT simétrico sem TURN,
 * sandbox que bloqueia, rede corporativa), quem assiste simplesmente continua
 * no relay. É por isso que o WebCodecs não foi removido: ele é o piso.
 */

// STUN público do Google como piso: descobre o endereço externo e resolve a
// maioria dos NATs domésticos. Não cobre NAT simétrico — para esses só TURN
// resolve, e é o servidor quem diz se existe um (veja `/api/ice`).
const ICE_PADRAO = [{ urls: 'stun:stun.l.google.com:19302' }];

let icePromise = null;

/**
 * Servidores ICE, buscados uma vez e reaproveitados.
 *
 * Vem do servidor porque credencial de TURN é temporária e não pode ser
 * embutida no bundle. Falha de rede aqui não é motivo para desistir do WebRTC:
 * cai no STUN público, que já atende quem está atrás de NAT comum.
 */
export function iceServers(base = '') {
  icePromise ??= fetch(`${base}/api/ice`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => (Array.isArray(j?.iceServers) && j.iceServers.length ? j.iceServers : ICE_PADRAO))
    .catch(() => ICE_PADRAO);
  return icePromise;
}

/**
 * Tempo máximo esperando a conexão fechar antes de desistir e ficar no relay.
 *
 * Oito segundos é folgado de propósito: em rede boa fecha em menos de um, e o
 * custo de esperar é zero — quem assiste já está vendo pelo relay o tempo
 * todo. Curto demais desistiria de conexões que só estavam lentas.
 */
export const PRAZO_CONEXAO_MS = 8000;

/** Estados dos quais não se volta: aqui a tentativa acabou. */
export const MORTO = new Set(['failed', 'closed', 'disconnected']);

export function suportaWebRTC() {
  return typeof RTCPeerConnection === 'function';
}

/**
 * Cria a conexão e liga os avisos. Quem chama decide o que fazer com eles —
 * este módulo não conhece nem sala, nem slot, nem sinalização.
 */
export function criarPeer({ ice, onIce, onEstado, onTrack }) {
  const pc = new RTCPeerConnection({
    iceServers: ice ?? ICE_PADRAO,
    // Junta áudio e vídeo num transporte só. Sem isso são duas negociações de
    // ICE para a mesma conexão, e o dobro de tempo até o primeiro quadro.
    bundlePolicy: 'max-bundle',
  });

  pc.addEventListener('icecandidate', (e) => {
    // O candidato nulo é o fim da lista, não um candidato — repassá-lo faria o
    // outro lado tentar addIceCandidate(null) e lançar.
    if (e.candidate) onIce?.(e.candidate.toJSON());
  });

  const estado = () => onEstado?.(pc.connectionState);
  pc.addEventListener('connectionstatechange', estado);
  // Nem todo navegador emite connectionstatechange em falha de ICE; o estado do
  // ICE chega antes e é o que denuncia a negociação que não vai fechar.
  pc.addEventListener('iceconnectionstatechange', () => {
    if (pc.iceConnectionState === 'failed') onEstado?.('failed');
  });

  if (onTrack) pc.addEventListener('track', (e) => onTrack(e));

  return pc;
}

/**
 * O que codifica melhor, do melhor ao pior, com o nome que cada um tem no SDP.
 *
 * Sem dizer nada, o Chrome oferece VP8 primeiro — e VP8 em 1080p roda na CPU de
 * todo mundo. Medido em cena de jogo, a 2,5 Mbps: 15 quadros por segundo dos 30
 * pedidos, e uma imagem em blocos. H.265 pela GPU entrega os 30.
 */
const CODECS_RTC = [
  { mime: 'video/AV1' },
  { mime: 'video/H265' },
  // Só o perfil High tem encoder por hardware garantido; o Baseline cai no
  // OpenH264, que é o pior da lista.
  {
    mime: 'video/H264',
    fmtp: 'profile-level-id=64',
    tipo: 'video/H264;profile-level-id=640033;packetization-mode=1',
  },
];

/** Esta máquina codifica isto na placa de vídeo, neste tamanho e nesta taxa? */
async function porHardware({ mime, tipo }, { width, height, fps, bitrate }) {
  try {
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: { contentType: tipo ?? mime, width, height, framerate: fps, bitrate },
    });
    return info.supported && info.powerEfficient;
  } catch {
    return false;
  }
}

/**
 * O codec para uma imagem só, que serve a todos: o melhor que a placa codifica
 * entre os que todo mundo toca. `aceitos` vem do servidor (ver `codecs`).
 */
export async function melhorCodec(aceitos, alvo) {
  const [av1, h265] = CODECS_RTC;
  if (aceitos.has('av1') && (await porHardware(av1, alvo))) return 'av1';
  if (aceitos.has('hevc') && (await porHardware(h265, alvo))) return 'h265';
  return 'h264';
}

/**
 * Põe na frente da oferta o que esta máquina codifica por hardware.
 *
 * Só hardware: AV1 por software bate todos eles na imagem e gasta 20 ms de CPU
 * por quadro, que é CPU tirada do jogo que está sendo transmitido. Sem hardware
 * nenhum, VP9 — mesmo custo do VP8, imagem melhor e quase o dobro dos quadros.
 *
 * É ordem, não exigência: quem assiste responde com o primeiro da lista que
 * souber decodificar, e por isso nada é removido.
 */
export async function preferirCodecs(transceiver, alvo = {}) {
  const todos = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs;
  if (!todos?.length || !transceiver?.setCodecPreferences) return;

  const bons = [];
  for (const c of CODECS_RTC) if (await porHardware(c, alvo)) bons.push(c);
  bons.push({ mime: 'video/VP9', fmtp: 'profile-id=0' });

  const posto = (codec) => {
    const i = bons.findIndex(
      (b) =>
        b.mime.toLowerCase() === codec.mimeType.toLowerCase() &&
        (!b.fmtp || (codec.sdpFmtpLine ?? '').includes(b.fmtp)),
    );
    return i < 0 ? bons.length : i;
  };

  try {
    // O sort é estável: quem não está na lista mantém a ordem do navegador.
    transceiver.setCodecPreferences([...todos].sort((a, b) => posto(a) - posto(b)));
  } catch (err) {
    console.warn('[rtc] ordem de codecs recusada:', err.message);
  }
}

/**
 * Pede ao estimador de banda que comece perto do alvo.
 *
 * O WebRTC parte de 300 kbps e sobe tateando: são segundos de imagem borrada a
 * cada pessoa que entra. É só o ponto de partida — se a rede não der, ele desce
 * como sempre. Meio alvo, para uma conexão apertada não começar por um engasgo.
 */
export function comPartida(sdp, bitrate) {
  if (!sdp?.sdp || !bitrate) return sdp;
  const kbps = Math.round(bitrate / 2000);
  // Só nas linhas do vídeo: no Opus o parâmetro não quer dizer nada.
  const partes = sdp.sdp.split(/(?=^m=)/m).map((secao) => {
    if (!secao.startsWith('m=video')) return secao;
    const pt = /^m=video \S+ \S+ (\d+)/.exec(secao)?.[1];
    if (!pt) return secao;
    const extra = `x-google-start-bitrate=${kbps}`;
    const linha = new RegExp(`^(a=fmtp:${pt} [^\\r\\n]*)`, 'm');
    if (linha.test(secao)) return secao.replace(linha, `$1;${extra}`);
    return secao.replace(
      new RegExp(`^(a=rtpmap:${pt} [^\\r\\n]*)(\\r?\\n)`, 'm'),
      `$1$2a=fmtp:${pt} ${extra}$2`,
    );
  });
  return { type: sdp.type, sdp: partes.join('') };
}

/**
 * Pede o som em estéreo. Vale na resposta de quem recebe.
 *
 * Sem isto o Chrome junta os dois canais num só, e o jogo perde a direção de cada
 * som: é o padrão dele para voz, que é para o que o WebRTC foi feito.
 */
export function comEstereo(sdp) {
  const pt = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(sdp?.sdp ?? '')?.[1];
  if (!pt) return sdp;
  return {
    type: sdp.type,
    sdp: sdp.sdp.replace(
      new RegExp(`^(a=fmtp:${pt} [^\\r\\n]*)`, 'm'),
      '$1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000',
    ),
  };
}

/**
 * Ajusta como o encoder do WebRTC deve ceder quando a banda não dá.
 *
 * `maintain-resolution` para tela porque texto ilegível é pior que texto que
 * anda a 10 quadros — reduzir a resolução de um terminal apaga a informação.
 * Câmera é o oposto: ninguém lê um rosto, e movimento picado incomoda mais que
 * a imagem mais macia, então lá vale manter o framerate.
 *
 * O teto de bitrate é o mesmo que a pessoa escolheu para o relay: sem ele o
 * WebRTC parte de um chute conservador e leva dezenas de segundos subindo.
 */
export async function ajustarEnvio(pc, { bitrate, fonte = 'tela', fps, escala } = {}) {
  for (const sender of pc.getSenders()) {
    if (!sender.track) continue;
    const params = sender.getParameters();
    params.encodings ??= [{}];
    if (!params.encodings.length) params.encodings.push({});

    if (sender.track.kind === 'video') {
      params.degradationPreference =
        fonte === 'camera' ? 'maintain-framerate' : 'maintain-resolution';
      for (const enc of params.encodings) {
        if (bitrate) enc.maxBitrate = bitrate;
        if (fps) enc.maxFramerate = fps;
        if (escala) enc.scaleResolutionDownBy = escala;
      }
    }

    try {
      await sender.setParameters(params);
    } catch {
      // Navegador que não aceita o ajuste transmite com o padrão dele. É pior,
      // não é quebrado — e não há nada a fazer além de seguir.
    }
  }
}

/**
 * Descrição curta do que está acontecendo com a conexão, para o diagnóstico.
 *
 * Só o que dá para agir: o ida-e-volta, e se o caminho passa por TURN — que
 * funciona, mas gasta banda do servidor. O resto do `getStats` é ruído.
 */
export async function resumoPeer(pc) {
  let rtt = null;
  let relay = false;

  try {
    const stats = await pc.getStats();
    const porId = new Map();
    for (const s of stats.values()) porId.set(s.id, s);

    for (const s of stats.values()) {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated !== false) {
        if (typeof s.currentRoundTripTime === 'number')
          rtt = Math.round(s.currentRoundTripTime * 1000);
        const local = porId.get(s.localCandidateId);
        if (local?.candidateType === 'relay') relay = true;
      }
    }
  } catch {
    // getStats falha em navegador antigo; o diagnóstico some, a conexão não.
  }

  return { rtt, relay };
}

/**
 * Quanto o som está atrasado em relação à imagem, em ms. Negativo é adiantado.
 *
 * O navegador informa, para cada faixa, a hora de captura do que está saindo
 * agora, as duas no relógio de quem transmite: a diferença é o descompasso.
 * Null quando não dá para medir — sem som, ou navegador que não informa.
 */
export async function desvioDoPeer(pc) {
  const saindo = {};
  try {
    for (const s of (await pc.getStats()).values()) {
      if (s.type === 'inbound-rtp' && s.estimatedPlayoutTimestamp)
        saindo[s.kind] = s.estimatedPlayoutTimestamp;
    }
  } catch {
    return null;
  }
  if (!saindo.audio || !saindo.video) return null;
  return Math.round(saindo.video - saindo.audio);
}
