#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Bare-metal installer for MCP Open Discovery 3.0 on Ubuntu 26.04 LTS.
#
# Installs system dependencies, builds the typed runtime and blessed plugins,
# provisions a local RabbitMQ broker, and registers a systemd service that runs
# as a dedicated unprivileged user. This is the non-Docker deployment path; for
# containers use docker/compose.yml instead.
#
# Layout:
#   /opt/mcp-open-discovery          application (read-only at runtime)
#   /var/lib/mcp-open-discovery      data dir, plugin store, plugin DB
#   /etc/mcp-open-discovery          server.env (holds generated secrets, 0640)
#
# Re-running is safe: generated secrets are read back from an existing
# server.env rather than regenerated, so the credentials store stays readable.

set -euo pipefail

CYAN='\033[0;36m'
YELLOW='\033[1;33m'
GREEN='\033[0;32m'
GRAY='\033[0;37m'
RED='\033[0;31m'
NC='\033[0m'

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"

APP_USER="mcpod"
APP_DIR="/opt/mcp-open-discovery"
DATA_DIR="/var/lib/mcp-open-discovery"
ENV_DIR="/etc/mcp-open-discovery"
ENV_FILE="${ENV_DIR}/server.env"
SERVICE_NAME="mcp-open-discovery"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

REPO_URL="https://github.com/nagual69/mcp_open_discovery_3_0.git"
REPO_REF="main"
HTTP_PORT="6270"
HTTP_BIND="127.0.0.1"
AMQP_USER="mcp"

FORCE_CLONE=false
WITH_AMQP=true
START_SERVICE=true

SNMP_MIBS=(SNMPv2-MIB IF-MIB IP-MIB HOST-RESOURCES-MIB SNMP-FRAMEWORK-MIB)
MIB_BASE_URL="https://raw.githubusercontent.com/librenms/librenms/master/mibs"

APT_PACKAGES=(
	ca-certificates curl wget git rsync openssl
	nodejs npm
	build-essential python3
	nmap libcap2-bin
	snmp
	# arp/ifconfig/netstat/route come from net-tools, which is not installed by
	# default on modern Ubuntu; four net-utils tools depend on them.
	whois iputils-ping net-tools
)

step() { echo -e "\n${CYAN}==> $*${NC}"; }
info() { echo -e "${GRAY}    $*${NC}"; }
ok()   { echo -e "${GREEN}    ✓ $*${NC}"; }
warn() { echo -e "${YELLOW}    ! $*${NC}"; }
die()  { echo -e "${RED}error: $*${NC}" >&2; exit 1; }

usage() {
	echo -e "${CYAN}MCP Open Discovery 3.0 — Ubuntu bare-metal installer${NC}"
	echo
	echo "Usage:"
	echo "  sudo ./scripts/install_ubuntu.sh                    # install from this checkout"
	echo "  sudo ./scripts/install_ubuntu.sh --clone            # fetch a fresh copy from GitHub"
	echo "  sudo ./scripts/install_ubuntu.sh --bind 0.0.0.0     # expose beyond loopback (see warning)"
	echo "  sudo ./scripts/install_ubuntu.sh --no-amqp          # HTTP only, skip RabbitMQ"
	echo
	echo "Options:"
	echo "  --clone            Clone from GitHub even when run inside a checkout"
	echo "  --repo URL         Repository to clone (default: ${REPO_URL})"
	echo "  --ref REF          Branch or tag to check out (default: ${REPO_REF})"
	echo "  --port N           HTTP listen port (default: ${HTTP_PORT})"
	echo "  --bind ADDR        HTTP bind address (default: ${HTTP_BIND})"
	echo "  --no-amqp          Skip RabbitMQ install and disable the AMQP transport"
	echo "  --no-start         Install the unit but leave it stopped and disabled"
	echo "  -h, --help         Show this help"
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--clone)    FORCE_CLONE=true; shift ;;
		--repo)     REPO_URL="${2:?--repo needs a URL}"; shift 2 ;;
		--ref)      REPO_REF="${2:?--ref needs a ref}"; shift 2 ;;
		--port)     HTTP_PORT="${2:?--port needs a number}"; shift 2 ;;
		--bind)     HTTP_BIND="${2:?--bind needs an address}"; shift 2 ;;
		--no-amqp)  WITH_AMQP=false; shift ;;
		--no-start) START_SERVICE=false; shift ;;
		-h|--help)  usage; exit 0 ;;
		*)          die "unknown option: $1 (try --help)" ;;
	esac
done

# Run a command as the service account. runuser does not set HOME for a
# non-login shell, and npm needs one for its cache.
as_app_user() {
	runuser -u "$APP_USER" -- env HOME="$DATA_DIR" "$@"
}

# Read a key back from an existing env file so re-runs preserve secrets.
existing_env_value() {
	[[ -f "$ENV_FILE" ]] || return 0
	sed -n "s/^${1}=//p" "$ENV_FILE" | head -n1
}

# ---------------------------------------------------------------- preflight --

step "Preflight"

[[ $EUID -eq 0 ]] || die "must run as root (use sudo)"

if [[ -r /etc/os-release ]]; then
	# shellcheck disable=SC1091
	. /etc/os-release
	[[ "${ID:-}" == "ubuntu" ]] || warn "designed for Ubuntu; found '${ID:-unknown}' — continuing anyway"
	info "host: ${PRETTY_NAME:-unknown}"
fi

if [[ "$HTTP_BIND" != "127.0.0.1" && "$HTTP_BIND" != "localhost" ]]; then
	warn "binding to ${HTTP_BIND} exposes the server beyond loopback."
	warn "OAuth ships disabled (OAUTH_ENABLED=false), so /mcp would be unauthenticated."
	warn "Enable OAuth in ${ENV_FILE} or firewall port ${HTTP_PORT} before exposing this host."
fi

# --------------------------------------------------------------- system deps --

step "Installing system packages"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq "${APT_PACKAGES[@]}"
ok "installed ${#APT_PACKAGES[@]} package groups"

node_version="$(node --version)"
info "node ${node_version} / npm $(npm --version)"
# package.json requires >=22; Ubuntu 26.04 ships 22.x, so the distro build is
# sufficient and no third-party Node repository is needed.
if ! node -e 'process.exit(parseInt(process.versions.node,10) >= 22 ? 0 : 1)'; then
	die "node ${node_version} is too old; MCP Open Discovery 3.0 requires >= 22"
fi

# nmap's SYN scan (-sS --privileged) needs raw sockets. File capabilities let
# the unprivileged service account run it without setuid root.
if setcap cap_net_raw,cap_net_admin,cap_net_bind_service+eip /usr/bin/nmap 2>/dev/null; then
	ok "granted raw-socket capabilities to /usr/bin/nmap"
else
	warn "setcap on /usr/bin/nmap failed; SYN scans will fall back to TCP connect"
fi

# ---------------------------------------------------------------- snmp mibs --

step "Configuring SNMP MIBs"

mkdir -p /etc/snmp /usr/share/snmp/mibs
echo 'mibs +ALL' > /etc/snmp/snmp.conf

for mib in "${SNMP_MIBS[@]}"; do
	target="/usr/share/snmp/mibs/${mib}"
	if [[ -s "$target" ]]; then
		info "${mib} already present"
		continue
	fi
	if wget -q --timeout=30 --tries=3 "${MIB_BASE_URL}/${mib}" -O "$target"; then
		info "fetched ${mib}"
	else
		# Match the container image: a missing MIB degrades output but must not
		# abort the install.
		rm -f "$target"
		warn "could not fetch ${mib} — SNMP output will show numeric OIDs"
	fi
done

# --------------------------------------------------------- account and dirs --

step "Creating service account and directories"

if id -u "$APP_USER" &>/dev/null; then
	info "user ${APP_USER} already exists"
else
	useradd --system --home-dir "$DATA_DIR" --create-home --shell /usr/sbin/nologin "$APP_USER"
	ok "created system user ${APP_USER}"
fi

mkdir -p "$APP_DIR" "$DATA_DIR/plugins" "$ENV_DIR"
chown -R "$APP_USER:$APP_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"
ok "prepared ${APP_DIR}, ${DATA_DIR}, ${ENV_DIR}"

# -------------------------------------------------------------------- source --

step "Staging application source"

repo_root=""
if [[ "$FORCE_CLONE" == false ]] \
	&& git -C "$SCRIPT_DIR" rev-parse --show-toplevel &>/dev/null \
	&& [[ -f "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)/package.json" ]]; then
	repo_root="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
	info "installing from local checkout: ${repo_root}"
fi

if [[ "$repo_root" == "$APP_DIR" ]]; then
	# Already running from the installed tree (a re-run in place). Nothing to
	# stage — syncing a directory onto itself with --delete would be destructive.
	info "already running from ${APP_DIR}; skipping staging"
elif [[ -n "$repo_root" ]]; then
	# --delete keeps the target a faithful mirror across re-runs; node_modules
	# and build output are excluded so they are rebuilt natively on this host.
	rsync -a --delete \
		--exclude '.git' \
		--exclude 'node_modules' \
		--exclude 'dist-ts' \
		--exclude 'plugins/src/*/dist' \
		"${repo_root}/" "${APP_DIR}/"
	ok "synced working copy to ${APP_DIR}"
else
	if [[ -d "${APP_DIR}/.git" ]]; then
		info "refreshing existing clone at ${APP_DIR}"
		git -C "$APP_DIR" remote set-url origin "$REPO_URL"
		git -C "$APP_DIR" fetch --depth 1 origin "$REPO_REF"
		git -C "$APP_DIR" checkout -f FETCH_HEAD
	else
		info "cloning ${REPO_URL} (${REPO_REF})"
		# Remove the directory outright: `rm -rf dir/*` would leave dotfiles
		# behind and git refuses to clone into a non-empty directory.
		rm -rf "${APP_DIR:?}"
		git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$APP_DIR"
	fi
	ok "source at $(git -C "$APP_DIR" rev-parse --short HEAD)"
fi

chown -R "$APP_USER:$APP_USER" "$APP_DIR"

# --------------------------------------------------------------------- build --

step "Installing dependencies and building"

cd "$APP_DIR"
info "npm ci (this compiles better-sqlite3 natively; may take a few minutes)"
as_app_user npm ci --no-fund --no-audit
as_app_user npm run build
ok "built typed runtime and blessed plugins"

# Drop dev-only dependencies from the deployed tree. This also removes the
# eslint toolchain, which is where most of the audited advisories live.
as_app_user npm prune --omit=dev
ok "pruned dev dependencies"

# ------------------------------------------------------------------- rabbitmq --

amqp_password=""
if [[ "$WITH_AMQP" == true ]]; then
	step "Provisioning RabbitMQ"

	apt-get install -y -qq rabbitmq-server
	systemctl enable --now rabbitmq-server

	# Wait for the broker to accept control commands before configuring it.
	for _ in {1..30}; do
		rabbitmqctl await_startup &>/dev/null && break
		sleep 1
	done
	rabbitmqctl await_startup &>/dev/null || die "rabbitmq-server did not become ready"

	# Recover the password from a previous run's AMQP_URL so the broker account
	# and the env file stay in agreement across re-installs.
	amqp_password="$(existing_env_value AMQP_URL | sed -n 's#^amqp://[^:]*:\([^@]*\)@.*#\1#p')"
	if [[ -z "$amqp_password" ]]; then
		amqp_password="$(openssl rand -hex 24)"
		info "generated a new AMQP password"
	else
		info "reusing AMQP password from ${ENV_FILE}"
	fi

	if rabbitmqctl list_users --formatter json 2>/dev/null | grep -q "\"${AMQP_USER}\""; then
		rabbitmqctl change_password "$AMQP_USER" "$amqp_password" &>/dev/null
	else
		rabbitmqctl add_user "$AMQP_USER" "$amqp_password" &>/dev/null
	fi
	rabbitmqctl set_permissions -p / "$AMQP_USER" ".*" ".*" ".*" &>/dev/null
	ok "configured broker user '${AMQP_USER}' on vhost /"
else
	step "Skipping RabbitMQ (--no-amqp)"
fi

# ----------------------------------------------------------------- env file --

step "Writing ${ENV_FILE}"

creds_key="$(existing_env_value MCP_CREDS_KEY)"
if [[ -z "$creds_key" ]]; then
	creds_key="$(openssl rand -base64 32)"
	info "generated a new credentials encryption key"
else
	info "reusing credentials encryption key (existing secrets stay readable)"
fi

if [[ "$WITH_AMQP" == true ]]; then
	transport_mode="http,amqp"
	amqp_enabled="true"
	amqp_url="amqp://${AMQP_USER}:${amqp_password}@127.0.0.1:5672"
else
	transport_mode="http"
	amqp_enabled="false"
	# Unused while AMQP_ENABLED=false, but kept valid so flipping the flag
	# leaves a working default behind.
	amqp_url="amqp://127.0.0.1:5672"
fi

template="${APP_DIR}/scripts/server.env.template"
[[ -f "$template" ]] || die "missing ${template} (is the checkout complete?)"

# Substituted with bash parameter expansion rather than sed: the generated
# base64 key contains '/' and '+', which would otherwise need escaping.
rendered="$(<"$template")"
rendered="${rendered//\{\{TRANSPORT_MODE\}\}/$transport_mode}"
rendered="${rendered//\{\{HTTP_PORT\}\}/$HTTP_PORT}"
rendered="${rendered//\{\{HTTP_BIND\}\}/$HTTP_BIND}"
rendered="${rendered//\{\{DATA_DIR\}\}/$DATA_DIR}"
rendered="${rendered//\{\{APP_DIR\}\}/$APP_DIR}"
rendered="${rendered//\{\{MCP_CREDS_KEY\}\}/$creds_key}"
rendered="${rendered//\{\{AMQP_ENABLED\}\}/$amqp_enabled}"
rendered="${rendered//\{\{AMQP_URL\}\}/$amqp_url}"

if [[ "$rendered" == *'{{'*'}}'* ]]; then
	die "unsubstituted placeholder left in ${template}: $(grep -o '{{[A-Z_]*}}' <<<"$rendered" | sort -u | tr '\n' ' ')"
fi

{
	echo "# Generated by scripts/install_ubuntu.sh on $(date -Is)."
	echo "# Edit in place, then: systemctl restart ${SERVICE_NAME}"
	echo "# Source template: scripts/server.env.template"
	echo
	printf '%s\n' "$rendered"
} > "$ENV_FILE"

chown root:"$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"
ok "wrote environment (root:${APP_USER}, mode 0640)"

# ------------------------------------------------------------------ systemd --

step "Installing systemd unit"

amqp_after=""
[[ "$WITH_AMQP" == true ]] && amqp_after=" rabbitmq-server.service"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=MCP Open Discovery 3.0 Server
Documentation=https://github.com/nagual69/mcp_open_discovery_3_0
After=network-online.target${amqp_after}
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node --use-system-ca dist-ts/src/main.js
Restart=on-failure
RestartSec=5

# nmap needs raw sockets. Ambient capabilities hand them to the child process
# without setuid. NoNewPrivileges is deliberately NOT set here: it would also
# neutralise the file capabilities set on /usr/bin/nmap.
AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN CAP_NET_BIND_SERVICE

# The application tree is read-only at runtime; all writes go to DATA_DIR.
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=${DATA_DIR}
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
ok "installed ${UNIT_FILE}"

if [[ "$START_SERVICE" == true ]]; then
	systemctl enable --now "$SERVICE_NAME"
	systemctl restart "$SERVICE_NAME"
else
	warn "service installed but not started (--no-start)"
fi

# ------------------------------------------------------------------- verify --

if [[ "$START_SERVICE" == true ]]; then
	step "Verifying"

	health_url="http://127.0.0.1:${HTTP_PORT}/health"
	healthy=false
	for _ in {1..30}; do
		if curl -fsS --max-time 3 "$health_url" &>/dev/null; then
			healthy=true
			break
		fi
		sleep 1
	done

	if [[ "$healthy" == true ]]; then
		ok "health endpoint responding"
		curl -fsS "$health_url" | head -c 600
		echo
	else
		echo -e "${RED}    ✗ ${health_url} did not respond within 30s${NC}" >&2
		echo -e "${GRAY}      journalctl -u ${SERVICE_NAME} -n 50 --no-pager${NC}" >&2
		exit 1
	fi
fi

step "Done"
echo -e "  Service   ${CYAN}systemctl status ${SERVICE_NAME}${NC}"
echo -e "  Logs      ${CYAN}journalctl -u ${SERVICE_NAME} -f${NC}"
echo -e "  Config    ${CYAN}${ENV_FILE}${NC}"
echo -e "  Endpoint  ${CYAN}http://${HTTP_BIND}:${HTTP_PORT}/mcp${NC}"
echo
