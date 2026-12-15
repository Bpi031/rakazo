#!/usr/bin/env bash
# Install only the narrow host broker; never format or repartition a filesystem.
set -euo pipefail
[[ $EUID == 0 && $# == 2 ]] || { echo 'Usage: sudo bash install.sh /srv/rost-data /srv/rost-storage-control' >&2; exit 2; }
DATA="$1" CONTROL="$2"
for value in "$DATA" "$CONTROL"; do
  [[ "$value" =~ ^/[A-Za-z0-9_/-]+$ && "$value" != / && "$value" != *'/../'* ]] || exit 2
done
[[ -d "$DATA" && "$(readlink -f "$DATA")" == "$DATA" ]] || exit 2
[[ "$(findmnt -T "$DATA" -n -o FSTYPE)" == xfs ]] || { echo 'Operator-provided XFS with prjquota required; no disk was modified.' >&2; exit 1; }
HERE="$(cd -- "$(dirname -- "$0")" && pwd)"
command -v cc >/dev/null
command -v xfs_quota >/dev/null
install -d -m 0755 /opt/rost-team-storage
cc -O2 -Wall -Wextra -Werror "$HERE/quota_kernel.c" -o /opt/rost-team-storage/quota-kernel
/opt/rost-team-storage/quota-kernel state "$DATA" 1000000 >/dev/null
install -m 0644 "$HERE/broker.py" /opt/rost-team-storage/broker.py
install -d -o 0 -g 1000 -m 0750 "$CONTROL" "$CONTROL/mappings"
UNIT=/etc/systemd/system/rost-team-storage.service
[[ ! -e "$UNIT" ]] || { echo 'Existing service configuration retained; review it before updating.' >&2; exit 1; }
printf '%s\n' '[Unit]' 'Description=Rost narrow project-quota broker' 'After=local-fs.target' \
  "RequiresMountsFor=$DATA $CONTROL" '[Service]' 'Type=simple' \
  "ExecStart=/usr/bin/python3 -I /opt/rost-team-storage/broker.py --data $DATA --control $CONTROL --kernel /opt/rost-team-storage/quota-kernel" \
  'UMask=0027' 'Restart=on-failure' 'NoNewPrivileges=true' 'PrivateTmp=true' \
  'ProtectSystem=strict' 'ProtectHome=true' "ReadWritePaths=$DATA $CONTROL" \
  '[Install]' 'WantedBy=multi-user.target' | install -m 0644 /dev/stdin "$UNIT"
systemctl daemon-reload
systemctl enable --now rost-team-storage.service
systemctl is-active --quiet rost-team-storage.service
echo 'Broker installed. Agent computers must never mount its socket or control directory.'
