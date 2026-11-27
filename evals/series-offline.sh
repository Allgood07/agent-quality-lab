#!/bin/bash
set -euo pipefail
if [[ $# != 4 || $1 != --offline || ! $2 =~ ^(success|quota|early-publish|early-batch)$ || $3 != --write || -z $4 ]]; then
  printf '%s\n' 'Usage: npm run eval:series -- --offline {success|quota|early-publish|early-batch} --write <new-file.json>' >&2
  exit 2
fi
node_bin=$(command -v node)
pi_dir=$(dirname "$(realpath "$(command -v pi)")")/../..
cache="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/models-store.json"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/session" "$work/build"
printf '{"type":"module"}\n' > "$work/build/package.json"
/usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*)' \
  /usr/bin/env -i PATH="$(dirname "$node_bin"):/usr/bin:/bin" HOME="$work/session" \
  PI_CODING_AGENT_DIR="$work/session" PI_OFFLINE=1 /bin/bash -euc '
    # No package installation, network transport, or credential lookup from the user home.
    ./node_modules/.bin/tsc --outDir "$4"
    exec "$1" evals/series-pi.mjs "$2" "$3" "$HOME" "$4" "$5" "$6"
  ' series "$node_bin" "$pi_dir" "$cache" "$work/build" "$2" "$4"
