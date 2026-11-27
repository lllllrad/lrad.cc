#!/usr/bin/env bash
set -euo pipefail

mkdir -p .run
exec 9>.run/service.lock
flock 9

pid_file=.run/server.pid
log_file=.run/server.log
server="$PWD/src/server.ts"

running() {
    [[ -f "$pid_file" ]] || return 1
    read -r pid < "$pid_file" || return 1
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
    grep -Fzxq "$server" "/proc/$pid/cmdline" 2>/dev/null
}

case "${1:-}" in
    start)
        if running; then
            printf 'Already running (PID %s).\n' "$pid"
            exit 0
        fi
        if [[ ! -f dist/index.html ]]; then
            printf 'Build first: just build\n' >&2
            exit 1
        fi
        : > "$log_file"
        nohup node "$server" </dev/null >"$log_file" 2>&1 9>&- &
        pid=$!
        printf '%s\n' "$pid" > "$pid_file"
        for ((attempt = 0; attempt < 50; attempt++)); do
            if grep -q '^Listening on ' "$log_file"; then
                cat "$log_file"
                exit 0
            fi
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.05
        done
        if running; then kill "$pid"; fi
        rm -f "$pid_file"
        cat "$log_file" >&2
        exit 1
        ;;
    stop)
        if running; then
            kill "$pid"
            for ((attempt = 0; attempt < 50; attempt++)); do
                running || break
                sleep 0.05
            done
            if running; then
                printf 'Still stopping (PID %s).\n' "$pid" >&2
                exit 1
            fi
        fi
        rm -f "$pid_file"
        ;;
    *) printf 'Usage: %s start|stop\n' "$0" >&2; exit 2 ;;
esac
