#!/opt/awb/real/sh
# Overlay for /bin/bash and /bin/sh inside the operator sandbox.
# Unset platform credentials so Bash/printenv children cannot export them.
# Real interpreter lives at /opt/awb/real/{bash,sh} (bound from the host).
# Fail closed: no credential list means we cannot guarantee the strip, and a
# shell that refuses to start beats one that prints the platform's tokens.
if ! . /opt/awb/libexec/awb-secret-env.sh; then
  echo "awb-clean-shell: /opt/awb/libexec/awb-secret-env.sh unreadable" >&2
  exit 127
fi
awb_strip_secret_env

name="${0##*/}"
real="/opt/awb/real/${name}"
if [ ! -x "$real" ]; then
  case "$name" in
    bash) real="/opt/awb/real/bash" ;;
    sh|dash) real="/opt/awb/real/sh" ;;
    *) real="/opt/awb/real/sh" ;;
  esac
fi
exec "$real" "$@"
