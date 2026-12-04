#!/usr/bin/env bash
# Désinstallation d'AstraPanel. Les données (apps, journaux) sont conservées sauf avec --purge.
set -euo pipefail

INSTALL_DIR="${ASTRA_DIR:-/opt/astrapanel}"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1
[ "$(id -u)" -eq 0 ] || { echo "Lancez ce script avec sudo." >&2; exit 1; }

systemctl disable --now astrapanel astrapanel-update.path astrapanel-reboot.path astrapanel-disk.path \
  astrapanel-shell.socket 2>/dev/null || true
rm -f /etc/systemd/system/astrapanel.service \
  /etc/systemd/system/astrapanel-update.service /etc/systemd/system/astrapanel-update.path \
  /etc/systemd/system/astrapanel-reboot.service /etc/systemd/system/astrapanel-reboot.path \
  /etc/systemd/system/astrapanel-disk.service /etc/systemd/system/astrapanel-disk.path \
  /etc/systemd/system/astrapanel-shell.socket /etc/systemd/system/astrapanel-shell@.service \
  /etc/sudoers.d/astrapanel /usr/local/bin/astrapanel-cli /usr/local/bin/astrapanel-update
systemctl daemon-reload

if [ "$PURGE" -eq 1 ]; then
  rm -rf "$INSTALL_DIR" /var/lib/astrapanel /var/log/astrapanel-update.log
  userdel astrapanel 2>/dev/null || true
  echo "AstraPanel et toutes ses données ont été supprimés."
else
  find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
  echo "AstraPanel est désinstallé. Vos données sont conservées dans $INSTALL_DIR/data"
  echo "(relancez avec --purge pour tout supprimer)."
fi
