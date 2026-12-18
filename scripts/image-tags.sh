#!/usr/bin/env bash
# Print the content-hash tag for the image that changes rarely, so CI and
# scripts/verify-local.sh can reuse it instead of rebuilding:
#   BASE_TAG      docker/base.Dockerfile + docker/requirements.txt
# Usage: eval "$(scripts/image-tags.sh)"
set -euo pipefail
cd "$(dirname "$0")/.."

digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -c1-16; else shasum -a 256 | cut -c1-16; fi
}

hash_files() {
  local file
  for file in "$@"; do
    printf '%s\0' "${file}"
    cat "${file}"
  done | digest
}

printf 'BASE_TAG=%s\n' "$(hash_files docker/base.Dockerfile docker/requirements.txt)"
