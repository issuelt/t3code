#!/usr/bin/env bash
# Builds the fork's unsigned Windows desktop installer and CLI archive on Linux, the way upstream's
# release-desktop.yml does: cargo-xwin links the resource monitor, the CLI executable embeds a
# downloaded win node.exe, and electron-builder packages NSIS. Nothing here runs a Windows binary;
# `verify` does that on a Windows host.
#
#   windows-build.sh docker <sha> <version> <out-dir> [linux-cli-archive]
#     On a Docker host (nixbox), builds <sha> in a fresh ubuntu:24.04 container. The exe, blockmap,
#     nightly.yml and win32 CLI zip go to <out-dir>/assets (upload with release-assets.sh add), the
#     inputs for `verify` to <out-dir>/verify. Pass the nightly's t3-<version>-linux-x64.tar.gz to
#     embed it as the WSL runtime, as upstream does.
#   windows-build.sh build <version> <out-dir> [linux-cli-archive]
#     The same build in the current checkout, with node (engines.node), vp, cargo and clang on PATH.
#   windows-build.sh verify <out-dir> <version>
#     On Windows (Git Bash), runs upstream's native checks against <out-dir>.
#
# Env: ARCH (x64, or arm64), GITHUB_REPOSITORY (issuelt/t3code, sets the update feed).
set -euo pipefail

CARGO_XWIN_VERSION=0.23.1
ARCH="${ARCH:-x64}"
case "$ARCH" in
  x64) RUST_TARGET=x86_64-pc-windows-msvc ;;
  arm64) RUST_TARGET=aarch64-pc-windows-msvc ;;
  *) echo "Unsupported ARCH: $ARCH" >&2; exit 2 ;;
esac
UNPACKED_DIR="win-$([ "$ARCH" = x64 ] || echo "$ARCH-")unpacked"

docker_build() {
  local sha="$1" version="$2" out="$3" wsl="${4:-}" script_dir mounts=()
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  mkdir -p "$out"
  out="$(cd "$out" && pwd)"
  mounts=(-v "$script_dir/windows-build.sh:/windows-build.sh:ro" -v "$out:/out")
  if [ -n "$wsl" ]; then
    mounts+=(-v "$(cd "$(dirname "$wsl")" && pwd)/$(basename "$wsl"):/wsl-runtime.tar.gz:ro")
  fi
  docker run --rm --cpus "${DOCKER_CPUS:-8}" --memory "${DOCKER_MEMORY:-10g}" \
    -e ARCH -e OUT_UID="$(id -u)" -e OUT_GID="$(id -g)" \
    "${mounts[@]}" ubuntu:24.04 \
    bash /windows-build.sh bootstrap "$sha" "$version" "$([ -n "$wsl" ] && echo /wsl-runtime.tar.gz)"
}

bootstrap() {
  local sha="$1" version="$2" wsl="${3:-}" node_want node_bin
  export DEBIAN_FRONTEND=noninteractive CI=1 GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-issuelt/t3code}"
  apt-get update -q
  apt-get install -y -q git curl ca-certificates build-essential pkg-config clang lld llvm \
    xz-utils unzip zip >/dev/null
  curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --profile minimal --target "$RUST_TARGET"
  . "$HOME/.cargo/env"
  curl -fsSL https://vite.plus | bash
  for env in "$HOME/.vite-plus/env" "$HOME/.config/vite-plus/env"; do [ -f "$env" ] && . "$env"; done
  mkdir -p /build && cd /build
  git init -q .
  git remote add origin "https://github.com/$GITHUB_REPOSITORY.git"
  git fetch -q --no-tags --depth=1 origin "$sha"
  git sparse-checkout set --no-cone '/*' '!/.repos/'
  git -c checkout.workers=0 checkout -q --detach FETCH_HEAD
  test "$(git rev-parse HEAD)" = "$sha"
  node_want="$(node -p 'require("./package.json").engines.node' 2>/dev/null ||
    sed -n 's/.*"node": *"\([0-9.]*\)".*/\1/p' package.json | head -n 1)"
  vp env install "$node_want"
  for node_bin in "$HOME"/.vite-plus/js_runtime/node/"$node_want"/bin \
    "$HOME"/.local/share/vite-plus/js_runtime/node/"$node_want"/bin; do
    [ -x "$node_bin/node" ] && break
  done
  export PATH="$node_bin:$PATH"
  [ "$(node --version)" = "v$node_want" ]
  vp install
  build "$version" /out "$wsl"
  chown -R "${OUT_UID:-0}:${OUT_GID:-0}" /out
}

build() {
  local version="$1" out="$2" wsl="${3:-}" node_version name node_cache tmp args
  export GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-issuelt/t3code}"
  tmp="$(mktemp -d)"
  command -v cargo-xwin >/dev/null || cargo install --locked "cargo-xwin@$CARGO_XWIN_VERSION"
  cp .env.example .env
  node scripts/update-release-package-versions.ts "$version"

  cargo xwin build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target "$RUST_TARGET"

  # tsdown fetches the target node.exe once with no retry; seed its cache with a verified copy.
  node_version="$(node -p 'require("./package.json").engines.node')"
  name="node-v$node_version-win-$ARCH"
  node_cache="${XDG_CACHE_HOME:-$HOME/.cache}/tsdown/node/v$node_version/win-$ARCH"
  if [ ! -f "$node_cache/node.exe" ]; then
    curl -fsSL --retry 5 --retry-all-errors -o "$tmp/$name.zip" "https://nodejs.org/dist/v$node_version/$name.zip"
    curl -fsSL --retry 5 --retry-all-errors -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v$node_version/SHASUMS256.txt"
    (cd "$tmp" && grep " $name.zip\$" SHASUMS256.txt | sha256sum -c -)
    mkdir -p "$node_cache"
    unzip -p "$tmp/$name.zip" "$name/node.exe" > "$node_cache/node.exe"
  fi

  # The bundle skips the Linux browser secret helper, which a Windows build does not carry.
  vp run build:desktop:bundle
  # The desktop build brands this client too; the CLI archive ships it and is built first.
  local brand=production
  [[ "$version" =~ -nightly\.[0-9]{8}\.[0-9]+$ ]] && brand=nightly
  node scripts/apply-web-brand-assets.ts "$brand" apps/server/dist/client
  node apps/server/scripts/cli.ts build-exe --verbose --target "win-$ARCH"
  mkdir -p "$tmp/monitor/win32-$ARCH"
  cp "native/resource-monitor/target/$RUST_TARGET/release/t3-resource-monitor.exe" "$tmp/monitor/win32-$ARCH/"
  rm -rf release-cli release
  node scripts/build-cli-archive.ts --platform win --arch "$ARCH" --version "$version" \
    --resource-monitor-dir "$tmp/monitor" --output-dir release-cli

  args=(--platform win --target nsis --arch "$ARCH" --build-version "$version" --skip-build --keep-stage --verbose)
  [ -n "$wsl" ] && args+=(--wsl-runtime "$wsl")
  T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true vp run dist:desktop:artifact "${args[@]}"

  rm -rf "$out/assets" "$out/verify"
  mkdir -p "$out/assets" "$out/verify"
  shopt -s nullglob
  for file in release-cli/* release/*.exe release/*.blockmap release/*.yml; do
    [[ "$file" == */builder-debug.yml ]] && continue
    cp "$file" "$out/assets/"
  done
  # The verify step runs the packaged natives and the CLI on Windows, with bundled scripts.
  local unpacked banner esbuild=scripts/node_modules/.bin/esbuild
  unpacked="$(ls -d "${TMPDIR:-/tmp}"/t3code-desktop-win-stage-*/app/dist/"$UNPACKED_DIR" | tail -n 1)"
  tar -C "$(dirname "$unpacked")" -cf "$out/verify/unpacked.tar" "$UNPACKED_DIR"
  rm -rf "$(dirname "$(dirname "$(dirname "$unpacked")")")"
  banner="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);"
  "$esbuild" scripts/verify-windows-desktop-artifact.ts --bundle --platform=node --format=esm \
    --target=node24 --define:import.meta.main=false --banner:js="$banner" \
    --outfile="$out/verify/verify-windows-desktop-artifact.mjs"
  "$esbuild" scripts/smoke-cli-archive.ts --bundle --platform=node --format=esm \
    --target=node24 --banner:js="$banner" --outfile="$out/verify/smoke-cli-archive.mjs"
  rm -rf "$tmp"
  ls -la "$out/assets" "$out/verify"
  echo BUILD_OK
}

verify() {
  local out version="$2"
  out="$(cd "$1" && pwd)"
  tar -C "$out/verify" -xf "$out/verify/unpacked.tar"
  node "$out/verify/verify-windows-desktop-artifact.mjs" \
    --app-dir "$(cygpath -w "$out/verify/$UNPACKED_DIR")" --arch "$ARCH" --build-version "$version" --verbose
  node "$out/verify/smoke-cli-archive.mjs" --archive "$out"/assets/t3-*-win32-"$ARCH".zip --expect-version "$version"
  echo VERIFY_OK
}

command="${1:-}"
shift || true
case "$command" in
  docker) docker_build "$@" ;;
  bootstrap) bootstrap "$@" ;;
  build) build "$@" ;;
  verify) verify "$@" ;;
  *) sed -n '2,16p' "$0" >&2; exit 2 ;;
esac
