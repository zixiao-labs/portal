#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

revision=${1:?Specify the Git commit to deploy}
digest=${2:?Specify the GHCR image digest}
[[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid Git commit.' >&2; exit 1; }
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid GHCR image digest.' >&2; exit 1; }
host=${DEPLOY_HOST:-zixiaolabs.com}
port=${DEPLOY_PORT:-22}
user=${DEPLOY_USER:-portal-deploy}
if [[ ! $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ || ! $port =~ ^[1-9][0-9]{0,4}$ ||
      $port -gt 65535 || ! $user =~ ^[a-z_][a-z0-9_-]*$ ]]; then
  echo 'Invalid deployment SSH host, port or user.' >&2
  exit 1
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bundle/registry"
required=(PORTAL_SECRET GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GITHUB_ORG_ID
  SMTP_HOST SMTP_USER SMTP_PASSWORD DATABASE_URL REDIS_URL)
for key in "${required[@]}"; do
  if [[ -z ${!key:-} ]]; then
    printf 'Missing %s.\n' "$key" >&2
    exit 1
  fi
done
for key in "${required[@]}" PORTAL_DATA_NETWORK PORTAL_ADMIN_EMAILS SMTP_PORT SMTP_TLS_MODE SMTP_FROM SMTP_FROM_NAME; do
  value=${!key:-}
  if [[ $value == *$'\n'* || $value == *$'\r'* ]]; then
    printf '%s must be a single-line value.\n' "$key" >&2
    exit 1
  fi
  printf '%s=%s\n' "$key" "$value" >> "$work/bundle/portal.env"
done
printf '%s\n' "${DEPLOY_SSH_KEY:?Missing DEPLOY_SSH_KEY}" > "$work/identity"
printf '%s\n' "${DEPLOY_SSH_KNOWN_HOSTS:?Missing DEPLOY_SSH_KNOWN_HOSTS}" > "$work/known_hosts"
cp scripts/deploy-portal.sh "$work/bundle/deploy.sh"

# Scope the read-only credentials to a single pull, outside the container env.
auth=$(printf '%s:%s' "${GHCR_USER:?Missing GHCR_USER}" "${GHCR_PULL_TOKEN:?Missing GHCR_PULL_TOKEN}" |
  base64 | tr -d '\n')
printf '{"auths":{"ghcr.io":{"auth":"%s"}}}\n' "$auth" > "$work/bundle/registry/config.json"
unset auth GHCR_PULL_TOKEN

# Only the validated commit and digest go in the remote command.
remote_command=$(cat <<'EOF'
set -eu
umask 077
# Docker installed via Snap cannot read the host's /tmp from its private mount namespace.
bundle=$(mktemp -d "$HOME/zixiao-portal-deploy.XXXXXXXX")
trap 'rm -rf -- "$bundle"' EXIT
trap 'exit 1' HUP INT TERM
tar -xf - -C "$bundle"
bash "$bundle/deploy.sh" "$bundle" "$revision" "$digest"
EOF
)
printf '[portal-deploy] Sending deployment files (no image archive) to %s@%s:%s for %s (%s).\n' \
  "$user" "$host" "$port" "$revision" "$digest"
COPYFILE_DISABLE=1 tar -cf - -C "$work/bundle" deploy.sh portal.env registry/config.json |
  ssh -F /dev/null -T -p "$port" -i "$work/identity" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o "UserKnownHostsFile=$work/known_hosts" -o GlobalKnownHostsFile=/dev/null \
    -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    "$user@$host" "revision=$revision; digest=$digest; $remote_command"
