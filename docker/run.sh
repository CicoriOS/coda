#!/bin/sh
# Run the patched omp (installed as `coda`) in a throwaway container: nothing from the host home is mounted, and state lives in a tmpfs
# (gone on exit). Usage: docker/run.sh [coda args...]    e.g. docker/run.sh        (opens the TUI)
# Env: CICORI_BIN (default packages/coding-agent/dist/coda, built by docker/build.sh),
#      STATE=<volume> keeps ~/.cicori across runs.
#
# Coda keeps its state in ~/.cicori (PI_CONFIG_DIR) and never touches ~/.omp.
# omp only emits OSC 8 hyperlinks (Ctrl+click, copy link) on terminals it recognises from identity variables
# (TERM_PROGRAM, KITTY_WINDOW_ID, ...), which are forwarded below. VTE terminals (GNOME Terminal, Xfce Terminal) are
# not recognised at all, and a bare `-e TERM` container looks like an unknown one, so links are forced on by default
# (PI_FORCE_HYPERLINKS=1); a terminal without OSC 8 support ignores the sequence. PI_NO_HYPERLINKS=1 on the host wins.
set -e
CICORI_BIN=${CICORI_BIN:-$(cd "$(dirname "$0")/.." && pwd)/packages/coding-agent/dist/coda}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOME_MOUNT=${STATE:+-v $STATE:/home/t}
[ -z "$HOME_MOUNT" ] && HOME_MOUNT="--tmpfs /home/t:exec,mode=1777"
TERM_ENV=""
for v in TERM_PROGRAM TERM_PROGRAM_VERSION LC_TERMINAL KITTY_WINDOW_ID GHOSTTY_RESOURCES_DIR WEZTERM_PANE ITERM_SESSION_ID \
         VSCODE_PID ALACRITTY_WINDOW_ID WT_SESSION VTE_VERSION KONSOLE_VERSION TERM_FEATURES COLORTERM \
         PI_FORCE_HYPERLINKS PI_NO_HYPERLINKS; do
  eval "val=\${$v:-}"
  [ -n "$val" ] && TERM_ENV="$TERM_ENV -e $v=$val"
done
[ -z "${PI_FORCE_HYPERLINKS:-}" ] && [ -z "${PI_NO_HYPERLINKS:-}" ] && TERM_ENV="$TERM_ENV -e PI_FORCE_HYPERLINKS=1"
# shellcheck disable=SC2086
exec docker run --rm -it --network host \
  -v "$CICORI_BIN":/usr/local/bin/coda:ro -v "$ROOT":/coda:ro \
  $HOME_MOUNT -e HOME=/home/t -e TERM="${TERM:-xterm-256color}" $TERM_ENV \
  -e PI_CONFIG_DIR=.cicori -e PI_NATIVES_DIR=/home/t/.cicori/natives \
  -w /tmp --entrypoint sh coda-build -c '
    mkdir -p /home/t/.cicori/agent
    PI_CODING_AGENT_DIR=/home/t/.cicori/agent bun /coda/scripts/seed-config.ts /coda/plugin/omp-extension/index.ts
    exec coda "$@"' sh "$@"
