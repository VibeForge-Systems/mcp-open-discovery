#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Lists every file of an Ubuntu install that root reads as code or configuration, or runs, and that
# the service account could change. Prints nothing and exits 0 when there is none.
#
#   sudo ./scripts/check_install_ownership.sh
#
# The installer runs it at the end of every run. Exit status: 0 none, 1 it listed some, 2 it could
# not look.

set -euo pipefail

APP_USER="mcpod"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/app_tree.sh
. "${SCRIPT_DIR}/lib/app_tree.sh"

[[ $EUID -eq 0 ]] || { echo "must run as root (use sudo)" >&2; exit 2; }
id -u "$APP_USER" &>/dev/null || { echo "no account ${APP_USER} on this host" >&2; exit 2; }

found="$(app_tree_writable_by "$APP_USER" \
	/opt/mcp-open-discovery \
	/etc/mcp-open-discovery \
	/etc/systemd/system/mcp-open-discovery.service \
	/etc/systemd/system/mcp-open-discovery.service.d \
	/usr/local/share/mcp-open-discovery \
	/usr/local/sbin/od-deploy \
	/usr/local/sbin/od-deploy-push \
	/etc/sudoers.d/od-deploy \
	/srv/od-deploy/mcp-open-discovery.git/hooks \
	/var/lib/od-deploy)" || { echo "could not look at every path" >&2; exit 2; }
[[ -n "$found" ]] || exit 0
printf '%s\n' "$found"
exit 1
