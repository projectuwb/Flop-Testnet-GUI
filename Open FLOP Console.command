#!/bin/sh
cd "$(dirname "$0")" || exit 1
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
if ! command -v node >/dev/null; then
  printf 'Install Node.js 22 LTS, then double-click this file again.\n'
  exit 1
fi
if [ ! -f web/node_modules/qrcode/package.json ]; then
  npm --prefix web ci --ignore-scripts --no-audit --no-fund || exit 1
fi
exec node web/server.mjs
