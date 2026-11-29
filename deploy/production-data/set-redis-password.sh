#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"

if [[ ! -t 0 ]]; then
  echo 'Use a private interactive Workbench terminal.' >&2
  exit 1
fi
set +x
read -rsp 'Redis password (64 lowercase hex characters): ' password
printf '\n'
read -rsp 'Repeat Redis password: ' confirmation
printf '\n'
if [[ ! $password =~ ^[0-9a-f]{64}$ || $password != "$confirmation" ]]; then
  echo 'Passwords do not match or are not 64 lowercase hex characters.' >&2
  exit 1
fi
digest=$(printf '%s' "$password" | sha256sum)
unset password confirmation
temporary=$(mktemp redis/.users.acl.XXXXXXXX)
trap 'rm -f -- "$temporary"' EXIT
printf 'user default reset off\nuser portal reset on #%s ~portal:docs:v1:* +hello +ping +get +set +client|setinfo\n' \
  "${digest%% *}" > "$temporary"
# The Redis user can read the read-only bind mount; the host parent is 0700.
chmod 0644 "$temporary"
mv -f -- "$temporary" redis/users.acl
echo 'Redis password hash saved. Run docker compose restart redis to load it.'
