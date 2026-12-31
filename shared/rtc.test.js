/**
 * A camada WebRTC, com dublês no lugar do navegador.
 *
 * Nada disto existe fora de um navegador de verdade, e o que este módulo faz
 * não é negociar — é ligar os fios certos e traduzir o que o RTCPeerConnection
 * conta. Os dublês daqui imitam o contrato dessa API, que é o que o módulo
 * realmente depende: quais eventos ele escuta, o que ele repassa, e o que ele
 * decide quando a resposta não vem.
 *
 * O que se prova aqui é sobretudo a rede de segurança: candidato nulo que não
 * pode ser repassado, ICE que falha sem emitir mudança de estado, navegador
 * que recusa o ajuste de bitrate, `getStats` que lança. Nenhuma dessas
 * situações quebra a transmissão hoje — e é justamente por isso que uma
 * regressão nelas passaria despercebida.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ajustarEnvio,
  criarPeer,
  MORTO,
  PRAZO_CONEXAO_MS,
  desvioDoPeer,
  resumoPeer,
  preferirCodecs,
  comEstereo,
  comPartida,
} from './rtc.js';

const STUN = 'stun:stun.l.google.com:19302';

/** Um RTCPeerConnection de mentira: guarda os ouvintes para o teste disparar. */
class PeerFalso {
  constructor(config) {
    this.config = config;
    this.ouvintes = new Map();
    this.senders = [];
    this.estatisticas = new Map();
    PeerFalso.criados.push(this);
  }
  addEventListener(nome, fn) {
    this.ouvintes.set(nome, fn);
  }
  disparar(nome, evento) {
    this.ouvintes.get(nome)?.(evento);
  }
  getSenders() {
    return this.senders;
  }
  async getStats() {
    return this.estatisticas;
  }
}
PeerFalso.criados = [];

/** Um sender no formato que `ajustarEnvio` espera. */
function sender(kind, { encodings, recusa = false } = {}) {
  return {
    track: kind ? { kind } : null,
    parametros: { encodings },
    aplicados: [],
    getParameters() {
      return this.parametros;
    },
    async setParameters(p) {
      if (recusa) throw new Error('nao suportado');
      this.aplicados.push(p);
    },
  };
}

beforeEach(() => {
  PeerFalso.criados = [];
  vi.stubGlobal('RTCPeerConnection', PeerFalso);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('iceServers', () => {
  /**
   * O módulo guarda a lista numa promessa de módulo, para buscá-la uma vez por
   * sessão. Isso obriga a reimportar a cada caso — sem isso o primeiro teste
   * decidiria o resultado dos outros.
   */
  async function comFetch(implementacao) {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(implementacao));
    const { iceServers } = await import('./rtc.js');
    return iceServers;
  }

  it('usa a lista que o servidor mandou', async () => {
    const iceServers = await comFetch(async () => ({
      ok: true,
      json: async () => ({ iceServers: [{ urls: 'turn:exemplo.test', username: 'u' }] }),
    }));

    expect(await iceServers()).toEqual([{ urls: 'turn:exemplo.test', username: 'u' }]);
  });

  it('busca uma vez só, por mais que perguntem', async () => {
    const iceServers = await comFetch(async () => ({
      ok: true,
      json: async () => ({ iceServers: [{ urls: STUN }] }),
    }));

    await Promise.all([iceServers(), iceServers(), iceServers()]);

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('respeita o prefixo do proxy da Activity', async () => {
    const iceServers = await comFetch(async () => ({ ok: true, json: async () => ({}) }));

    await iceServers('/.proxy');

    expect(globalThis.fetch).toHaveBeenCalledWith('/.proxy/api/ice');
  });

  it('cai no STUN público quando a rede falha', async () => {
    // Ficar sem lista não pode significar ficar sem conexão direta: o STUN
    // público sozinho já resolve a maioria das casas.
    const iceServers = await comFetch(async () => {
      throw new Error('sem rede');
    });

    expect(await iceServers()).toEqual([{ urls: STUN }]);
  });

  it('cai no STUN público quando o servidor recusa', async () => {
    const iceServers = await comFetch(async () => ({ ok: false }));

    expect(await iceServers()).toEqual([{ urls: STUN }]);
  });

  it('cai no STUN público quando a lista vem vazia', async () => {
    const iceServers = await comFetch(async () => ({
      ok: true,
      json: async () => ({ iceServers: [] }),
    }));

    expect(await iceServers()).toEqual([{ urls: STUN }]);
  });
});

describe('criarPeer', () => {
  it('junta áudio e vídeo num transporte só', async () => {
    // Sem isto são duas negociações de ICE para a mesma conexão, e o dobro de
    // tempo até o primeiro quadro.
    criarPeer({ ice: [{ urls: STUN }] });

    expect(PeerFalso.criados[0].config).toMatchObject({ bundlePolicy: 'max-bundle' });
  });

  it('repassa o candidato já convertido', async () => {
    const onIce = vi.fn();
    const pc = criarPeer({ ice: [], onIce });

    pc.disparar('icecandidate', { candidate: { toJSON: () => ({ candidate: 'a=1' }) } });

    expect(onIce).toHaveBeenCalledWith({ candidate: 'a=1' });
  });

  it('não repassa o candidato nulo, que é o fim da lista', async () => {
    // Repassá-lo faria o outro lado chamar addIceCandidate(null) e lançar.
    const onIce = vi.fn();
    const pc = criarPeer({ ice: [], onIce });

    pc.disparar('icecandidate', { candidate: null });

    expect(onIce).not.toHaveBeenCalled();
  });

  it('avisa a mudança de estado da conexão', async () => {
    const onEstado = vi.fn();
    const pc = criarPeer({ ice: [], onEstado });
    pc.connectionState = 'connected';

    pc.disparar('connectionstatechange');

    expect(onEstado).toHaveBeenCalledWith('connected');
  });

  it('trata a falha de ICE como falha, mesmo sem mudança de conexão', async () => {
    // Nem todo navegador emite connectionstatechange quando o ICE desiste; sem
    // isto a tentativa ficaria pendurada até o prazo estourar.
    const onEstado = vi.fn();
    const pc = criarPeer({ ice: [], onEstado });
    pc.iceConnectionState = 'failed';

    pc.disparar('iceconnectionstatechange');

    expect(onEstado).toHaveBeenCalledWith('failed');
  });

  it('ignora estado de ICE que não é falha', async () => {
    const onEstado = vi.fn();
    const pc = criarPeer({ ice: [], onEstado });
    pc.iceConnectionState = 'checking';

    pc.disparar('iceconnectionstatechange');

    expect(onEstado).not.toHaveBeenCalled();
  });

  it('só escuta faixas quando alguém quer recebê-las', async () => {
    expect(criarPeer({ ice: [] }).ouvintes.has('track')).toBe(false);
    expect(criarPeer({ ice: [], onTrack: vi.fn() }).ouvintes.has('track')).toBe(true);
  });

  it('reconhece os estados dos quais não se volta', async () => {
    expect([...MORTO]).toEqual(expect.arrayContaining(['failed', 'closed', 'disconnected']));
    expect(MORTO.has('connected')).toBe(false);
    expect(PRAZO_CONEXAO_MS).toBeGreaterThan(0);
  });
});

describe('ajustarEnvio', () => {
  it('põe teto de bitrate e de taxa na faixa de vídeo', async () => {
    // Sem o teto o WebRTC parte de um chute conservador e leva dezenas de
    // segundos subindo até a qualidade que a pessoa já escolheu.
    const video = sender('video', { encodings: [{}] });
    const pc = criarPeer({ ice: [] });
    pc.senders = [video];

    await ajustarEnvio(pc, { bitrate: 2_500_000, fps: 30 });

    expect(video.aplicados[0].encodings[0]).toMatchObject({
      maxBitrate: 2_500_000,
      maxFramerate: 30,
    });
  });

  it('mantém a resolução na tela, porque texto ilegível é pior que texto lento', async () => {
    const video = sender('video', { encodings: [{}] });
    const pc = criarPeer({ ice: [] });
    pc.senders = [video];

    await ajustarEnvio(pc, { bitrate: 1, fonte: 'tela' });

    expect(video.aplicados[0].degradationPreference).toBe('maintain-resolution');
  });

  it('mantém a taxa na câmera, porque ninguém lê um rosto', async () => {
    const video = sender('video', { encodings: [{}] });
    const pc = criarPeer({ ice: [] });
    pc.senders = [video];

    await ajustarEnvio(pc, { bitrate: 1, fonte: 'camera' });

    expect(video.aplicados[0].degradationPreference).toBe('maintain-framerate');
  });

  it('cria a lista de encodings quando o navegador não trouxe nenhuma', async () => {
    const semLista = sender('video', { encodings: undefined });
    const vazia = sender('video', { encodings: [] });
    const pc = criarPeer({ ice: [] });
    pc.senders = [semLista, vazia];

    await ajustarEnvio(pc, { bitrate: 900 });

    expect(semLista.aplicados[0].encodings[0].maxBitrate).toBe(900);
    expect(vazia.aplicados[0].encodings[0].maxBitrate).toBe(900);
  });

  it('não mexe no teto da faixa de som', async () => {
    const audio = sender('audio', { encodings: [{}] });
    const pc = criarPeer({ ice: [] });
    pc.senders = [audio];

    await ajustarEnvio(pc, { bitrate: 2_500_000 });

    expect(audio.aplicados[0].encodings[0]).not.toHaveProperty('maxBitrate');
    expect(audio.aplicados[0]).not.toHaveProperty('degradationPreference');
  });

  it('ignora o sender sem faixa', async () => {
    const orfao = sender(null);
    const pc = criarPeer({ ice: [] });
    pc.senders = [orfao];

    await ajustarEnvio(pc, { bitrate: 1 });

    expect(orfao.aplicados).toHaveLength(0);
  });

  it('segue transmitindo quando o navegador recusa o ajuste', async () => {
    // Transmitir com o padrão do navegador é pior; não é quebrado.
    const teimoso = sender('video', { encodings: [{}], recusa: true });
    const pc = criarPeer({ ice: [] });
    pc.senders = [teimoso];

    await expect(ajustarEnvio(pc, { bitrate: 1 })).resolves.toBeUndefined();
  });
});

describe('resumoPeer', () => {
  const par = (extra = {}) => ({
    id: 'par',
    type: 'candidate-pair',
    state: 'succeeded',
    localCandidateId: 'local',
    currentRoundTripTime: 0.042,
    ...extra,
  });

  function comEstatisticas(entradas) {
    const pc = criarPeer({ ice: [] });
    pc.estatisticas = new Map(entradas.map((e) => [e.id, e]));
    return pc;
  }

  it('traduz o ida-e-volta para milissegundos', async () => {
    const pc = comEstatisticas([
      par(),
      { id: 'local', type: 'local-candidate', candidateType: 'srflx' },
    ]);

    expect(await resumoPeer(pc)).toMatchObject({ rtt: 42, relay: false });
  });

  it('acusa quando a conexão está passando por TURN', async () => {
    // TURN encaminha o vídeo de verdade: é banda paga por alguém, e quem olha
    // o diagnóstico precisa saber que está nesse caminho.
    const pc = comEstatisticas([
      par(),
      { id: 'local', type: 'local-candidate', candidateType: 'relay' },
    ]);

    expect(await resumoPeer(pc)).toMatchObject({ relay: true });
  });

  it('ignora o par que não foi escolhido', async () => {
    const pc = comEstatisticas([par({ id: 'a', state: 'failed' })]);

    expect(await resumoPeer(pc)).toMatchObject({ rtt: null, relay: false });
  });

  it('devolve só o que dá para agir: ida-e-volta e se passa por TURN', async () => {
    // Sem taxa de chegada de proposito. Ela existiu aqui por um tempo, lendo
    // `bytesReceived` — que e um acumulado desde o inicio, nao uma taxa. Um
    // numero com nome de velocidade e valor de total engana quem le o painel
    // mais do que a ausencia dele.
    const pc = comEstatisticas([
      par(),
      { id: 'local', type: 'local-candidate', candidateType: 'srflx' },
      { id: 'in', type: 'inbound-rtp', kind: 'video', bytesReceived: 4242 },
    ]);

    expect(Object.keys(await resumoPeer(pc)).sort()).toEqual(['relay', 'rtt']);
  });

  it('some o diagnóstico, e não a conexão, quando getStats lança', async () => {
    const pc = criarPeer({ ice: [] });
    pc.getStats = async () => {
      throw new Error('sem suporte');
    };

    expect(await resumoPeer(pc)).toEqual({ rtt: null, relay: false });
  });
});

describe('desvioDoPeer', () => {
  const comStats = (...stats) => ({
    getStats: async () => new Map(stats.map((s, i) => [i, { type: 'inbound-rtp', ...s }])),
  });

  it('é positivo quando o som está atrás da imagem', async () => {
    const pc = comStats(
      { kind: 'audio', estimatedPlayoutTimestamp: 1000 },
      { kind: 'video', estimatedPlayoutTimestamp: 1200 },
    );
    expect(await desvioDoPeer(pc)).toBe(200);
  });

  it('não inventa medida quando falta uma das faixas ou o getStats falha', async () => {
    expect(
      await desvioDoPeer(comStats({ kind: 'video', estimatedPlayoutTimestamp: 1200 })),
    ).toBeNull();
    expect(
      await desvioDoPeer({
        getStats: async () => {
          throw new Error('fechado');
        },
      }),
    ).toBeNull();
  });
});

describe('preferirCodecs', () => {
  const codecs = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/rtx' },
    { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=640033' },
    { mimeType: 'video/H265' },
  ];

  async function ordem(hardware) {
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs }) });
    vi.stubGlobal('navigator', {
      mediaCapabilities: {
        encodingInfo: async ({ video }) => ({
          supported: true,
          powerEfficient: hardware.some((h) => video.contentType.startsWith(h)),
        }),
      },
    });
    const transceiver = { setCodecPreferences: vi.fn() };
    await preferirCodecs(transceiver, { width: 1920, height: 1080, fps: 30, bitrate: 4e6 });
    return transceiver.setCodecPreferences.mock.calls[0][0];
  }

  it('põe na frente o que a placa codifica, e não descarta nada', async () => {
    const lista = await ordem(['video/H264', 'video/H265']);

    expect(lista[0].mimeType).toBe('video/H265');
    expect(lista[1].sdpFmtpLine).toContain('640033');
    expect(lista).toHaveLength(codecs.length);
  });

  it('sem hardware nenhum fica com VP9, e não com AV1 na CPU', async () => {
    expect((await ordem([]))[0].mimeType).toBe('video/VP9');
  });

  it('segue calado em navegador sem o recurso', async () => {
    await expect(preferirCodecs({}, {})).resolves.toBeUndefined();
  });
});

describe('comEstereo', () => {
  it('pede dois canais no Opus, e só nele', () => {
    const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\na=fmtp:49 x=1\r\n';
    const r = comEstereo({ type: 'answer', sdp }).sdp;
    expect(r).toContain('a=fmtp:111 minptime=10;stereo=1;');
    expect(r).toContain('a=fmtp:49 x=1\r\n');
  });

  it('deixa como está quando não há som', () => {
    const sdp = { type: 'answer', sdp: 'm=video 9\r\n' };
    expect(comEstereo(sdp)).toBe(sdp);
  });
});

describe('comPartida', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=fmtp:111 minptime=10',
    'm=video 9 UDP/TLS/RTP/SAVPF 49 97',
    'a=rtpmap:49 H265/90000',
    'a=fmtp:49 profile-id=1',
    '',
  ].join('\r\n');

  it('pede metade do alvo, só no codec de vídeo escolhido', () => {
    const r = comPartida({ type: 'answer', sdp }, 4_000_000).sdp;

    expect(r).toContain('a=fmtp:49 profile-id=1;x-google-start-bitrate=2000\r\n');
    expect(r).toContain('a=fmtp:111 minptime=10\r\n');
  });

  it('cria a linha quando o codec não tem parâmetros', () => {
    const vp8 = sdp.replace('a=fmtp:49 profile-id=1\r\n', '');

    expect(comPartida({ type: 'answer', sdp: vp8 }, 4_000_000).sdp).toContain(
      'a=rtpmap:49 H265/90000\r\na=fmtp:49 x-google-start-bitrate=2000\r\n',
    );
  });
});
