#!/bin/bash
# Resolves DANTE_TTS_TOKEN via tb-sec at process start instead of storing it as a
# plaintext plist literal (TinkerBelle-config-26gbq leak-vector fix). The plist
# passes only non-secret config (port, TTS URL, voice); this wrapper injects the
# credential into the child's environment.
set -euo pipefail

DANTE_TTS_TOKEN="$(tb-sec get dante)"
if [ -z "$DANTE_TTS_TOKEN" ]; then
  echo "FATAL: tb-sec get dante returned an empty token — refusing to start with no auth." >&2
  exit 1
fi
export DANTE_TTS_TOKEN

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${BUN_BIN:-$HOME/.bun/bin/bun}" run "$HERE/server.ts"
