/**
 * Som e imagem juntos, com o player e o áudio de verdade sobre um navegador de
 * mentira. O que se mede é o que a pessoa percebe: que instante da captura está
 * saindo do alto-falante, e que instante está na tela, no mesmo momento.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAudio } from './audio.js';
import { createPlayer } from './player.js';
import { createRelogio } from './relogio.js';

// Origens diferentes de propósito, como no Chromium.
const ZERO_VIDEO = 0;
const ZERO_AUDIO = 987_654_000;
const EPOCA = 1_700_000_000_000;

let agora;
let quadros; // callbacks de animação pendentes
let naTela; // { captura, em }
let fontes; // trechos de som agendados
let audioCtx;
let escondida;

beforeEach(() => {
  agora = 5000;
  quadros = [];
  naTela = [];
  fontes = [];
  escondida = false;

  vi.spyOn(performance, 'now').mockImplementation(() => agora);
  vi.stubGlobal('requestAnimationFrame', (cb) => quadros.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => (quadros = []));

  class Pacote {
    constructor(init) {
      Object.assign(this, init);
    }
  }
  vi.stubGlobal('EncodedVideoChunk', Pacote);
  vi.stubGlobal('EncodedAudioChunk', Pacote);

  class Decoder {
    constructor({ output }) {
      this.output = output;
    }
    configure() {
      this.state = 'configured';
    }
    close() {
      this.state = 'closed';
    }
  }
  class VideoDecoder extends Decoder {
    decode({ timestamp }) {
      this.output({ timestamp, displayWidth: 2, displayHeight: 2, close() {} });
    }
  }
  class AudioDecoder extends Decoder {
    decode({ timestamp }) {
      this.output({
        timestamp,
        numberOfChannels: 1,
        numberOfFrames: 960,
        sampleRate: 48_000,
        copyTo() {},
        close() {},
      });
    }
  }
  class AudioContext {
    constructor() {
      audioCtx = this;
      this.state = 'running';
      this.outputLatency = 0;
      this.parado = 0; // quanto o aparelho de som já ficou travado, em ms
      this.inicio = agora;
    }
    get currentTime() {
      return (agora - this.inicio - this.parado) / 1000;
    }
    createGain() {
      return { gain: {}, connect() {} };
    }
    createBuffer(_, frames, rate) {
      return { duration: frames / rate, getChannelData() {} };
    }
    createBufferSource() {
      const f = { playbackRate: { value: 1 }, connect() {}, fim: Infinity };
      f.start = (t) => {
        f.inicio = t;
        f.fim = t + f.buffer.duration / f.playbackRate.value;
        fontes.push(f);
      };
      f.stop = (t) => (f.fim = Math.min(f.fim, t));
      return f;
    }
    close() {
      return Promise.resolve();
    }
  }
  vi.stubGlobal('window', { VideoDecoder, AudioDecoder, AudioContext });
  vi.stubGlobal('VideoDecoder', VideoDecoder);
  vi.stubGlobal('AudioDecoder', AudioDecoder);
  vi.stubGlobal('AudioContext', AudioContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Transmite de `t=0` até `ate`, em passos de 1 ms.
 *
 * @param {(t: number) => number} rede atraso de entrega do que foi enviado em t
 * @param {(t: number) => void} aCada roda a cada milissegundo
 */
function assistir({ ate, rede = () => 30, aCada = () => {} }) {
  const relogio = createRelogio();
  const canvas = {
    getContext: () => ({
      drawImage: (f) => naTela.push({ captura: f.timestamp / 1000, em: agora }),
      fillRect() {},
    }),
  };
  const player = createPlayer(canvas, { relogio });
  const audio = createAudio({ relogio });
  player.start({ codec: 'vp8' });
  audio.start({ codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 });

  const inicio = agora;
  const emTransito = [];
  let ultimaEntrega = 0;

  for (let t = 0; t <= ate; t++) {
    agora = inicio + t;
    aCada(t);
    for (const [midia, intervalo] of [
      ['video', 33],
      ['audio', 20],
    ]) {
      if (t % intervalo) continue;
      const buffer = new ArrayBuffer(20);
      const view = new DataView(buffer);
      view.setUint8(1, midia === 'audio' ? 3 : 1);
      view.setFloat64(2, (t + (midia === 'audio' ? ZERO_AUDIO : ZERO_VIDEO)) * 1000);
      view.setFloat64(10, EPOCA + t);
      // TCP: nada ultrapassa o que saiu antes.
      ultimaEntrega = Math.max(ultimaEntrega, t + rede(t));
      emTransito.push({ midia, buffer, em: ultimaEntrega });
    }
    while (emTransito.length && emTransito[0].em <= t) {
      const { midia, buffer } = emTransito.shift();
      const antes = fontes.length;
      (midia === 'audio' ? audio : player).push(buffer);
      if (fontes.length > antes)
        fontes.at(-1).captura = new DataView(buffer).getFloat64(2) / 1000 - ZERO_AUDIO + EPOCA;
    }
    if (!escondida && t % 16 === 0) {
      const rodando = quadros;
      quadros = [];
      for (const cb of rodando) cb(agora);
    }
  }
  return audio;
}

/** Som menos imagem neste instante, em ms. Positivo é som adiantado. */
function descompasso() {
  const t = audioCtx.currentTime - audioCtx.outputLatency;
  const tocando = fontes.filter((f) => f.inicio <= t && t < f.fim);
  expect(tocando).toHaveLength(1); // nem buraco, nem dois trechos sobrepostos
  const [f] = tocando;
  const som = f.captura + (t - f.inicio) * f.playbackRate.value * 1000;
  const q = naTela.at(-1);
  // O quadro na tela envelhece até o próximo; compara-se com a idade dele.
  return som - (q.captura + (agora - q.em));
}

// Um refresh de tela (16 ms) mais a zona em que o som não se corrige (20 ms).
const TOLERANCIA = 40;

describe('sincronia', () => {
  it('casa som e imagem mesmo com timestamps de origens diferentes', () => {
    assistir({ ate: 5000 });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
  });

  it('continua casada depois de um engasgo da rede', () => {
    assistir({ ate: 12_000, rede: (t) => (t > 3000 && t < 4000 ? 4000 - t + 30 : 30) });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
    // E sem guardar para sempre o atraso do engasgo.
    expect(agora - 5000 + EPOCA - naTela.at(-1).captura).toBeLessThan(200);
  });

  it('volta casada quando a janela esteve escondida', () => {
    assistir({ ate: 20_300, aCada: (t) => (escondida = t > 2000 && t < 20_000) });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
  });

  it('recupera quando o aparelho de som trava e deixa a fila para trás', () => {
    assistir({
      ate: 6000,
      aCada: (t) => {
        if (t > 3000 && t <= 3250) audioCtx.parado++;
      },
    });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
  });

  it('acompanha aparelho de som com relógio mais lento', () => {
    let audio;
    // 0,2% é bem pior que qualquer placa de verdade: em 60 s seriam 120 ms.
    audio = assistir({
      ate: 60_000,
      aCada: (t) => {
        if (t % 500 === 0) audioCtx.parado++;
      },
    });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
    expect(Math.abs(audio.getDesvio())).toBeLessThan(30);
  });

  it('atrasa a imagem para esperar um fone Bluetooth', () => {
    assistir({ ate: 8000, aCada: () => (audioCtx.outputLatency = 0.2) });
    expect(Math.abs(descompasso())).toBeLessThan(TOLERANCIA);
  });
});

describe('régua da captura', () => {
  it('nota quando o encoder de som engole um buraco da captura', () => {
    const r = createRelogio();
    // 300 ms sem captura, e o encoder segue contando como se nada fosse.
    for (let t = 0; t < 2000; t += 20) r.receber('audio', t, EPOCA + t);
    let captura;
    for (let t = 2000; t < 5000; t += 20) captura = r.receber('audio', t, EPOCA + t + 300);
    expect(captura).toBe(EPOCA + 4980 + 300);
  });

  it('segue a origem nova quando a tela é trocada', () => {
    const r = createRelogio();
    r.receber('video', 90_000, EPOCA);
    expect(r.receber('video', 0, EPOCA + 33)).toBe(EPOCA + 33);
  });
});
