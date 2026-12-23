#!/bin/sh
# Build Coda inside the coda-build image (nothing is installed on the host). Usage: docker/build.sh [checkout]
# The checkout (default repo root) is the Coda fork with upstream omp and replayed patches already in-tree.
set -e
SRC=${1:-$(cd "$(dirname "$0")/.." && pwd)}
CATALOGS=$(cd "$SRC/../i18n" && pwd)
test -f "$CATALOGS/dist/index.js" || { echo "Build ../i18n before packaging Coda" >&2; exit 1; }
run() { docker run --rm -v "$SRC":/src -v "$CATALOGS":/i18n:ro -v coda-rustup:/opt/rustup -v coda-cargo:/opt/cargo/registry -w "$2" coda-build sh -c "$1"; }
run 'rustup show active-toolchain >/dev/null 2>&1 || rustup toolchain install --profile minimal $(grep channel rust-toolchain.toml | cut -d\" -f2); bun install --ignore-scripts && bun run build:native' /src
run 'bun run build && mv dist/omp dist/coda' /src/packages/coding-agent
echo "built: $SRC/packages/coding-agent/dist/coda"
