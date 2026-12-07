#!/usr/bin/env bash
# Publish site/ to the Hugging Face Space: index.html, data.json and the Space's README.
set -euo pipefail
B=$(cd "$(dirname "$0")/.." && pwd)
SPACE=${1:-lanczos/zenius-backbone-board}
T=$(mktemp -d /tmp/zb-space-XXXXXX)
trap 'rm -rf "$T"' EXIT
cp "$B/space/README.md" "$B/site/index.html" "$B/site/data.json" "$T/"
uvx --from huggingface_hub hf upload "$SPACE" "$T" . --repo-type space --commit-message "${2:-Update the board}"
