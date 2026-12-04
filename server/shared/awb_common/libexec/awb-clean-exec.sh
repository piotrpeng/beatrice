#!/opt/awb/real/sh
# Generic overlay: strip platform credentials, then exec the real binary
# whose basename matches $0 (bound under /opt/awb/real/).
# Fail closed: no credential list means we cannot guarantee the strip, and a
# shell that refuses to start beats one that prints the platform's tokens.
if ! . /opt/awb/libexec/awb-secret-env.sh; then
  echo "awb-clean-exec: /opt/awb/libexec/awb-secret-env.sh unreadable" >&2
  exit 127
fi
awb_strip_secret_env

name="${0##*/}"
real="/opt/awb/real/${name}"
if [ ! -x "$real" ]; then
  case "$name" in
    bash) real="/opt/awb/real/bash" ;;
    sh|dash) real="/opt/awb/real/sh" ;;
    python|python3) real="/opt/awb/real/python3" ;;
    *)
      echo "awb-clean-exec: missing real binary for $name" >&2
      exit 127
      ;;
  esac
fi
exec "$real" "$@"
