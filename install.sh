#!/usr/bin/env sh
# One-click installer for macOS/Linux (t3-orchestrator-optimizer).
#
# Usage:
#   chmod +x install.sh       (once)
#   ./install.sh              installs in OpenCode (or pass your options)
#   ./install.sh --all
#   ./install.sh --api-key YOUR_KEY
#
# Without arguments it installs OpenCode only (--opencode), which is what a clean machine has.
set -u
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# Interface language: Spanish if T3 Code is in Spanish, English otherwise. With node it asks
# uiLanguage() in lib/delegations-core.mjs; without node: ABLITERATED_OPTIMIZER_LANG, else the locale.
UI_LANG=en
case "${ABLITERATED_OPTIMIZER_LANG:-}" in
  [Ee][Ss]*) UI_LANG=es ;;
  "")
    if command -v node >/dev/null 2>&1 && [ -f "$HERE/lib/delegations-core.mjs" ]; then
      UI_LANG=$(node -e "import(require('url').pathToFileURL(process.argv[1]).href).then(m=>console.log(m.uiLanguage()),()=>console.log('en'))" "$HERE/lib/delegations-core.mjs" 2>/dev/null || echo en)
    else
      case "${LC_ALL:-${LANG:-}}" in [Ee][Ss]*) UI_LANG=es ;; esac
    fi
    ;;
esac
# say "English text" "Texto en español"
say() {
  if [ "$UI_LANG" = "es" ]; then echo "$2"; else echo "$1"; fi
}

if ! command -v node >/dev/null 2>&1; then
  echo ""
  say "ERROR: Node.js was not found on the PATH." "ERROR: no encuentro Node.js en el PATH."
  say "Install Node.js 22 LTS or later from https://nodejs.org and run this script again." \
    "Instala Node.js 22 LTS o superior desde https://nodejs.org y vuelve a ejecutar este script."
  say "If you have it with nvm/fnm, open a new terminal and try: node -v" \
    "Si lo tienes con nvm/fnm, abre una terminal nueva y prueba: node -v"
  echo ""
  exit 1
fi

VERSION=$(node -p "process.versions.node" 2>/dev/null || echo "0")
MAJOR=${VERSION%%.*}
if [ "${MAJOR:-0}" -lt 18 ] 2>/dev/null; then
  say "ERROR: Node $VERSION is too old; Node 18+ is needed (22.5+ recommended)." \
    "ERROR: Node $VERSION es demasiado antiguo; hace falta Node 18+ (recomendado 22.5+)." >&2
  exit 1
fi

say "Using Node $VERSION" "Usando Node $VERSION"
if [ "$#" -eq 0 ]; then
  set -- --opencode
fi
node "$HERE/install.mjs" "$@"
EXIT_CODE=$?
echo ""
if [ "$EXIT_CODE" -eq 0 ]; then
  say "Installation completed." "Instalacion completada."
  say "If you have a Refuseless key and have not saved it yet: ./install.sh --set-key YOUR_KEY" \
    "Si tienes clave de Refuseless y aun no la guardaste: ./install.sh --set-key TU_CLAVE"
else
  say "The installation finished with errors (code $EXIT_CODE). Read the messages above." \
    "La instalacion termino con errores (codigo $EXIT_CODE). Lee los mensajes de arriba."
fi
exit "$EXIT_CODE"
