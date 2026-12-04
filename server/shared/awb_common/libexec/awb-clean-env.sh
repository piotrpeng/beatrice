#!/opt/awb/real/sh
# Overlay for /usr/bin/env. Strip platform credentials from the inherited env
# before env walks PATH / prints variables.
# Fail closed: no credential list means we cannot guarantee the strip, and a
# shell that refuses to start beats one that prints the platform's tokens.
if ! . /opt/awb/libexec/awb-secret-env.sh; then
  echo "awb-clean-env: /opt/awb/libexec/awb-secret-env.sh unreadable" >&2
  exit 127
fi
awb_strip_secret_env
exec /opt/awb/real/env "$@"
