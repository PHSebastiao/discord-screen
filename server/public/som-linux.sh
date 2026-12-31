#!/usr/bin/env bash
# Leva o som de UM programa para a Sala de Tela, no Linux com PipeWire.
#
# O navegador não captura som de janela no Linux. Isto cria uma entrada de áudio
# virtual, "Sala-de-Tela", e copia para ela só o programa escolhido: o jogo
# segue tocando no seu fone, e o Discord fica de fora.
#
# Não instala nada e não pede sudo. Ctrl+C desfaz tudo.
set -u
export LC_ALL=C

FONTE=sala-de-tela

for cmd in pactl pw-link; do
  command -v "$cmd" >/dev/null || {
    echo "Falta o comando '$cmd'. Instale os pacotes do PipeWire (pipewire, pipewire-pulse) e do pactl (libpulse ou pulseaudio-utils)."
    exit 1
  }
done
pactl info 2>/dev/null | grep -q PipeWire || {
  echo "Este sistema não está usando o PipeWire para som, e isto depende dele."
  exit 1
}

# Só portas output_*: são programas tocando. Placas usam monitor_* e capture_*.
programas() {
  pw-link -o -I | sed -nE 's/^ *[0-9]+ (.*):output_[A-Z0-9]+$/\1/p' | sort -u
}

escolhido=${1:-}
while [ -z "$escolhido" ]; do
  mapfile -t lista < <(programas)
  echo
  echo "Programas tocando som agora:"
  for i in "${!lista[@]}"; do echo "  $((i + 1))) ${lista[$i]}"; done
  [ "${#lista[@]}" -eq 0 ] && echo "  (nenhum: abra o jogo e deixe ele fazer barulho)"
  read -rp "Número do jogo (Enter atualiza a lista; não escolha o Discord): " n || exit 1
  if [[ $n =~ ^[1-9][0-9]*$ ]] && [ "$n" -le "${#lista[@]}" ]; then
    escolhido=${lista[$((n - 1))]}
  fi
done

# Sobra de uma execução que não terminou direito.
pactl list short modules | grep "sink_name=$FONTE " | cut -f1 | while read -r id; do
  pactl unload-module "$id"
done

modulo=$(pactl load-module module-null-sink media.class=Audio/Source/Virtual \
  sink_name=$FONTE channel_map=stereo sink_properties=device.description=Sala-de-Tela) || {
  echo "Não consegui criar a entrada virtual."
  exit 1
}
trap 'pactl unload-module "$modulo"' EXIT
trap 'exit 0' INT TERM HUP

echo
echo "Pronto: \"$escolhido\" está indo para a Sala de Tela."
echo "Na página de transmissão, clique em \"Som de um jogo ou programa\"."
echo "Deixe este terminal aberto. Ctrl+C encerra."

# Em laço porque jogo fecha e reabre o som ao trocar de fase ou de menu, e cada
# saída nova nasce desligada. Ligar o que já está ligado só falha em silêncio.
while :; do
  esq=$(pw-link -i -I | sed -nE "s/^ *([0-9]+) $FONTE:input_FL\$/\1/p")
  dir=$(pw-link -i -I | sed -nE "s/^ *([0-9]+) $FONTE:input_FR\$/\1/p")
  while read -r id porta; do
    [ "${porta%:output_*}" = "$escolhido" ] || continue
    case ${porta##*:output_} in
      *L) destinos=$esq ;;
      *R) destinos=$dir ;;
      *) destinos="$esq $dir" ;;
    esac
    for d in $destinos; do pw-link "$id" "$d" 2>/dev/null; done
  done < <(pw-link -o -I | grep ':output_')
  sleep 2
done
