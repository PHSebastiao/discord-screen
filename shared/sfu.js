import { comPartida, melhorCodec } from './rtc.js';

/**
 * As duas pontas da conversa com o servidor de mídia (veja server/sfu.js).
 *
 * O `livekit-client` chega de fora, por `import()`: ele é maior que o resto do
 * programa inteiro, e quem está num servidor sem LiveKit nunca o baixa.
 */

/** A camada de baixo: metade da altura, para quem assiste com a internet fraca. */
const FRACAO_LEVE = 0.3;
const PISO_LEVE = 400_000;

/** De quanto em quanto se olha se a publicação anda, e quantas ruins bastam. */
const VIGIA_MS = 2000;
const RUINS_ATE_DESISTIR = 5;

/**
 * Abaixo disto a imagem não é uma transmissão ruim, é um slide borrado.
 *
 * Acontece de a conexão estar de pé, sem perder um pacote, e a estimativa de banda
 * do Chrome desabar mesmo assim. Nada cai, então ninguém voltaria sozinho para o
 * relay, que na mesma hora estaria passando a imagem inteira.
 */
const pisoDeBanda = (bitrate) => Math.min(300_000, bitrate / 4);

/**
 * Insistir por poucos segundos, e não pelo meio minuto que é o padrão dele.
 *
 * Lá não há para onde ir. Aqui há o relay, e cada segundo de insistência é um
 * segundo de imagem parada para quem assiste.
 */
const PRAZO_VOLTAR_MS = 5000;
const reconnectPolicy = {
  nextRetryDelayInMs: ({ elapsedMs, retryCount }) =>
    elapsedMs > PRAZO_VOLTAR_MS ? null : Math.min(300 * 2 ** retryCount, 1500),
};

const taxaLeve = (bitrate) => Math.max(PISO_LEVE, Math.round(bitrate * FRACAO_LEVE));

/** Endereço da sinalização, na mesma origem. O livekit-client acrescenta o resto. */
export const enderecoSfu = (base = '') =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/sfu`;

/**
 * Publica a tela uma vez, para quantos forem assistir.
 *
 * Sai em duas camadas: a escolhida e uma leve. Sem a leve, quem tem internet
 * fraca só poderia travar — aqui o encoder é um só, e baixar a qualidade por causa
 * de um baixaria a de todos. O `dynacast` desliga a que ninguém está usando.
 */
export async function publicarNoSfu({
  lk,
  url,
  token,
  video,
  audio,
  bitrate,
  fps,
  fonte,
  aceitos,
  onFim,
}) {
  // Por padrão ele narra cada passo no console, com o endereço junto.
  lk.setLogLevel?.('warn');
  const sala = new lk.Room({
    dynacast: true,
    adaptiveStream: false,
    disconnectOnPageLeave: true,
    reconnectPolicy,
    // As faixas são do broadcaster, que as usa também no relay.
    stopLocalTrackOnUnpublish: false,
  });
  let pubVideo = null;
  let pubAudio = null;
  let codec = null;
  let saindo = false;
  // Antes disto, o que der errado sai por exceção, e não por `onFim`.
  let pronta = false;
  // Uma troca por vez: duas publicações da mesma faixa brigariam pela conexão.
  let vez = Promise.resolve();
  const naVez = (fn) => {
    const p = vez.then(() => (saindo ? undefined : fn()));
    vez = p.catch((err) => console.warn('[sfu]', err.message));
    return p;
  };

  sala.on(lk.RoomEvent.Disconnected, () => {
    if (saindo || !pronta) return;
    sair();
    onFim?.('a conexão caiu');
  });
  comecarNoAlvo(lk, sala, () => bitrate);

  const escolher = () => {
    const { width = 1920, height = 1080 } = video.getSettings();
    return melhorCodec(aceitos, { width, height, fps, bitrate });
  };

  async function publicarVideo() {
    codec = await escolher();
    const { width = 1920, height = 1080 } = video.getSettings();
    const par = (n) => Math.max(2, 2 * Math.round(n / 4));
    pubVideo = await sala.localParticipant.publishTrack(video, {
      source: lk.Track.Source.ScreenShare,
      name: 'tela',
      stream: 'transmissao',
      videoCodec: codec,
      // Todos os que assistem tocam este codec: foi com eles que ele foi escolhido.
      backupCodec: false,
      simulcast: true,
      screenShareEncoding: { maxBitrate: bitrate, maxFramerate: fps, priority: 'high' },
      screenShareSimulcastLayers: [
        new lk.VideoPreset(par(width), par(height), taxaLeve(bitrate), Math.min(fps, 30)),
      ],
      degradationPreference: fonte === 'camera' ? 'maintain-framerate' : 'maintain-resolution',
    });
  }

  async function publicarAudio(faixa) {
    if (pubAudio?.track) await sala.localParticipant.unpublishTrack(pubAudio.track, false);
    pubAudio = null;
    if (!faixa) return;
    pubAudio = await sala.localParticipant.publishTrack(faixa, {
      source: lk.Track.Source.ScreenShareAudio,
      name: 'som',
      stream: 'transmissao',
      audioPreset: { maxBitrate: 128_000, priority: 'high' },
      // DTX corta o silêncio, e em som de jogo o silêncio faz parte.
      dtx: false,
      red: true,
      forceStereo: true,
    });
  }

  let ruins = 0;
  const vigia = setInterval(async () => {
    const stats = await sala.engine?.pcManager?.publisher?.getStats?.().catch(() => null);
    let banda = null;
    for (const s of stats?.values() ?? []) {
      if (s.type === 'candidate-pair' && s.nominated && s.availableOutgoingBitrate) {
        banda = Math.max(banda ?? 0, s.availableOutgoingBitrate);
      }
    }
    if (banda === null) return;
    ruins = banda < pisoDeBanda(bitrate) ? ruins + 1 : 0;
    if (ruins < RUINS_ATE_DESISTIR || saindo || !pronta) return;
    sair();
    onFim?.(`só passam ${Math.round(banda / 1000)} kbps`);
  }, VIGIA_MS);

  function sair() {
    saindo = true;
    clearInterval(vigia);
    sala.disconnect(false).catch(() => {});
  }

  try {
    await sala.connect(url, token, { autoSubscribe: false });
    await publicarVideo();
    if (audio) await publicarAudio(audio);
    pronta = true;
  } catch (err) {
    sair();
    throw err;
  }

  return {
    sair,
    codec: () => codec,
    sender: () => pubVideo?.videoTrack?.sender ?? null,
    trocarSom: (faixa) => naVez(() => publicarAudio(faixa)),
    trocarVideo: (faixa) =>
      naVez(async () => {
        video = faixa;
        await pubVideo?.videoTrack?.replaceTrack(faixa, true);
      }),
    /** Mudou quem assiste: publica de novo só se o melhor codec de todos mudou. */
    trocarCodecs: (lista) =>
      naVez(async () => {
        aceitos = lista;
        if ((await escolher()) === codec) return;
        if (pubVideo?.track) await sala.localParticipant.unpublishTrack(pubVideo.track, false);
        await publicarVideo();
      }),
    ajustar: (novo) =>
      naVez(async () => {
        ({ bitrate, fps } = novo);
        const sender = pubVideo?.videoTrack?.sender;
        if (!sender) return;
        const params = sender.getParameters();
        const cheia = Math.min(...params.encodings.map((e) => e.scaleResolutionDownBy ?? 1));
        for (const enc of params.encodings) {
          const leve = (enc.scaleResolutionDownBy ?? 1) > cheia;
          enc.maxBitrate = leve ? taxaLeve(bitrate) : bitrate;
          enc.maxFramerate = leve ? Math.min(fps, 30) : fps;
        }
        await sender.setParameters(params);
      }),
  };
}

/**
 * A imagem já começa perto do alvo, em vez de subir de 300 kbps aos poucos.
 *
 * O pedido entra na resposta do servidor, que é onde o Chrome lê, e o
 * livekit-client não a mostra: por isso o encaixe por dentro dele. Se uma versão
 * nova mudar isso, a transmissão só começa mais devagar.
 */
function comecarNoAlvo(lk, sala, bitrate) {
  const feitos = new WeakSet();
  sala.localParticipant.on(lk.ParticipantEvent.LocalSenderCreated, () => {
    const pc = sala.engine?.pcManager?.publisher?.pc;
    if (!(pc instanceof RTCPeerConnection) || feitos.has(pc)) return;
    feitos.add(pc);
    const aplicar = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = (sdp) =>
      sdp?.type === 'answer'
        ? aplicar(comPartida(sdp, bitrate())).catch(() => aplicar(sdp))
        : aplicar(sdp);
  });
}

/**
 * Assiste pelo servidor de mídia.
 *
 * Devolve algo com `close` e `getStats`, que é tudo o que a tela de quem assiste
 * usa de uma conexão: para ela, a direta e esta são a mesma coisa.
 */
export async function assistirNoSfu({ lk, url, token, onStream, onFim }) {
  // Por padrão ele narra cada passo no console, com o endereço junto.
  lk.setLogLevel?.('warn');
  const sala = new lk.Room({
    adaptiveStream: false,
    dynacast: false,
    disconnectOnPageLeave: true,
    reconnectPolicy,
  });
  const faixas = new Map(); // kind -> RemoteTrack
  let saindo = false;

  // Trocar de codec tira a faixa e põe outra: o stream é remontado inteiro, que é
  // o único jeito de o <video> não ficar preso à que acabou.
  const montar = () => {
    if (!faixas.has('video')) return;
    onStream(new MediaStream([...faixas.values()].map((f) => f.mediaStreamTrack)));
  };
  sala.on(lk.RoomEvent.TrackSubscribed, (faixa) => {
    faixas.set(faixa.kind, faixa);
    montar();
  });
  sala.on(lk.RoomEvent.TrackUnsubscribed, (faixa) => {
    if (faixas.get(faixa.kind) !== faixa) return;
    faixas.delete(faixa.kind);
    montar();
  });
  const fim = () => {
    if (!saindo) onFim();
  };
  sala.on(lk.RoomEvent.Disconnected, fim);
  // Saiu quem transmite: não há mais o que ver, mesmo com a sala de pé.
  sala.on(lk.RoomEvent.ParticipantDisconnected, (p) => {
    if (p.identity === 'transmissor') fim();
  });

  const conexao = {
    sfu: true,
    close() {
      saindo = true;
      sala.disconnect().catch(() => {});
    },
    async getStats() {
      const junto = new Map();
      for (const f of faixas.values()) {
        for (const [id, s] of (await f.receiver?.getStats()) ?? []) junto.set(id, s);
      }
      return junto;
    },
  };

  try {
    await sala.connect(url, token);
  } catch (err) {
    conexao.close();
    throw err;
  }
  return conexao;
}
