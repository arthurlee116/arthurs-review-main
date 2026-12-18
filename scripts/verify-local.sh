#!/usr/bin/env bash
# The project's test gate (CI no longer runs tests). Runs on this Mac with Apple
# `container`, mirroring production as closely as an arm64 laptop can:
#   1. lint + vitest                     ┐ in parallel
#   2. build base/app images             ┘
#   3. start app + worker from the built production image
#   4. Playwright against it
# Flags / env:
#   --skip-e2e          only step 1 (fast pre-commit style check)
#   --keep              leave the stack running afterwards (http://127.0.0.1:$LOCAL_VERIFY_PORT)
#   LOCAL_BUILD_DNS     DNS for the builder/containers (default 1.1.1.1; the vmnet
#                       resolver fails on some hosts, e.g. github.com behind a TUN VPN)
#   LOCAL_VERIFY_PORT   host port for the stack (default 3200)
#   LOCAL_BUILDER_CPUS / LOCAL_BUILDER_MEMORY   builder VM size (default 8 / 12g)
#   PLAYWRIGHT_ARGS     extra args, e.g. PLAYWRIGHT_ARGS='-g studio --project chromium'
set -Eeuo pipefail
cd "$(dirname "$0")/.."

SKIP_E2E=0
KEEP=0
for arg in "$@"; do
  case "${arg}" in
    --skip-e2e) SKIP_E2E=1 ;;
    --keep) KEEP=1 ;;
    *) echo "unknown argument: ${arg}" >&2; exit 2 ;;
  esac
done

DNS="${LOCAL_BUILD_DNS:-1.1.1.1}"
BUILDER_CPUS="${LOCAL_BUILDER_CPUS:-8}"
BUILDER_MEMORY="${LOCAL_BUILDER_MEMORY:-12g}"
# Not 3100: `pnpm test:e2e` runs its dev server there, possibly at the same time.
PORT="${LOCAL_VERIFY_PORT:-3200}"
REPO="ghcr.io/arthurlee116/arthurs-review-main"
APP_IMAGE="arthurs-review-local:app"
PREFIX="arthurs-review-local"
APP="${PREFIX}-app"
VOLUME="${PREFIX}-data"
COMMIT="$(git rev-parse HEAD)"
ADMIN_HASH='scrypt$16384$8$1$YXJ0aHVycy1yZXZpZXctZTJl$B8w4AkTlSV2dCTJRqSbGGTODO+tbdf5CGiHMVKwR0JDtZTLg0Y2OufUAJ+wcBHuagSp1C/tvIpU/cD8/51AdGQ=='
SESSION="0123456789abcdefghijklmnopqrstuvwxyzABCDEF"
ZERO_DIGEST="sha256:0000000000000000000000000000000000000000000000000000000000000000"
ANALYTICS_TOKEN="00000000000000000000000000000000"
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/arthurs-review-verify.XXXXXX")"
eval "$(scripts/image-tags.sh)"

# CI runners have Docker, not Apple `container`. Same commands, minus the flags
# that only size Apple's builder VM.
if ! command -v container >/dev/null 2>&1; then
  container() {
    case "$1" in
      system) return 0 ;;
      build)
        local args=()
        shift
        while (($#)); do
          case "$1" in
            --dns | -c | -m | --progress) shift 2 ;;
            *) args+=("$1"); shift ;;
          esac
        done
        docker build "${args[@]}"
        ;;
      *) docker "$@" ;;
    esac
  }
fi

started_at=$SECONDS
step() { printf '\n\033[1m▶ %s\033[0m (+%ss)\n' "$*" "$((SECONDS - started_at))"; }

image_exists() { container image inspect "$1" >/dev/null 2>&1; }

# Apple container (1.6.x) cannot pack a build context that contains a Unix socket
# anywhere, even under an ignored directory — and tools like CodeGraph keep a live
# daemon.sock in the repo. Build from a staged copy of the files git would ship.
CONTEXT="${TMPDIR:-/tmp}/arthurs-review-build-context"
stage_context() {
  rm -rf "${CONTEXT}"
  mkdir -p "${CONTEXT}"
  # (deleted-but-still-tracked paths are skipped)
  git ls-files -z --cached --others --exclude-standard \
    | perl -0 -ne 'chomp; print "$_\0" if -e' \
    | tar --null -T - -cf - | tar -xpf - -C "${CONTEXT}"
}

remove_stack() {
  container rm -f "${APP}" >/dev/null 2>&1 || true
  container volume rm "${VOLUME}" >/dev/null 2>&1 || true
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  jobs -p | xargs -r kill 2>/dev/null || true
  if [[ "${status}" != 0 && -n "${STACK_STARTED:-}" ]]; then
    container logs "${APP}" >"${LOG_DIR}/app.log" 2>&1 || true
    echo "Container logs: ${LOG_DIR}" >&2
  fi
  if [[ "${KEEP}" != 1 && -n "${STACK_STARTED:-}" ]]; then remove_stack; fi
  [[ "${status}" == 0 ]] && rm -rf "${LOG_DIR}"
  exit "${status}"
}
trap cleanup EXIT INT TERM

build_images() {
  # Builder resources must be passed on every build: a build that changes builder
  # options (e.g. --dns) recreates the builder VM, which defaults to 2 CPUs / 2 GB —
  # too little for `next build`, which then stalls instead of failing.
  local build=(container build --dns "${DNS}" -c "${BUILDER_CPUS}" -m "${BUILDER_MEMORY}" --progress plain)
  stage_context
  if ! image_exists "${REPO}:base-build-${BASE_TAG}"; then
    echo "base ${BASE_TAG} missing locally: compiling libvips (one-off, a few minutes)"
    "${build[@]}" -f docker/base.Dockerfile --target runtime -t "${REPO}:base-runtime-${BASE_TAG}" "${CONTEXT}/docker"
    "${build[@]}" -f docker/base.Dockerfile --target build -t "${REPO}:base-build-${BASE_TAG}" "${CONTEXT}/docker"
  fi
  "${build[@]}" -t "${APP_IMAGE}" \
    --build-arg "BASE_IMAGE=${REPO}" --build-arg "BASE_TAG=${BASE_TAG}" \
    --build-arg SITE_URL=https://blog.leesaitool.com \
    --build-arg "NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_TOKEN=${ANALYTICS_TOKEN}" \
    --build-arg "GIT_COMMIT_SHA=${COMMIT}" "${CONTEXT}"
}

# Run named checks concurrently; print the log of each one that fails.
run_parallel() {
  local names=() pids=() name failed=0 i
  while (($#)); do
    name="$1"; shift
    ("$1" >"${LOG_DIR}/${name}.log" 2>&1) &
    names+=("${name}"); pids+=("$!"); shift
  done
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then
      echo "  ✓ ${names[$i]}"
    else
      echo "  ✗ ${names[$i]}"; tail -60 "${LOG_DIR}/${names[$i]}.log" | sed 's/^/    /'; failed=1
    fi
  done
  return "${failed}"
}

lint() { pnpm lint; }
unit() { pnpm test; }

step "lint, unit tests$([[ "${SKIP_E2E}" == 1 ]] || echo ", image builds")"
if [[ "${SKIP_E2E}" == 1 ]]; then
  run_parallel lint lint unit unit
  step "done"
  exit 0
fi
container system status >/dev/null 2>&1 || container system start
run_parallel lint lint unit unit images build_images

step "starting app + worker"
remove_stack
if lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port ${PORT} is already in use; set LOCAL_VERIFY_PORT to a free port." >&2
  lsof -nP -iTCP:"${PORT}" -sTCP:LISTEN >&2 || true
  exit 1
fi
STACK_STARTED=1
container volume create "${VOLUME}" >/dev/null
# New volumes are root-owned; the image runs as `node`.
container run --rm --user root -v "${VOLUME}:/data" "${APP_IMAGE}" chown node:node /data >/dev/null

# The worker later runs *inside* the app container: each Apple container is its own VM, and SQLite locking/WAL shared
# memory does not work across VMs on one volume.
container run --rm -v "${VOLUME}:/data" -m 2g \
  -e DATA_DIR=/data -e SITE_URL=https://blog.leesaitool.com -e E2E_LISTING_FIXTURES=1 \
  -e ADMIN_PASSWORD_HASH="${ADMIN_HASH}" -e SESSION_SECRET="${SESSION}" \
  "${APP_IMAGE}" pnpm seed >"${LOG_DIR}/seed.log" 2>&1 || { cat "${LOG_DIR}/seed.log"; exit 1; }

container run -d --name "${APP}" -m 4g -c 4 -p "127.0.0.1:${PORT}:3000" -v "${VOLUME}:/data" \
  -e DATA_DIR=/data -e SITE_URL=https://blog.leesaitool.com \
  -e ADMIN_PASSWORD_HASH="${ADMIN_HASH}" -e SESSION_SECRET="${SESSION}" \
  -e LOGIN_RATE_LIMIT_MAX=100 -e WORKER_REVALIDATE_SECRET=e2e-worker-revalidate-secret \
  -e INTERNAL_APP_URL=http://127.0.0.1:3000 -e OTS_CLI_PATH=/bin/false \
  -e DEPLOY_COMMIT_SHA="${COMMIT}" -e IMAGE_DIGEST="${ZERO_DIGEST}" \
  "${APP_IMAGE}" >/dev/null

wait_until() {
  local what="$1" tries="$2"; shift 2
  for _ in $(seq 1 "${tries}"); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Timed out waiting for ${what}" >&2
  return 1
}
app_healthy() { curl -fsS --noproxy '*' "http://127.0.0.1:${PORT}/healthz" | grep -q '"ok":true'; }
wait_until "app /healthz" 120 app_healthy

container exec "${APP}" node -e '
  // Search segments Chinese with ICU; a small-icu Node would silently fall back to per-character words.
  const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment("学习机器")].map((part) => part.segment);
  if (words.join("/") !== "学习/机器") { console.error("Intl.Segmenter has no Chinese dictionary:", words); process.exit(1); }
  await import("sharp");
  if (!(await import("node:fs")).readFileSync("/proc/self/maps", "utf8").includes("/usr/lib/libvips.so.42")) { console.error("sharp is not using the HEVC-capable libvips"); process.exit(1); }
'
container exec -d "${APP}" pnpm jobs:work

jobs_settled() {
  [[ "$(container exec "${APP}" node -e '
    const db = new (require("better-sqlite3"))("/data/arthurs-review.sqlite3", { readonly: true });
    const pending = (type) => db.prepare("select count(*) as count from jobs where type = ? and status in (?, ?)").get(type, "queued", "running").count;
    console.log(pending("cache.invalidate"));
  ')" == "0" ]]
}
wait_until "cache invalidation jobs" 180 jobs_settled

step "Playwright"
# shellcheck disable=SC2086
NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
PLAYWRIGHT_BASE_URL="http://127.0.0.1:${PORT}" \
E2E_EXPECTED_SITE_URL=https://blog.leesaitool.com \
E2E_EXPECTED_COMMIT="${COMMIT}" \
E2E_EXPECTED_DIGEST="${ZERO_DIGEST}" \
E2E_ADMIN_PASSWORD=admin-password \
NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_TOKEN="${ANALYTICS_TOKEN}" \
  pnpm exec playwright test ${PLAYWRIGHT_ARGS:-}

step "all checks passed"
[[ "${KEEP}" == 1 ]] && echo "Stack left running at http://127.0.0.1:${PORT} (scripts/verify-local.sh cleans it up next run)"
exit 0
