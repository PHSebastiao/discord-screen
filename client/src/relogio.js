/**
 * O relógio de uma transmissão — um só, para o som e para a imagem.
 *
 * Som e imagem já tiveram cada um o seu: o vídeo reancorava quando a rede
 * engasgava, o áudio empilhava no AudioContext, e nenhum sabia do outro. Cada
 * engasgo — e janela sem foco engasga muito, porque o sistema rebaixa o
 * processo — deixava os dois um pouco mais longe, sem nada que os trouxesse de
 * volta. Aqui existe uma referência única: quando ela muda, muda para os dois.
 *
 * A conta tem duas partes:
 *
 * 1. `receber` leva o timestamp de cada mídia para o relógio de quem
 *    transmite. Os timestamps crus não se comparam: no Chromium os do vídeo
 *    contam do primeiro quadro e os do som, do boot da máquina. O que os dois
 *    pacotes têm em comum é a hora de envio, e a MENOR distância entre envio e
 *    captura é a que menos carrega demora de encoder.
 *
 * 2. `marcar` e `quando` levam desse relógio para o daqui, com a folga que
 *    absorve a irregularidade da rede.
 */

/**
 * Quanto cada quadro e cada pacote de som espera antes de sair.
 *
 * A rede entrega em rajada o que foi capturado em intervalo cravado; segurar e
 * reproduzir no ritmo da captura devolve o ritmo. 80 ms é mais que a
 * irregularidade típica de uma rede ruim e menos do que se percebe assistindo.
 */
export const BUFFER_MS = 80;

/** De quanto em quanto tempo a espera é reavaliada, e sobre qual janela. */
const AJUSTE_MS = 2000;

/** Correção máxima por ajuste: acima disso a mudança de ritmo se vê. */
const PASSO_MAX_MS = 15;

/** Atraso sobrando além disto se corta de uma vez: aos poucos levaria minutos. */
const SALTO_MS = 200;

/**
 * Quanto cada mídia pode atrasar antes de a referência ceder. Quadro atrasado
 * passa despercebido; som atrasado é um buraco, então ele não tem tolerância.
 */
const TOLERANCIA_MS = { video: BUFFER_MS, audio: 0 };

/**
 * Janela da menor distância envio-captura, por mídia.
 *
 * A do som é curta porque o encoder Opus conta amostras em vez de olhar a hora:
 * um buraco na captura desloca tudo o que vem depois, e é preciso notar logo.
 * A do vídeo é longa porque tela parada manda poucos quadros.
 */
const JANELA_MS = { video: 10_000, audio: 1000 };

/** Distância que saltou tanto assim não é demora: é a origem com outra régua. */
const REGUA_NOVA_MS = 500;

/** Variação menor que esta é ruído do encoder, e segui-la seria tremer junto. */
const RUIDO_MS = 8;

export function createRelogio() {
  let reguas = {};
  // Instante local que corresponde ao zero do relógio de quem transmite.
  let base = null;
  let folgas = {};
  let janelaAte = 0;
  let irregularidade = null;

  /** Timestamp cru -> hora da captura no relógio de quem transmite, em ms. */
  function receber(midia, tsMs, enviadoEm) {
    const distancia = enviadoEm - tsMs;
    let r = reguas[midia];

    if (!r || distancia - r.valor > REGUA_NOVA_MS) {
      r = { valor: distancia, atual: distancia, anterior: distancia, desde: enviadoEm };
      reguas[midia] = r;
    }

    // Mínimo móvel em dois baldes: esquece o passado sem guardar amostras. O
    // valor absoluto cobre o relógio de lá ter sido acertado para trás.
    if (Math.abs(enviadoEm - r.desde) > JANELA_MS[midia]) {
      r.anterior = r.atual;
      r.atual = distancia;
      r.desde = enviadoEm;
    }
    r.atual = Math.min(r.atual, distancia);

    const menor = Math.min(r.atual, r.anterior);
    if (Math.abs(menor - r.valor) > RUIDO_MS) r.valor = menor;

    return tsMs + r.valor;
  }

  /**
   * Um quadro ou pacote de som ficou pronto para sair.
   *
   * @param {number} saida o que o aparelho de som ainda demora depois de
   *   receber. Fone Bluetooth passa de 150 ms, e a imagem precisa esperar.
   * @returns {boolean} verdadeiro quando chegou tarde e a referência cedeu.
   */
  function marcar(midia, captura, agora, saida = 0) {
    if (base === null) {
      reancorar(captura, agora + saida);
      return false;
    }

    const folga = base + captura - agora - saida;
    if (folga < -TOLERANCIA_MS[midia]) {
      reancorar(captura, agora + saida);
      return true;
    }

    const f = (folgas[midia] ??= { min: Infinity, max: -Infinity });
    f.min = Math.min(f.min, folga);
    f.max = Math.max(f.max, folga);
    if (agora >= janelaAte) ajustar(agora);
    return false;
  }

  function reancorar(captura, agora) {
    base = agora + BUFFER_MS - captura;
    novaJanela(agora);
  }

  function novaJanela(agora) {
    folgas = {};
    janelaAte = agora + AJUSTE_MS;
  }

  /**
   * Corrige pela MENOR folga da janela, das duas mídias: a que quase perdeu a
   * hora é a que decide se vai haver travada.
   */
  function ajustar(agora) {
    // Entre o quadro mais folgado e o mais apertado está, literalmente, a
    // irregularidade da entrega. É o número do diagnóstico.
    if (folgas.video) irregularidade = Math.round(folgas.video.max - folgas.video.min);

    const erro = Math.min(...Object.values(folgas).map((f) => f.min)) - BUFFER_MS;
    if (erro > SALTO_MS) base -= erro;
    else if (Math.abs(erro) > 5) base -= Math.max(-PASSO_MAX_MS, Math.min(PASSO_MAX_MS, erro));

    novaJanela(agora);
  }

  /** Hora local (a de performance.now) em que esta captura deve ser percebida. */
  const quando = (captura) => base + captura;

  /** Encurta a espera das duas mídias de uma vez. */
  function adiantar(ms, agora) {
    base -= ms;
    novaJanela(agora);
  }

  function zerar() {
    reguas = {};
    base = null;
    folgas = {};
    irregularidade = null;
  }

  return { receber, marcar, quando, adiantar, zerar, getJitter: () => irregularidade };
}
