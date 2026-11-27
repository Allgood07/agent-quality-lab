#!/bin/bash
set -euo pipefail
if [[ ${1:-} != --live || $# != 3 ]]; then
  exec /bin/bash evals/series-offline.sh "$@"
fi
node_bin=$(command -v node)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '{"type":"module"}\n' > "$work/package.json"
/usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*)' \
  /usr/bin/env -i PATH="$(dirname "$node_bin"):/usr/bin:/bin" HOME="$work" /bin/bash -euc '
    ./node_modules/.bin/tsc --outDir "$1"
    exec "$2" "$1/evals/series-live.js" "${@:3}"
  ' series "$work" "$node_bin" "$@"
