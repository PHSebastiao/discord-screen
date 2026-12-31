/**
 * Player WebCodecs.
 *
 * Dentro da Activity não existe WebRTC, mas WebCodecs não é bloqueado por
 * Permissions Policy — então dá para decodificar quadro a quadro e desenhar
 * num canvas, sem passar por container nem por MediaSource.
 *
 * O canvas mantém SEMPRE o tamanho nativo do vídeo no buffer interno
 * (canvas.width/height). Isso dá a ele uma proporção intrínseca, e o CSS
 * apenas o limita com max-width/max-height — o navegador então reduz
 * preservando a proporção, por construção.
 *
 * Dimensionar o buffer pelo tamanho de exibição, como cheguei a tentar, faz a
 * proporção do vídeo passar a depender do formato do container e distorce a
 * imagem durante o redimensionamento.
 *
 * Os quadros NÃO são desenhados assim que chegam. Sem uma espera, a
 * irregularidade da rede vira micro-travada mesmo quando não se perde um quadro
 * sequer. Quem diz a hora de cada um é o relogio.js, o mesmo que rege o som.
 */
import { createRelogio } from './relogio.js';

/**
 * Teto da fila. Além disso a espera deixou de ser buffer e virou atraso.
 *
 * Acontece quando uma rajada chega de uma vez depois de um engasgo. Preferir
 * descartar é o mesmo princípio do encoder: atraso acumulado não sai sozinho.
 * A 60 fps são 400 ms, que é o bastante para esperar um fone Bluetooth.
 */
const FILA_MAX = 24;

export function createPlayer(
  canvas,
  { onError, onFalha, onTamanho, relogio = createRelogio() } = {},
) {
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  let decoder = null;
  // A última config, para refazer o decodificador que morreu.
  let ultima = null;
  let needKeyframe = true;
  let lastLagMs = 0;
  let framesDrawn = 0;

  // Quadros decodificados esperando a hora de aparecer, em ordem de exibição.
  const fila = []; // { frame, captura }
  let rafId = null;
  // Quem espera precisa saber quando a espera acabou: entre pedir para assistir
  // e o primeiro quadro cabe um keyframe inteiro de atraso, e o canvas preto
  // desse intervalo é idêntico a um travamento.
  let virgem = true;

  function start(rawConfig) {
    stop();

    if (!window.VideoDecoder) {
      onError?.('Este navegador não tem WebCodecs — não é possível assistir.');
      return false;
    }

    const config = deserialize(rawConfig);
    ultima = rawConfig;

    const este = new VideoDecoder({
      output: draw,
      error: (err) => {
        console.warn('[decoder]', err.message);
        needKeyframe = true;
        // Trocado por outro no meio tempo: o erro é passado.
        if (decoder !== este) return;
        // O navegador fecha o decodificador que errou, e fechado ele não volta:
        // sem refazê-lo a tela ficava parada até a pessoa sair e entrar. O aviso
        // traz um keyframe, e um codec mais simples se o problema for ele.
        start(ultima);
        onFalha?.();
      },
    });
    decoder = este;

    try {
      decoder.configure(config);
    } catch {
      onError?.(`Codec não suportado por este navegador: ${config.codec}`);
      decoder = null;
      return false;
    }

    needKeyframe = true;
    return true;
  }

  /** Quadro empacotado: [1B slot][1B tipo][8B timestamp][8B envio][payload] */
  function push(buffer) {
    if (!decoder || decoder.state !== 'configured') return;

    const view = new DataView(buffer);
    const isKeyframe = view.getUint8(1) === 1;

    // Decoder frio só aceita keyframe; deltas antes disso viram erro.
    if (needKeyframe && !isKeyframe) return;

    // Daqui em diante o quadro carrega a hora da captura no relógio comum.
    const captura = relogio.receber('video', view.getFloat64(2) / 1000, view.getFloat64(10));
    const sentAt = view.getFloat64(10);
    lastLagMs = Date.now() - sentAt;

    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: isKeyframe ? 'key' : 'delta',
          timestamp: Math.round(captura * 1000),
          data: new Uint8Array(buffer, 18),
        }),
      );
      needKeyframe = false;
    } catch (err) {
      console.warn('[decode]', err.message);
      needKeyframe = true;
    }
  }

  /**
   * Um quadro decodificado entra na fila com a hora marcada para aparecer.
   *
   * A hora vem da captura, e não da chegada: é assim que o intervalo entre dois
   * quadros na tela volta a ser o intervalo com que eles foram capturados. Ela
   * só é calculada na hora de desenhar, porque o som também move o relógio.
   */
  function draw(frame) {
    const agora = performance.now();
    const captura = (frame.timestamp ?? 0) / 1000;

    // Chegou depois da própria hora: a rede engasgou e o relógio já cedeu, para
    // o som também. O que estava na fila é passado.
    if (relogio.marcar('video', captura, agora)) {
      esvaziar();
      pintar(frame);
      return;
    }

    fila.push({ frame, captura });

    // Com a janela escondida o requestAnimationFrame para, e estes venceram sem
    // ninguém desenhar. Segurá-los esgota os quadros do decodificador, que então
    // para também e volta atrasado, arrastando o som junto.
    while (fila.length > 1 && relogio.quando(fila[1].captura) <= agora) fila.shift().frame.close();

    if (fila.length > FILA_MAX) {
      fila.shift().frame.close();
      // O mais velho ainda nem venceu: a espera é maior que a fila, e sem
      // encurtá-la todo quadro seria descartado antes da vez — tela congelada.
      const sobra = relogio.quando(fila[0].captura) - agora;
      if (sobra > 0) relogio.adiantar(sobra, agora);
    }

    agendar();
  }

  /**
   * Desenha o quadro cuja hora chegou, alinhado ao refresh da tela.
   *
   * Se mais de um venceu no mesmo intervalo, só o último vai para a tela: os
   * anteriores já são passado, e desenhá-los seria gastar GPU para exibir uma
   * imagem que some no mesmo quadro do monitor.
   */
  function passo() {
    rafId = null;
    const agora = performance.now();

    let escolhido = null;
    while (fila.length && relogio.quando(fila[0].captura) <= agora) {
      escolhido?.frame.close();
      escolhido = fila.shift();
    }

    if (escolhido) pintar(escolhido.frame);
    if (fila.length) agendar();
  }

  function agendar() {
    rafId ??= requestAnimationFrame(passo);
  }

  function esvaziar() {
    while (fila.length) fila.shift().frame.close();
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
  }

  function pintar(frame) {
    // Buffer no tamanho nativo do vídeo: é isso que define a proporção
    // intrínseca do elemento, e é o que impede o CSS de distorcer.
    let mudou = false;
    if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
      mudou = true;
    }

    ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);

    // VideoFrame segura memória de GPU; sem close() a aba trava em segundos.
    frame.close();
    framesDrawn++;

    // Avisa no primeiro quadro e sempre que a resolução muda: quem desenha o
    // palco precisa das duas coisas — tirar o "conectando" e refazer a forma.
    if (virgem || mudou) {
      virgem = false;
      onTamanho?.();
    }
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
    needKeyframe = true;
    lastLagMs = 0;
    // O relógio fica: trocar de resolução passa por aqui, e o som segue tocando.
    esvaziar();
    if (canvas.width && canvas.height) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }

  /** Atraso aproximado em ms. Exato na mesma máquina; entre máquinas, sujeito a desvio de relógio. */
  const getLag = () => lastLagMs;

  /**
   * O quanto a entrega chegou irregular na última janela, em ms.
   *
   * Este é o número que separa "a rede não dá conta" de "a rede dá conta, mas
   * entrega em rajada". Perto de zero e travando, o problema é outro; alto, e a
   * espera do relógio é o que está segurando a imagem no lugar.
   */
  const getJitter = () => relogio.getJitter();

  /** Resolução nativa do vídeo e tamanho de exibição — para diagnóstico. */
  function getSizes() {
    const rect = canvas.getBoundingClientRect();
    return {
      video: `${canvas.width}×${canvas.height}`,
      box: `${Math.round(rect.width)}×${Math.round(rect.height)}`,
    };
  }

  function takeFrameCount() {
    const n = framesDrawn;
    framesDrawn = 0;
    return n;
  }

  return { start, push, stop, getLag, getJitter, takeFrameCount, getSizes };
}

function deserialize(c) {
  const out = {
    codec: c.codec,
    codedWidth: c.codedWidth,
    codedHeight: c.codedHeight,
    // Reduz o buffering interno do decoder — sem isso ele acumula alguns
    // quadros antes de emitir o primeiro.
    optimizeForLatency: true,
  };

  if (c.description) {
    const bin = atob(c.description);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    out.description = bytes;
  }

  return out;
}
