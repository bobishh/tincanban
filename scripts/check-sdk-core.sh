#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
sdk="$root/vendor/meta-mesh"
. "$sdk/formal/tla-tools-pin.env"
work=$(mktemp -d "${TMPDIR:-/tmp}/tincanban-sdk-core.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
java=${JAVA_HOME:+"$JAVA_HOME/bin/"}java

if [ -z "${META_MESH_TLC_JAR:-}" ]; then
  # The SDK models need parameterized edge labels. Build the verified tool
  # revision because the upstream preview replaces its published jar in place.
  revision=40a7882d69f4d99c29b431d53345417a17812625
  source="$work/tlaplus"
  git init --quiet "$source"
  git -C "$source" fetch --quiet --no-tags --depth=1 https://github.com/tlaplus/tlaplus.git "$revision"
  git -C "$source" checkout --quiet --detach "$revision"
  tools="$source/tlatools/org.lamport.tlatools"
  (cd "$tools" && ant -q -f customBuild.xml compile compile-test dist)
  jar="$tools/dist/tla2tools.jar"
else
  jar="$META_MESH_TLC_JAR"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$jar" | awk '{print $1}')
  else
    actual=$(shasum -a 256 "$jar" | awk '{print $1}')
  fi
  if [ "$actual" != "$TOOLS_SHA256" ]; then
    printf 'SDK TLC checksum mismatch: expected %s, got %s\n' "$TOOLS_SHA256" "$actual" >&2
    exit 1
  fi
fi

generate_graph() {
  directory=$1
  model=$2
  "$java" -Xmx1g -XX:+UseParallelGC -cp "$jar" tlc2.TLC \
    -cleanup -deadlock -noGenerateSpecTE -metadir "$work/$model-state" -workers 2 \
    -dump dot,actionlabels "$work/$model.dot" \
    -config "$directory/$model.cfg" "$directory/$model.tla"
  python3 "$sdk/formal/export_graph.py" "$work/$model.dot" "$work/$model.json"
}

generate_graph "$root/verification/tla" AdmissionFrontier
generate_graph "$root/verification/tla" OpenWorkspaceAccess
CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$sdk/target"} \
  cargo test --locked --release --manifest-path "$root/Cargo.toml" -p tincanban-authority --lib
CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$sdk/target"} \
TINCANBAN_TLC_OPEN_ACCESS_GRAPH="$work/OpenWorkspaceAccess.json" \
TINCANBAN_TLC_ADMISSION_FRONTIER_GRAPH="$work/AdmissionFrontier.json" \
  cargo test --locked --release --manifest-path "$root/Cargo.toml" \
    -p tincanban-authority --test open_workspace_access -- --ignored --nocapture

for model in SessionImplementationStates DeliveryImplementationStates; do
  generate_graph "$sdk/formal" "$model"
done

# These tests require fresh model graphs. --include-ignored also runs the large
# signed-history regression; an ordinary library run alone is incomplete.
MESH_TLC_ADMISSION_FRONTIER_GRAPH="$work/AdmissionFrontier.json" \
MESH_TLC_SESSION_IMPLEMENTATION_GRAPH="$work/SessionImplementationStates.json" \
MESH_TLC_DELIVERY_IMPLEMENTATION_GRAPH="$work/DeliveryImplementationStates.json" \
  cargo test --locked --release --manifest-path "$sdk/Cargo.toml" -p meta-mesh-core \
    --lib -- --include-ignored --nocapture
