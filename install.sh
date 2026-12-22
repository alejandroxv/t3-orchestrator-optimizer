#!/usr/bin/env sh
# One-click installer for macOS/Linux (t3-orchestrator-optimizer).
#
# Usage:
#   chmod +x install.sh       (once)
#   ./install.sh              installs in OpenCode (or pass your options)
#   ./install.sh --all
#   ./install.sh --api-key TU_CLAVE
#
# Without arguments it installs OpenCode only (--opencode), which is what a clean machine has.
set -u
AQUI=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "ERROR: no encuentro Node.js en el PATH."
  echo "Instala Node.js 22 LTS o superior desde https://nodejs.org y vuelve a ejecutar este script."
  echo "Si lo tienes con nvm/fnm, abre una terminal nueva y prueba: node -v"
  echo ""
  exit 1
fi

VERSION=$(node -p "process.versions.node" 2>/dev/null || echo "0")
MAYOR=${VERSION%%.*}
if [ "${MAYOR:-0}" -lt 18 ] 2>/dev/null; then
  echo "ERROR: Node $VERSION es demasiado antiguo; hace falta Node 18+ (recomendado 22.5+)." >&2
  exit 1
fi

echo "Usando Node $VERSION"
if [ "$#" -eq 0 ]; then
  set -- --opencode
fi
node "$AQUI/install.mjs" "$@"
CODIGO=$?
echo ""
if [ "$CODIGO" -eq 0 ]; then
  echo "Instalacion completada."
  echo "Si tienes clave de Refuseless y aun no la guardaste: ./install.sh --set-key TU_CLAVE"
else
  echo "La instalacion termino con errores (codigo $CODIGO). Lee los mensajes de arriba."
fi
exit "$CODIGO"
