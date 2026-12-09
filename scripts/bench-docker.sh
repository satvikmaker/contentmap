#!/usr/bin/env bash
# Run the published benchmark in a pinned container.
#
# The container fixes the software: the same Node, npm and Debian, by image
# digest, and the same CPU and memory limits, whether it runs on a laptop or a
# server. The hardware still differs between machines, so every result records
# the machine it ran on, and only a run on a dedicated server is published as a
# ranking.
#
#   scripts/bench-docker.sh                 # writes website/content/benchmarks/<date>-docker.json
#   BENCH_LABEL=server BENCH_HOST_LABEL="…" BENCH_DEDICATED=1 scripts/bench-docker.sh
#
# BENCH_DEDICATED=1 says nothing else ran on the machine. Without it the
# timings are recorded but published as orientation only.
#   BENCH_ARGS="--rounds 3 --corpus 200" scripts/bench-docker.sh
#
# Needs Docker and nothing else: the repository is copied into the container,
# so the host's node_modules (built for another platform) are never touched.
set -euo pipefail

# node:22.23.5-bookworm-slim. The digest is the multi-platform index, so the
# same line pulls the amd64 image on a server and the arm64 one on a Mac.
IMAGE="${BENCH_IMAGE:-node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb}"
CPUS="${BENCH_CPUS:-4}"
MEMORY="${BENCH_MEMORY:-6g}"
LABEL="${BENCH_LABEL:-docker}"
ARGS="${BENCH_ARGS:-}"

cd "$(dirname "$0")/.."
REPO="$PWD"
DATE="$(date -u +%Y-%m-%d)"
OUT_DIR="$REPO/website/content/benchmarks"
OUT="$DATE-$LABEL.json"
mkdir -p "$OUT_DIR"

if [ "$(nproc 2>/dev/null || sysctl -n hw.ncpu)" -lt "$CPUS" ]; then
  echo "bench-docker: this machine has fewer than $CPUS CPUs; set BENCH_CPUS" >&2
  exit 1
fi

commit="${BENCH_COMMIT:-}"
if [ -z "$commit" ] && git rev-parse --git-dir >/dev/null 2>&1; then
  commit="$(git rev-parse --short HEAD)"
  git diff --quiet HEAD -- packages scripts || commit="$commit+changes"
fi

if [ -r /proc/cpuinfo ]; then
  host_cpu="$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ *//')"
  host_os="$(. /etc/os-release && echo "$PRETTY_NAME")"
  host_mem_gb="$(awk '/MemTotal/ { printf "%.1f", $2 / 1048576 }' /proc/meminfo)"
  host_cpus="$(nproc)"
else
  host_cpu="$(sysctl -n machdep.cpu.brand_string)"
  host_os="macOS $(sw_vers -productVersion)"
  host_mem_gb="$(( $(sysctl -n hw.memsize) / 1073741824 ))"
  host_cpus="$(sysctl -n hw.ncpu)"
fi

echo "pulling $IMAGE"
docker pull --quiet "$IMAGE" >/dev/null
digest="$(docker image inspect --format '{{index .RepoDigests 0}}' "$IMAGE" | sed 's/.*@//')"
docker_version="$(docker version --format '{{.Server.Version}}')"
last_cpu=$((CPUS - 1))

echo "running in $IMAGE with $CPUS CPUs (cpuset 0-$last_cpu) and $MEMORY of memory"

# Build outputs and installs stay behind; the container makes its own.
COPYFILE_DISABLE=1 tar -c \
  --exclude=node_modules --exclude=.git --exclude=dist --exclude=.astro \
  --exclude=.contentmap --exclude=.compare --exclude=.bench-suite --exclude='.bench-*' \
  --exclude='.bundle-*' --exclude=.turbo --exclude=coverage --exclude=.claude \
  -f - . |
  docker run --rm -i \
    --cpuset-cpus "0-$last_cpu" --memory "$MEMORY" --memory-swap "$MEMORY" \
    -e BENCH_IMAGE="${IMAGE%@*}" -e BENCH_IMAGE_DIGEST="$digest" -e BENCH_DOCKER="$docker_version" \
    -e BENCH_CPUSET="0-$last_cpu" -e BENCH_MEMORY="$MEMORY" -e BENCH_COMMIT="$commit" \
    -e BENCH_HOST_CPU="$host_cpu" -e BENCH_HOST_OS="$host_os" -e BENCH_HOST_KERNEL="$(uname -r)" \
    -e BENCH_HOST_CPUS="$host_cpus" -e BENCH_HOST_MEMORY_GB="$host_mem_gb" \
    -e BENCH_HOST_LABEL="${BENCH_HOST_LABEL:-}" -e BENCH_DEDICATED="${BENCH_DEDICATED:-0}" \
    -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -e CI=1 \
    -v "$OUT_DIR:/out" \
    "$IMAGE" bash -euo pipefail -c "
      mkdir /work && tar -x -f - -C /work --warning=no-unknown-keyword
      cd /work
      corepack enable >/dev/null
      echo 'installing the workspace'
      pnpm install --frozen-lockfile --silent >/dev/null
      echo 'building contentmap'
      pnpm --filter contentmap build >/dev/null
      node scripts/bench-suite.mjs --out /out/$OUT $ARGS
      chown $(id -u):$(id -g) /out/$OUT
    "

echo "wrote website/content/benchmarks/$OUT"
