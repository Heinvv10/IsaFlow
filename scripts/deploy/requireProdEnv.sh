#!/bin/bash
# Sourced by scripts/deploy.sh. A release must never create the production
# settings file: the only file it could copy is the workspace .env.local,
# which points at the development database. A missing file stops the release.
# The file is velo:velo 0600, so the deploy user checks it through sudo.
require_prod_env_file() {
  local dir="$1"
  if ! sudo -n test -f "$dir/.env.local"; then
    echo "ERROR: $dir/.env.local is missing. The production settings file is never copied from the workspace (it would point the live app at the development database). Restore it from its backup, then deploy again." >&2
    exit 1
  fi
}
