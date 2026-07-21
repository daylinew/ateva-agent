#!/usr/bin/env sh
set -eu

SOURCE=${1:-"$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"}
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<19)) process.exit(1)' || {
  echo "ATEVA Agent requires Node.js 22.19.0 or newer." >&2
  exit 1
}
npm --prefix "$SOURCE" run check
npm install --global --save-exact "$SOURCE"
ateva-agent doctor
