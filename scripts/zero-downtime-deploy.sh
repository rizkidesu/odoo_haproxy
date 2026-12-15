#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

HTTP_PORT="${HTTP_PORT:-18080}"
STATS_PORT="${STATS_PORT:-17000}"
DRAIN_TIMEOUT="${DRAIN_TIMEOUT:-30}"
WAIT_TIMEOUT="${WAIT_TIMEOUT:-120}"
HAPROXY_RISE_TIMEOUT="${HAPROXY_RISE_TIMEOUT:-30}"

log()  { printf '[%s] [INFO]  %s\n' "$(date '+%H:%M:%S')" "$*"; }
warn() { printf '[%s] [WARN]  %s\n' "$(date '+%H:%M:%S')" "$*" >&2; }
err()  { printf '[%s] [ERROR] %s\n' "$(date '+%H:%M:%S')" "$*" >&2; }

usage() {
  cat <<'EOF'
Usage:
  ./scripts/zero-downtime-deploy.sh rolling [--build] [--skip-cron]
  ./scripts/zero-downtime-deploy.sh addons <db_name> <module_csv>
  ./scripts/zero-downtime-deploy.sh reload-haproxy
  ./scripts/zero-downtime-deploy.sh status

Modes:
  rolling         Graceful drain + rolling recreate odoo-web-1 -> odoo-web-2 (-> odoo-cron).
                  Options:
                    --build      Rebuild image odoo18-ha:18.0 (--network=host) before rollout.
                    --skip-cron  Do not recreate odoo-cron after web nodes finish.
  addons          Stop odoo-cron, run Odoo module upgrade (-u <module_csv> --stop-after-init),
                  perform zero-downtime rolling recreate of web nodes, then start odoo-cron.
  reload-haproxy  Validate config/haproxy.cfg and send SIGUSR2 for seamless HAProxy reload.
  status          Display Docker Compose status and HAProxy backend state/session counts.

Environment overrides:
  HTTP_PORT (default: 18080), STATS_PORT (default: 17000),
  DRAIN_TIMEOUT (default: 30), WAIT_TIMEOUT (default: 120).
EOF
}

haproxy_socket_cmd() {
  local cmd="$1"
  docker compose exec -T haproxy sh -c "printf '%s\n' \"$cmd\" | nc 127.0.0.1 9999" 2>/dev/null
}

haproxy_stats_csv() {
  local out=""
  if out="$(haproxy_socket_cmd "show stat")" && [[ "$out" == *"# pxname,svname,"* ]]; then
    printf '%s\n' "$out"
    return 0
  fi
  curl -fsS "http://127.0.0.1:${STATS_PORT}/stats;csv"
}

get_backend_field() {
  local backend="$1"
  local server="$2"
  local col="$3"
  haproxy_stats_csv | awk -F',' -v b="$backend" -v s="$server" -v c="$col" \
    '$1 == b && $2 == s { print $c }'
}

ensure_haproxy_socket() {
  local info=""
  info="$(haproxy_socket_cmd "show info" || true)"
  if [[ "$info" == *"Name:"* ]]; then
    return 0
  fi
  warn "HAProxy Runtime API (127.0.0.1:9999) belum aktif; mencoba hot-reload HAProxy..."
  reload_haproxy
  info="$(haproxy_socket_cmd "show info" || true)"
  if [[ "$info" != *"Name:"* ]]; then
    err "Runtime socket HAProxy tetap belum aktif. Jika config/haproxy.cfg diganti inode-nya, jalankan sekali: docker compose up -d --no-deps --force-recreate haproxy"
    exit 1
  fi
}

wait_backend_up() {
  local server="$1"
  local timeout_sec="$2"
  local elapsed=0
  while (( elapsed < timeout_sec )); do
    local http_state ws_state
    http_state="$(get_backend_field "odoo_http_back" "$server" 18 || true)"
    ws_state="$(get_backend_field "odoo_ws_back" "$server" 18 || true)"
    if [[ "$http_state" == "UP" && "$ws_state" == "UP" ]]; then
      return 0
    fi
    sleep 1
    (( elapsed += 1 ))
  done
  return 1
}

drain_node() {
  local server="$1"
  log "Menandai $server ke mode DRAIN di HAProxy (odoo_http_back & odoo_ws_back)..."
  haproxy_socket_cmd "set server odoo_http_back/${server} state drain" >/dev/null
  haproxy_socket_cmd "set server odoo_ws_back/${server} state drain" >/dev/null

  local elapsed=0
  while (( elapsed < DRAIN_TIMEOUT )); do
    local scur
    scur="$(get_backend_field "odoo_http_back" "$server" 5 || echo "0")"
    if [[ "${scur:-0}" == "0" ]]; then
      log "Seluruh sesi HTTP aktif pada $server selesai dikuras (scur=0)."
      return 0
    fi
    log "Menunggu $scur sesi HTTP aktif pada $server selesai (${elapsed}/${DRAIN_TIMEOUT}s)..."
    sleep 1
    (( elapsed += 1 ))
  done
  warn "Batas tunggu drain (${DRAIN_TIMEOUT}s) tercapai pada $server; melanjutkan dengan SIGTERM grace period (60s)."
}

ready_node() {
  local server="$1"
  haproxy_socket_cmd "set server odoo_http_back/${server} state ready" >/dev/null
  haproxy_socket_cmd "set server odoo_ws_back/${server} state ready" >/dev/null
}

update_single_web_node() {
  local target="$1"
  local peer="$2"

  log "Memastikan node pendamping ($peer) berstatus UP sebelum menyentuh $target..."
  if ! wait_backend_up "$peer" "$HAPROXY_RISE_TIMEOUT"; then
    err "Aborted: node pendamping $peer tidak berstatus UP di HAProxy. Rollout dibatalkan demi mencegah downtime!"
    exit 1
  fi

  drain_node "$target"

  log "Merecreate $target dan menunggu Docker healthcheck healthy (--no-deps --wait --wait-timeout ${WAIT_TIMEOUT})..."
  if ! docker compose up -d --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" --force-recreate "$target"; then
    err "Fail-fast: $target gagal mencapai status healthy! Traffic tetap dilayani oleh $peer."
    err "Cek log dengan: docker compose logs --tail=80 $target"
    exit 1
  fi

  log "Mengaktifkan kembali $target ke state READY di HAProxy..."
  ready_node "$target"

  log "Menunggu HAProxy menandai $target kembali UP..."
  if ! wait_backend_up "$target" "$HAPROXY_RISE_TIMEOUT"; then
    err "Fail-fast: $target sudah healthy di Docker namun belum UP di HAProxy dalam ${HAPROXY_RISE_TIMEOUT}s."
    exit 1
  fi

  curl -fsS "http://127.0.0.1:${HTTP_PORT}/web/health" >/dev/null
  log "Node $target berhasil diperbarui dan kembali melayani traffic (HTTP 200)."
}

reload_haproxy() {
  local host_hash container_hash
  host_hash="$(sha256sum config/haproxy.cfg | awk '{print $1}')"
  container_hash="$(docker compose exec -T haproxy sha256sum /usr/local/etc/haproxy/haproxy.cfg | awk '{print $1}')"

  if [[ "$host_hash" != "$container_hash" ]]; then
    warn "Inode bind-mount config/haproxy.cfg berubah di host (editor atomic save)."
    warn "Jalankan recreate satu kali untuk menyinkronkan inode: docker compose up -d --no-deps --force-recreate haproxy"
    exit 1
  fi

  log "Memvalidasi sintaks konfigurasi HAProxy..."
  docker compose exec -T haproxy haproxy -c -V -f /usr/local/etc/haproxy/haproxy.cfg

  log "Mengirim sinyal SIGUSR2 ke master-worker HAProxy (seamless reload)..."
  docker compose kill -s USR2 haproxy
  sleep 1
  curl -fsS "http://127.0.0.1:${HTTP_PORT}/web/health" >/dev/null || true
  log "Hot-reload HAProxy selesai tanpa memutus koneksi aktif."
}

run_rolling() {
  local do_build=false
  local skip_cron=false

  while (( $# > 0 )); do
    case "$1" in
      --build) do_build=true ;;
      --skip-cron) skip_cron=true ;;
      -h|--help) usage; exit 0 ;;
      *) err "Opsi tidak dikenal: $1"; usage; exit 1 ;;
    esac
    shift
  done

  if [[ "$do_build" == "true" ]]; then
    log "Membuild image odoo18-ha:18.0 sebelum menyentuh container aktif..."
    docker build --network=host -t odoo18-ha:18.0 .
  fi

  ensure_haproxy_socket

  update_single_web_node "odoo-web-1" "odoo-web-2"
  update_single_web_node "odoo-web-2" "odoo-web-1"

  if [[ "$skip_cron" == "false" ]]; then
    log "Memperbarui layanan odoo-cron..."
    docker compose up -d --no-deps --force-recreate odoo-cron
  fi

  log "Zero-downtime rolling deployment selesai dengan sukses!"
  show_status
}

run_addons_upgrade() {
  if (( $# < 2 )); then
    err "Mode 'addons' membutuhkan <db_name> dan <module_csv>."
    usage
    exit 1
  fi
  local db_name="$1"
  local modules="$2"

  ensure_haproxy_socket

  log "Menghentikan sementara odoo-cron sebelum migrasi modul '$modules' pada DB '$db_name'..."
  docker compose stop odoo-cron

  cleanup_cron() {
    warn "Migrasi gagal; menyalakan kembali odoo-cron..."
    docker compose start odoo-cron || true
  }
  trap cleanup_cron ERR

  log "Menjalankan upgrade modul Odoo pada container sementara..."
  docker compose run --rm --no-deps odoo-web-1 \
    odoo -c /etc/odoo/odoo.conf -d "$db_name" -u "$modules" --stop-after-init

  trap - ERR

  update_single_web_node "odoo-web-1" "odoo-web-2"
  update_single_web_node "odoo-web-2" "odoo-web-1"

  log "Menyalakan kembali odoo-cron..."
  docker compose up -d --no-deps --force-recreate odoo-cron

  log "Upgrade modul '$modules' pada '$db_name' selesai tanpa downtime web!"
  show_status
}

show_status() {
  log "Status container Docker Compose:"
  docker compose ps
  echo ""
  log "Status backend HAProxy (pxname, svname, scur, status):"
  haproxy_stats_csv | awk -F',' '
    $1 ~ /^(odoo_http_back|odoo_ws_back|pg_primary)$/ && $2 !~ /^(FRONTEND|BACKEND)$/ {
      printf "  %-16s %-14s scur=%-4s status=%s\n", $1, $2, $5, $18
    }
  '
}

main() {
  local mode="${1:-rolling}"
  if (( $# > 0 )); then
    shift
  fi

  case "$mode" in
    rolling)        run_rolling "$@" ;;
    addons)         run_addons_upgrade "$@" ;;
    reload-haproxy) reload_haproxy ;;
    status)         show_status ;;
    -h|--help|help) usage ;;
    *)              err "Mode tidak dikenal: $mode"; usage; exit 1 ;;
  esac
}

main "$@"
