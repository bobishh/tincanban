#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
toolchain=1.98.0
target_dir=${CARGO_TARGET_DIR:-"$root/target"}
output="$root/src/vendor/browser-policy"
work=$(mktemp -d "${TMPDIR:-/tmp}/tincanban-browser-policy.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM

if [ "$(wasm-bindgen --version)" != "wasm-bindgen 0.2.118" ]; then
  printf '%s\n' 'Install wasm-bindgen-cli 0.2.118 before building the policy.' >&2
  exit 1
fi

RUSTC="$(rustup which rustc --toolchain "$toolchain")" \
CARGO_TARGET_DIR="$target_dir" \
CARGO_PROFILE_RELEASE_OPT_LEVEL=z \
CARGO_PROFILE_RELEASE_LTO=fat \
CARGO_PROFILE_RELEASE_PANIC=abort \
CARGO_PROFILE_RELEASE_STRIP=symbols \
CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
  rustup run "$toolchain" cargo build --locked --release --target wasm32-unknown-unknown -p tincanban-browser-policy

wasm-bindgen "$target_dir/wasm32-unknown-unknown/release/tincanban_browser_policy.wasm" \
  --out-dir "$work" --target web --remove-name-section
mkdir -p "$output"
for file in tincanban_browser_policy.js tincanban_browser_policy.d.ts tincanban_browser_policy_bg.wasm tincanban_browser_policy_bg.wasm.d.ts; do
  cp "$work/$file" "$output/$file"
done
