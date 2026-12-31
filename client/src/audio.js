/**
 * Reprodução do áudio que vem junto com a tela.
 *
 * Cada pacote Opus chega, é decodificado e agendado no AudioContext logo depois
 * do anterior, porque um intervalo sem amostra é um estalo audível. Mas a hora
 * certa de cada um quem diz é o relogio.js, o mesmo que rege a imagem: a cada
 * pacote se mede a distância entre onde a emenda cairia e onde deveria cair, e
 * se corrige — aos poucos se for pequena, com um corte se for grande.
 *
 * Sem AudioWorklet de propósito. Ele daria precisão por amostra, mas exige um
 * arquivo carregado por URL, e dentro do iframe da Activity toda URL passa pelo
 * proxy do Discord — um caminho a mais para dar errado, em troca de uma
 * precisão que pacotes de 20 ms não pedem.
 *
 * ponytail: agendamento por AudioBufferSourceNode. Se aparecer estalo com rede
 * ruim, o passo seguinte é um AudioWorklet com ring buffer.
 */
import { createRelogio } from './relogio.js';

// Erro a partir do qual se corta em vez de corrigir aos poucos. É por volta
// daqui que o descompasso entre boca e voz começa a ser percebido.
const CORTE = 0.06;

// Abaixo do corte o som acelera ou freia até 1%, que não se ouve como mudança
// de tom. Começa em 20 ms e só para em 5: com um limiar único ele ficaria
// ligando e desligando em cima do ruído do currentTime.
const COMECA_A_CORRIGIR = 0.02;
const PARA_DE_CORRIGIR = 0.005;
const AJUSTE_DE_RITMO = 0.01;

// Teto para a latência que o aparelho de som declara; acima disso a imagem
// teria que esperar mais do que a fila dela comporta.
const SAIDA_MAXIMA = 0.25;

export function createAudio({ onError, volume = 1, relogio = createRelogio() } = {}) {
  let ctx = null;
  let decoder = null;
  let ganho = null;
  let proximo = 0;
  let nivel = volume;
  let tocou = false;
  // Hora de captura de cada pacote dentro do decodificador, em ordem. Ele pode
  // devolver um timestamp próprio, contado em amostras, que ignora buracos.
  let capturas = [];
  // Fontes já entregues ao AudioContext: um corte precisa calar o que sobrou.
  const agendadas = new Set();
  let ritmo = 1;
  let desvio = null;

  function start(config) {
    stop();

    if (!window.AudioDecoder || !window.AudioContext) {
      onError?.('Este navegador não toca o áudio da transmissão.');
      return false;
    }

    // sampleRate igual ao da origem: deixar o navegador reamostrar acrescenta
    // latência e artefato sem ganho nenhum.
    ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: config.sampleRate });
    ganho = ctx.createGain();
    ganho.gain.value = nivel;
    ganho.connect(ctx.destination);

    decoder = new AudioDecoder({
      output: agendar,
      // Pacote corrompido é um estalo, não o fim da transmissão: o próximo
      // pacote se decodifica sozinho, então não há o que reiniciar.
      error: (err) => console.warn('[audio]', err.message),
    });

    try {
      decoder.configure({
        codec: config.codec,
        sampleRate: config.sampleRate,
        numberOfChannels: config.numberOfChannels,
      });
    } catch {
      onError?.(`Áudio em formato não suportado: ${config.codec}`);
      decoder = null;
      return false;
    }

    proximo = 0;
    tocou = false;
    return true;
  }

  /** Pacote empacotado: [1B slot][1B tipo][8B timestamp][8B envio][payload] */
  function push(buffer) {
    if (!decoder || decoder.state !== 'configured') return;

    const view = new DataView(buffer);
    const captura = relogio.receber('audio', view.getFloat64(2) / 1000, view.getFloat64(10));
    const timestamp = Math.round(captura * 1000);
    try {
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key', // Todo pacote Opus se decodifica sozinho.
          timestamp,
          data: new Uint8Array(buffer, 18),
        }),
      );
      capturas.push(timestamp);
    } catch (err) {
      console.warn('[audio decode]', err.message);
    }
  }

  function capturaDe(timestamp) {
    // Pacote que o decodificador engoliu deixaria a lista um passo atrás para
    // sempre; quando o timestamp bate com um deles, os anteriores se perderam.
    const i = capturas.findIndex((c) => Math.abs(c - timestamp) < 1000);
    if (i > 0) capturas.splice(0, i);
    return (capturas.shift() ?? timestamp) / 1000;
  }

  function agendar(dados) {
    if (!ctx) return dados.close();

    const captura = capturaDe(dados.timestamp);
    const canais = dados.numberOfChannels;
    const buffer = ctx.createBuffer(canais, dados.numberOfFrames, dados.sampleRate);
    for (let c = 0; c < canais; c++) {
      dados.copyTo(buffer.getChannelData(c), { planeIndex: c, format: 'f32-planar' });
    }
    dados.close();

    const agora = ctx.currentTime;
    const relogioLocal = performance.now();
    const saida = Math.min(SAIDA_MAXIMA, ctx.outputLatency || 0);

    relogio.marcar('audio', captura, relogioLocal, saida * 1000);
    // Onde este pacote precisa começar para sair do alto-falante junto com o
    // quadro capturado no mesmo instante.
    const alvo = agora + (relogio.quando(captura) - relogioLocal) / 1000 - saida;
    const erro = proximo - alvo;

    if (proximo < agora + 0.005 || Math.abs(erro) > CORTE) {
      proximo = Math.max(alvo, agora + 0.005);
      // Sem calar o que já estava agendado dali em diante, os dois trechos
      // tocariam um por cima do outro.
      for (const f of agendadas) f.stop(proximo);
      ritmo = 1;
    } else if (Math.abs(erro) > COMECA_A_CORRIGIR) {
      ritmo = 1 + Math.sign(erro) * AJUSTE_DE_RITMO;
    } else if (Math.abs(erro) < PARA_DE_CORRIGIR) {
      ritmo = 1;
    }
    desvio = Math.round((proximo - alvo) * 1000);

    const fonte = ctx.createBufferSource();
    fonte.buffer = buffer;
    fonte.playbackRate.value = ritmo;
    fonte.connect(ganho);
    fonte.onended = () => agendadas.delete(fonte);
    fonte.start(proximo);
    agendadas.add(fonte);
    proximo += buffer.duration / ritmo;
    tocou = true;

    // O navegador pode ter criado o contexto suspenso; assistir foi um clique,
    // então retomar aqui é legítimo e não esbarra na política de autoplay.
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  /**
   * @param {number} valor 0 a 2. Zero é o mudo — não existe estado separado, e
   * acima de 1 amplifica, para socorrer quem capturou o som muito baixo.
   */
  function setVolume(valor) {
    nivel = Math.min(2, Math.max(0, valor));
    // Rampa curta em vez de salto: mudar o ganho de um instante para o outro
    // produz um clique audível, que é justamente o que se quer evitar.
    if (ganho) ganho.gain.setTargetAtTime(nivel, ganho.context.currentTime, 0.02);
  }

  function stop() {
    if (decoder && decoder.state !== 'closed') {
      try {
        decoder.close();
      } catch {
        // Fechar o que já se fechou sozinho lança; não há nada a desfazer.
      }
    }
    decoder = null;

    ctx?.close().catch(() => {});
    ctx = null;
    ganho = null;
    proximo = 0;
    tocou = false;
    capturas = [];
    agendadas.clear();
    ritmo = 1;
    desvio = null;
  }

  return { start, push, stop, setVolume, temSom: () => tocou, getDesvio: () => desvio };
}
