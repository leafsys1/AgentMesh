#!/usr/bin/env bash
set -euo pipefail
umask 077
root="${1:?Specify installation root}"
kind="${2:-prod}"
case "$kind" in prod) db=team_hub;; qa) db=hub_qa;; *) exit 2;; esac
pg="$root/deploy/ubuntu-pg/root/usr/lib/postgresql/16/bin"
export LD_LIBRARY_PATH="$root/deploy/ubuntu-pg/root/usr/lib/x86_64-linux-gnu"
dest="$root/state/backups/$kind-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p -m 700 "$root/state/backups"
mkdir -m 700 "$dest"
"$pg/pg_dump" -h "$root/state/pg-socket" -p 15438 -U hub_root -Fc --no-owner "$db" > "$dest/database.dump"
# Objects committed before the database snapshot are immutable and retained.
# Uncommitted objects included here never become visible from the restored DB.
tar -C "$root/state/$kind" -czf "$dest/objects.tar.gz" objects
(
 cd "$dest"
 sha256sum database.dump objects.tar.gz > SHA256SUMS
)
printf '%s\n' "$dest"
