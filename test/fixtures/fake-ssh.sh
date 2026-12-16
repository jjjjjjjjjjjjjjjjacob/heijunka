#!/bin/sh
# Test stand-in for ssh (HEIJUNKA_SSH). It drops the -o options and the host, then runs the remote
# command with a second heijunka home, the way sshd runs it on the other machine.
#   FAKE_SSH_HOME           HOME on the "other machine" (its .local/bin/heijunka runs this checkout)
#   FAKE_SSH_HEIJUNKA_HOME  HEIJUNKA_HOME on the "other machine"
#   FAKE_SSH_LABEL          its host label
#   FAKE_SSH_EXIT           fail like ssh does for an unreachable host
#   FAKE_SSH_MEASURE_FILE   its measured load and memory (HEIJUNKA_MEASURE_FILE there)
#   FAKE_SSH_MUX_FULL       the shared master is at MaxSessions: a call without "-S none" is refused
#   FAKE_SSH_LOG            append "mux" or "own" per call
#   FAKE_SSH_OPTS_LOG       append "<the -o and -S words> :: <remote command>", one line per call
#   FAKE_SSH_DROP_PUSHES    a file that holds a count: while it is above 0, a git push writes its ref
#                           there, then the connection drops (ssh exit 255), and the count goes down
#   FAKE_SSH_DROP_UPDATES   the same for a git update-ref: the connection drops before it runs
if [ -n "$FAKE_SSH_EXIT" ]; then
  echo "ssh: connect to host port 22: Connection refused" >&2
  exit "$FAKE_SSH_EXIT"
fi
conn=mux
opts=""
while [ "$1" = "-o" ] || [ "$1" = "-S" ]; do
  if [ "$1" = "-S" ] && [ "$2" = "none" ]; then conn=own; fi
  opts="$opts $1 $2"
  shift 2
done
shift
if [ -n "$FAKE_SSH_LOG" ]; then echo "$conn" >> "$FAKE_SSH_LOG"; fi
if [ -n "$FAKE_SSH_OPTS_LOG" ]; then printf '%s :: %s\n' "${opts# }" "$1" >> "$FAKE_SSH_OPTS_LOG"; fi
if [ -n "$FAKE_SSH_MUX_FULL" ] && [ "$conn" = mux ]; then
  echo "mux_client_request_session: session request failed: Session open refused by peer" >&2
  exit 255
fi
HEIJUNKA_MEASURE_FILE="${FAKE_SSH_MEASURE_FILE:-$HEIJUNKA_MEASURE_FILE}"
export HOME="$FAKE_SSH_HOME" HEIJUNKA_HOME="$FAKE_SSH_HEIJUNKA_HOME" HEIJUNKA_HOST_LABEL="$FAKE_SSH_LABEL" HEIJUNKA_MEASURE_FILE
case "$1" in
  git-receive-pack*)
    left=$(cat "${FAKE_SSH_DROP_PUSHES:-/dev/null}")
    if [ "${left:-0}" -gt 0 ]; then
      echo $((left - 1)) > "$FAKE_SSH_DROP_PUSHES"
      /bin/sh -c "$1"
      echo "Connection to far closed by remote host." >&2
      exit 255
    fi ;;
  *update-ref*)
    left=$(cat "${FAKE_SSH_DROP_UPDATES:-/dev/null}")
    if [ "${left:-0}" -gt 0 ]; then
      echo $((left - 1)) > "$FAKE_SSH_DROP_UPDATES"
      echo "Connection to far closed by remote host." >&2
      exit 255
    fi ;;
esac
exec /bin/sh -c "$1"
