/**
 * As duas pontas do servidor de mídia, com um livekit-client de mentira.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assistirNoSfu, enderecoSfu, publicarNoSfu } from './sfu.js';

let sala;
let aoConectar;

class Emissor {
  ouvintes = new Map();
  on(nome, fn) {
    this.ouvintes.set(nome, fn);
    return this;
  }
  emitir(nome, ...a) {
    this.ouvintes.get(nome)?.(...a);
  }
}

class Participante extends Emissor {
  publicadas = [];
  unpublishTrack = vi.fn(async () => {});
  async publishTrack(faixa, opcoes) {
    const encodings = [
      { scaleResolutionDownBy: 2, maxBitrate: 1 },
      { scaleResolutionDownBy: 1, maxBitrate: 1 },
    ];
    const sender = { getParameters: () => ({ encodings }), setParameters: vi.fn(async () => {}) };
    const track = { sender, replaceTrack: vi.fn(async () => {}) };
    const pub = { faixa, opcoes, track, videoTrack: track, encodings };
    this.publicadas.push(pub);
    return pub;
  }
}

class Room extends Emissor {
  constructor(opcoes) {
    super();
    this.opcoes = opcoes;
    this.localParticipant = new Participante();
    this.banda = 9_000_000;
    const getStats = async () =>
      new Map([
        ['a', { type: 'candidate-pair', nominated: true, availableOutgoingBitrate: this.banda }],
      ]);
    this.engine = { pcManager: { publisher: { getStats } } };
    this.disconnect = vi.fn(async () => {});
    sala = this;
  }
  connect() {
    return aoConectar();
  }
}

const lk = {
  Room,
  RoomEvent: {
    Disconnected: 'fim',
    TrackSubscribed: 'entrou',
    TrackUnsubscribed: 'saiu',
    ParticipantDisconnected: 'foi',
  },
  ParticipantEvent: { LocalSenderCreated: 'sender' },
  Track: { Source: { ScreenShare: 'tela', ScreenShareAudio: 'som' } },
  VideoPreset: class {
    constructor(width, height, maxBitrate) {
      Object.assign(this, { width, height, maxBitrate });
    }
  },
};

const video = { getSettings: () => ({ width: 1920, height: 1080 }) };
let porHardware;
const location = { protocol: 'http:', host: 'sala.local' };

beforeEach(() => {
  aoConectar = async () => {};
  porHardware = true;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('location', location);
  vi.stubGlobal('RTCPeerConnection', class {});
  Object.defineProperty(navigator, 'mediaCapabilities', {
    configurable: true,
    value: {
      encodingInfo: async ({ video: v }) => ({
        supported: true,
        powerEfficient: porHardware && !/av1/i.test(v.contentType),
      }),
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const publicar = (extra = {}) =>
  publicarNoSfu({
    lk,
    url: 'ws://x/sfu',
    token: 't',
    video,
    audio: { kind: 'audio' },
    bitrate: 4_000_000,
    fps: 30,
    fonte: 'tela',
    aceitos: new Set(['hevc', 'av1']),
    onFim: vi.fn(),
    ...extra,
  });

describe('enderecoSfu', () => {
  it('fica na mesma origem, com o prefixo do Discord quando há um', () => {
    expect(enderecoSfu('/.proxy')).toBe(`ws://${location.host}/.proxy/sfu`);
  });
});

describe('publicarNoSfu', () => {
  it('publica uma vez, na taxa escolhida e com uma camada leve', async () => {
    await publicar();
    const [tela, som] = sala.localParticipant.publicadas;

    expect(sala.localParticipant.publicadas).toHaveLength(2);
    expect(tela.opcoes).toMatchObject({
      videoCodec: 'h265',
      screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
      screenShareSimulcastLayers: [{ width: 960, height: 540, maxBitrate: 1_200_000 }],
      degradationPreference: 'maintain-resolution',
    });
    expect(som.opcoes).toMatchObject({ dtx: false, forceStereo: true });
  });

  it('cai para H.264 quando alguém não toca H.265, ou a placa não faz', async () => {
    const p = await publicar({ audio: null });
    await p.trocarCodecs(new Set(['hevc']));
    expect(sala.localParticipant.publicadas).toHaveLength(1);

    await p.trocarCodecs(new Set());
    expect(p.codec()).toBe('h264');
    expect(sala.localParticipant.unpublishTrack).toHaveBeenCalledOnce();

    porHardware = false;
    expect((await publicar()).codec()).toBe('h264');
  });

  it('muda taxa e fonte sem publicar de novo', async () => {
    const p = await publicar({ audio: null });
    const [pub] = sala.localParticipant.publicadas;

    await p.ajustar({ bitrate: 1_000_000, fps: 60 });
    expect(pub.encodings).toMatchObject([
      { maxBitrate: 400_000, maxFramerate: 30 },
      { maxBitrate: 1_000_000, maxFramerate: 60 },
    ]);

    await p.trocarVideo(video);
    expect(pub.track.replaceTrack).toHaveBeenCalledWith(video, true);
    expect(sala.localParticipant.publicadas).toHaveLength(1);
  });

  it('troca e tira o som', async () => {
    const p = await publicar();
    await p.trocarSom({ kind: 'audio', novo: true });
    expect(sala.localParticipant.publicadas.at(-1).faixa.novo).toBe(true);
    await p.trocarSom(null);
    expect(sala.localParticipant.unpublishTrack).toHaveBeenCalledTimes(2);
  });

  it('avisa quando a conexão cai, mas não quando é a gente que sai', async () => {
    const onFim = vi.fn();
    await publicar({ onFim });
    sala.emitir('fim');
    expect(onFim).toHaveBeenCalledOnce();

    const outro = vi.fn();
    (await publicar({ onFim: outro })).sair();
    sala.emitir('fim');
    expect(outro).not.toHaveBeenCalled();
  });

  it('falha por exceção quando não conecta, e fecha o que abriu', async () => {
    const onFim = vi.fn();
    aoConectar = async () => {
      sala.emitir('fim');
      throw new Error('fora do ar');
    };
    await expect(publicar({ onFim })).rejects.toThrow('fora do ar');
    expect(onFim).not.toHaveBeenCalled();
    expect(sala.disconnect).toHaveBeenCalled();
  });

  it('desiste quando a banda fica no chão, e não por um tropeço', async () => {
    vi.useFakeTimers();
    const onFim = vi.fn();
    await publicar({ onFim });

    sala.banda = 80_000;
    await vi.advanceTimersByTimeAsync(6000);
    sala.banda = 5_000_000;
    await vi.advanceTimersByTimeAsync(2000);
    sala.banda = 80_000;
    await vi.advanceTimersByTimeAsync(8000);
    expect(onFim).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    expect(onFim).toHaveBeenCalledExactlyOnceWith('só passam 80 kbps');
  });

  it('não insiste além de poucos segundos', async () => {
    await publicar();
    const { nextRetryDelayInMs } = sala.opcoes.reconnectPolicy;
    expect(nextRetryDelayInMs({ elapsedMs: 0, retryCount: 0 })).toBe(300);
    expect(nextRetryDelayInMs({ elapsedMs: 6000, retryCount: 5 })).toBeNull();
  });

  it('pede a partida perto do alvo na resposta do servidor', async () => {
    await publicar();
    const pc = new RTCPeerConnection();
    const original = vi.fn(async () => {});
    pc.setRemoteDescription = original;
    sala.engine.pcManager.publisher.pc = pc;
    sala.localParticipant.emitir('sender');

    const sdp = 'v=0\r\nm=video 9 UDP 49\r\na=rtpmap:49 H265/90000\r\n';
    await pc.setRemoteDescription({ type: 'answer', sdp });
    expect(original.mock.calls[0][0].sdp).toContain('x-google-start-bitrate=2000');
    await pc.setRemoteDescription({ type: 'offer', sdp });
    expect(original.mock.calls[1][0].sdp).toBe(sdp);
  });
});

describe('assistirNoSfu', () => {
  const faixa = (kind) => ({
    kind,
    mediaStreamTrack: { kind },
    receiver: { getStats: async () => new Map([[kind, { kind }]]) },
  });
  const assistir = async () => {
    vi.stubGlobal(
      'MediaStream',
      class {
        constructor(faixas) {
          this.faixas = faixas;
        }
      },
    );
    const onStream = vi.fn();
    const onFim = vi.fn();
    const pc = await assistirNoSfu({ lk, url: 'u', token: 't', onStream, onFim });
    return { pc, onStream, onFim };
  };

  it('só mostra quando há imagem, e junta som e imagem num stream', async () => {
    const { pc, onStream } = await assistir();
    sala.emitir('entrou', faixa('audio'));
    expect(onStream).not.toHaveBeenCalled();

    const imagem = faixa('video');
    sala.emitir('entrou', imagem);
    expect(onStream.mock.lastCall[0].faixas.map((f) => f.kind)).toEqual(['audio', 'video']);
    expect([...(await pc.getStats()).keys()]).toEqual(['audio', 'video']);

    // A que saiu já tinha sido trocada: não derruba a nova.
    sala.emitir('entrou', faixa('video'));
    sala.emitir('saiu', imagem);
    expect((await pc.getStats()).size).toBe(2);
  });

  it('avisa quando quem transmite some, e cala depois de fechada', async () => {
    const { pc, onFim } = await assistir();
    sala.emitir('foi', { identity: 'p9' });
    expect(onFim).not.toHaveBeenCalled();
    sala.emitir('foi', { identity: 'transmissor' });
    expect(onFim).toHaveBeenCalledOnce();

    pc.close();
    sala.emitir('fim');
    expect(onFim).toHaveBeenCalledOnce();
  });
});
