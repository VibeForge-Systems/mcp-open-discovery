#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# Bare-metal installer for MCP Open Discovery on Ubuntu 26.04 LTS.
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
# Re-running is safe: an existing server.env is MERGED UNDER the freshly
# rendered template rather than overwritten, so generated secrets and every
# operator edit survive. See scripts/lib/env_merge.sh. Use --overwrite-env to
# take the template values instead.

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

REPO_URL="https://github.com/VibeForge-Systems/mcp-open-discovery.git"
REPO_REF="main"
HTTP_PORT="6270"
HTTP_BIND="0.0.0.0"
AMQP_USER="mcp"

# Keycloak is reached over loopback from this host; the compose service publishes
# 8081 and imports docker/keycloak-realm.json, which defines this client and the
# three mcp: scopes as defaults.
KEYCLOAK_PORT="8081"
KEYCLOAK_REALM="mcp-open-discovery"
OAUTH_CLIENT_ID="mcp-open-discovery"
PUBLIC_URL=""
KEYCLOAK_PUBLIC_URL=""
DOCKER_SUBNET_PREFIX=""
DCR_TRUSTED_HOSTS="claude.ai"
NODE_ENV_VALUE=""

FORCE_CLONE=false
OVERWRITE_ENV=false
WITH_AMQP=true
WITH_OAUTH=false
WITH_TUNNEL=false
START_SERVICE=true

# Long options actually typed on THIS command line, in the order they appeared.
# Every variable above is a DEFAULT, so its value is no evidence at all of what
# the operator asked for: WITH_OAUTH=false is what a bare re-run of an
# OAuth-enabled host looks like. The divergence warning near the end of this
# script is written in the second person, so it may only name a flag that is in
# here. See ATTRIBUTION in scripts/lib/env_merge.sh.
FLAGS_TYPED=()

SNMP_MIBS=(SNMPv2-MIB IF-MIB IP-MIB HOST-RESOURCES-MIB SNMP-FRAMEWORK-MIB)
MIB_BASE_URL="https://raw.githubusercontent.com/librenms/librenms/master/mibs"

APT_PACKAGES=(
	ca-certificates curl wget git rsync openssl
	nodejs npm
	build-essential python3
	nmap libcap2-bin
	snmp
	# arp/ifconfig/netstat/route come from net-tools, which is not installed by
	# default on modern Ubuntu; four net-utils tools depend on them. ip, for the
	# route to one host, comes from iproute2, which a minimal install can lack.
	whois iputils-ping net-tools iproute2
)

step() { echo -e "\n${CYAN}==> $*${NC}"; }
info() { echo -e "${GRAY}    $*${NC}"; }
ok()   { echo -e "${GREEN}    ✓ $*${NC}"; }
warn() { echo -e "${YELLOW}    ! $*${NC}"; }
die()  { echo -e "${RED}error: $*${NC}" >&2; exit 1; }

# `set -e` aborts on any unchecked non-zero exit. Without this trap that abort is
# silent, which is exactly how a benign `rabbitmqctl add_user` failure once ended
# the run with no message, leaving the env file unwritten and the service never
# restarted. Report where it happened before exiting.
trap 'status=$?; echo -e "\n${RED}error: aborted at line ${LINENO}: ${BASH_COMMAND} (exit ${status})${NC}" >&2; echo -e "${GRAY}    nothing after this point ran — re-run once the cause is fixed${NC}" >&2' ERR

usage() {
	echo -e "${CYAN}MCP Open Discovery — Ubuntu bare-metal installer${NC}"
	echo
	echo "Usage:"
	echo "  sudo ./scripts/install_ubuntu.sh                    # install from this checkout"
	echo "  sudo ./scripts/install_ubuntu.sh --with-oauth       # + local Keycloak, OAuth enforced"
	echo "  sudo ./scripts/install_ubuntu.sh --with-oauth --with-tunnel \\"
	echo "       --public-url https://mcp.example.com          # + cloudflared, no inbound ports"
	echo "  sudo ./scripts/install_ubuntu.sh --bind 127.0.0.1   # loopback only"
	echo
	echo "Options:"
	echo "  --clone            Clone from GitHub even when run inside a checkout"
	echo "  --repo URL         Repository to clone (default: ${REPO_URL})"
	echo "  --ref REF          Branch or tag to check out (default: ${REPO_REF})"
	echo "  --port N           HTTP listen port (default: ${HTTP_PORT})"
	echo "  --bind ADDR        HTTP bind address (default: ${HTTP_BIND})"
	echo "  --with-oauth       Install Keycloak (Docker) and enforce OAuth on /mcp"
	echo "  --with-tunnel      Install cloudflared for outbound-only exposure"
	echo "  --public-url URL   Public URL clients reach; sets OAUTH_RESOURCE_SERVER_URI"
	echo "  --docker-subnet-prefix P"
	echo "                     /24 prefix for the compose network, e.g. 10.199.0."
	echo "                     Auto-selected if the default collides."
	echo "  --node-env ENV     production enforces HTTPS on OAuth endpoints. Defaults to"
	echo "                     production when --public-url is set, development otherwise."
	echo "  --dcr-trusted-hosts H,H"
	echo "                     Hosts whose redirect URIs may register OAuth clients"
	echo "                     (default: ${DCR_TRUSTED_HOSTS}). Add localhost for Claude Code."
	echo "  --keycloak-public-url URL"
	echo "                     Public URL for Keycloak, when clients must reach it to"
	echo "                     obtain tokens. Sets KC_HOSTNAME and the advertised"
	echo "                     OAUTH_AUTHORIZATION_SERVER. Omit to keep it loopback-only."
	echo "  --no-amqp          Skip RabbitMQ install and disable the AMQP transport"
	echo "  --overwrite-env    Rewrite ${ENV_FILE} from the template,"
	echo "                     DISCARDING settings edited by hand. Off by default: a"
	echo "                     re-run keeps every key already in that file, so the"
	echo "                     options above do not change one you have edited."
	echo "  --no-start         Install the unit but leave it stopped and disabled"
	echo "  -h, --help         Show this help"
	echo
	echo "Security note: the default bind is 0.0.0.0. Without --with-oauth the /mcp"
	echo "endpoint is unauthenticated on every interface — pair it with a firewall."
}

while [[ $# -gt 0 ]]; do
	# Recorded here, before the case below consumes it, so every branch is
	# covered by construction: an option added later cannot forget to register
	# itself and quietly become unattributable.
	[[ "$1" == --* ]] && FLAGS_TYPED+=("$1")
	case "$1" in
		--clone)    FORCE_CLONE=true; shift ;;
		--repo)     REPO_URL="${2:?--repo needs a URL}"; shift 2 ;;
		--ref)      REPO_REF="${2:?--ref needs a ref}"; shift 2 ;;
		--port)     HTTP_PORT="${2:?--port needs a number}"; shift 2 ;;
		--bind)     HTTP_BIND="${2:?--bind needs an address}"; shift 2 ;;
		--with-oauth)  WITH_OAUTH=true; shift ;;
		--with-tunnel) WITH_TUNNEL=true; shift ;;
		--public-url)  PUBLIC_URL="${2:?--public-url needs a URL}"; shift 2 ;;
		--keycloak-public-url) KEYCLOAK_PUBLIC_URL="${2:?--keycloak-public-url needs a URL}"; shift 2 ;;
		--docker-subnet-prefix) DOCKER_SUBNET_PREFIX="${2:?--docker-subnet-prefix needs a /24 prefix like 10.199.0}"; shift 2 ;;
		--dcr-trusted-hosts) DCR_TRUSTED_HOSTS="${2:?--dcr-trusted-hosts needs a comma-separated host list}"; shift 2 ;;
		--node-env) NODE_ENV_VALUE="${2:?--node-env needs production or development}"; shift 2 ;;
		--no-amqp)  WITH_AMQP=false; shift ;;
		--overwrite-env) OVERWRITE_ENV=true; shift ;;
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

# Read a key back from an existing env file.
#
# The env file itself is preserved wholesale by env_merge_write below, so this
# is no longer what keeps secrets alive. It stays because two of those secrets
# are ALSO needed as shell values during the run: the AMQP password is fed to
# `rabbitmqctl` so the broker account matches the URL, and the credentials key
# is reported on. Reading a key that is not there yields the empty string.
#
# `tail -n1` because a key assigned twice is the LAST assignment as far as
# systemd's EnvironmentFile is concerned. The merge collapses duplicates the
# same way; if these two disagreed, the broker password and the AMQP_URL written
# to the env file could drift apart.
existing_env_value() {
	[[ -f "$ENV_FILE" ]] || return 0
	sed -n "s/^${1}=//p" "$ENV_FILE" | tail -n1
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

if [[ "$HTTP_BIND" != "127.0.0.1" && "$HTTP_BIND" != "localhost" && "$WITH_OAUTH" == false ]]; then
	warn "binding to ${HTTP_BIND} with OAuth DISABLED: /mcp will be reachable and"
	warn "unauthenticated on every interface of this host."
	warn "Re-run with --with-oauth, or firewall port ${HTTP_PORT} to trusted sources."
fi

if [[ "$WITH_OAUTH" == true && -z "$PUBLIC_URL" ]]; then
	# OAUTH_RESOURCE_SERVER_URI is published in the protected-resource metadata
	# document, so clients read it to learn where to authenticate. Defaulting it
	# to a loopback URL would advertise an address they cannot reach.
	warn "--with-oauth without --public-url: OAUTH_RESOURCE_SERVER_URI will point at"
	warn "http://<this-host>:${HTTP_PORT}. Set --public-url once the hostname is known."
fi

if [[ "$WITH_TUNNEL" == true && "$HTTP_BIND" == "0.0.0.0" ]]; then
	info "note: cloudflared dials this server over loopback, so --bind 127.0.0.1"
	info "      is sufficient for tunnel-only exposure and closes the LAN surface."
	info "      Pass --public-url with it: a loopback bind refuses any other Host"
	info "      header, and the installer then lists the tunnel's hostname in"
	info "      HTTP_ALLOWED_HOSTS."
fi

if [[ "$WITH_TUNNEL" == true && -z "$PUBLIC_URL" && ( "$HTTP_BIND" == 127.* || "$HTTP_BIND" == "localhost" || "$HTTP_BIND" == "::1" ) ]]; then
	warn "on a loopback bind the server refuses a Host header other than localhost,"
	warn "127.0.0.1 and [::1], and cloudflared forwards the public hostname, so every"
	warn "tunnelled request is answered 403. Re-run with --public-url, or set"
	warn "HTTP_ALLOWED_HOSTS=<public hostname>,localhost,127.0.0.1 in ${ENV_FILE}."
fi

# --------------------------------------------------------------- system deps --

step "Installing system packages"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq "${APT_PACKAGES[@]}"
ok "installed ${#APT_PACKAGES[@]} package groups"

node_version="$(node --version)"
info "node ${node_version} / npm $(npm --version)"
# This gates the DEPLOYED server, so it must enforce what package.json actually
# declares — currently "^22.15.0 || >=24".
#
# The 22.15 floor is THIS SCRIPT'S, not a tool's. The unit written below runs
# `node --use-system-ca`, and that flag only reached the 22.x line in 22.15.0.
# The range said "^22.13.0" for one release (eslint 10's floor), which let a host
# on 22.13.0 or 22.14.x pass this check, build cleanly, and then fail at ExecStart
# with "bad option: --use-system-ca" — restart-looping under Restart=on-failure
# with nothing pointing back here. apt installs whatever nodejs the distro has,
# with no pinning, so that window was reachable. The flag is kept rather than
# dropped because docker/Dockerfile runs with it too: removing it here alone
# would leave bare-metal installs quietly NOT trusting the system CA store while
# the container does, and a silent divergence in TLS trust is worse than a floor.
#
# It used to say ">=22" and enforce it with a major-only comparison:
#
#     parseInt(process.versions.node, 10) >= 22
#
# which accepts every 22.0.0 through 22.12.x — precisely the window the engines
# range excludes. A host on 22.4 passed this check and then broke later, at
# install or at runtime, with nothing pointing back here. Read the range out of
# package.json rather than restating it, so the two cannot drift again. semver is
# not installed yet at this point in the script, so the comparison is done on the
# version triple directly; it understands the two clause forms this project uses.
node_engines_source="${SCRIPT_DIR}/../package.json"
if [[ ! -f "$node_engines_source" ]]; then
	# Only reachable when the script is run detached from its checkout (curl-piped).
	# Fall back to the literal range so the check still bites; the local-checkout
	# path above is the one that keeps it honest.
	warn "package.json not found next to the script; using the built-in engines range"
	node_engines_source=""
fi
if ! ENGINES_FALLBACK='^22.15.0 || >=24' node -e '
	const fs = require("fs");
	const file = process.argv[1];
	const range = file
		? ((JSON.parse(fs.readFileSync(file, "utf8")).engines || {}).node)
		: process.env.ENGINES_FALLBACK;
	if (!range) { console.error("no engines.node range to check against"); process.exit(1); }
	const [maj, min, pat] = process.versions.node.split(".").map(Number);
	const ok = range.split("||").map((s) => s.trim()).some((clause) => {
		let m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(clause);
		if (m) {
			const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]);
			return maj === a && (min > b || (min === b && pat >= c));
		}
		m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(clause);
		if (m) {
			const a = Number(m[1]), b = Number(m[2] || 0), c = Number(m[3] || 0);
			return maj > a || (maj === a && (min > b || (min === b && pat >= c)));
		}
		console.error("unsupported engines.node clause: " + clause);
		process.exit(1);
	});
	process.exit(ok ? 0 : 1);
' ${node_engines_source:+"$node_engines_source"}; then
	die "node ${node_version} does not satisfy package.json engines.node (^22.15.0 || >=24)"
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

# plugin-staging is where an archive unpacks before it is copied into place. Created here so it
# exists with the right owner before the first install rather than being made at runtime.
mkdir -p "$APP_DIR" "$DATA_DIR/plugins" "$DATA_DIR/plugin-staging" "$ENV_DIR"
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

	# rabbitmqctl exits non-zero for benign cases — notably adding a user that
	# already exists on a re-run. Combined with `set -e` and output sent to
	# /dev/null, that aborted the installer with no message at all, leaving the
	# env file unwritten and the service never restarted.Each call is therefore
	# checked explicitly and its output surfaced before aborting.
	#
	# `list_users` is parsed without --formatter json: the flag is not carried by
	# every rabbitmq-server build, and a formatter mismatch silently sent an
	# existing user down the add_user path.
	rabbit_out=""
	if rabbit_out="$(rabbitmqctl list_users 2>&1)" && grep -qE "^${AMQP_USER}[[:space:]]" <<<"$rabbit_out"; then
		if ! rabbit_out="$(rabbitmqctl change_password "$AMQP_USER" "$amqp_password" 2>&1)"; then
			warn "rabbitmqctl change_password failed:"
			warn "  ${rabbit_out}"
			die "could not update the AMQP password for '${AMQP_USER}'"
		fi
		info "updated the password for existing broker user '${AMQP_USER}'"
	elif ! rabbit_out="$(rabbitmqctl add_user "$AMQP_USER" "$amqp_password" 2>&1)"; then
		if grep -qi 'already exists' <<<"$rabbit_out"; then
			# The listing check missed it; recover rather than abort.
			if ! rabbit_out="$(rabbitmqctl change_password "$AMQP_USER" "$amqp_password" 2>&1)"; then
				warn "  ${rabbit_out}"
				die "user '${AMQP_USER}' exists but its password could not be updated"
			fi
			info "broker user '${AMQP_USER}' already existed; password updated"
		else
			warn "rabbitmqctl add_user failed:"
			warn "  ${rabbit_out}"
			die "could not create the AMQP user '${AMQP_USER}'"
		fi
	fi

	if ! rabbit_out="$(rabbitmqctl set_permissions -p / "$AMQP_USER" ".*" ".*" ".*" 2>&1)"; then
		warn "rabbitmqctl set_permissions failed:"
		warn "  ${rabbit_out}"
		die "could not grant vhost permissions to '${AMQP_USER}'"
	fi
	ok "configured broker user '${AMQP_USER}' on vhost /"
else
	step "Skipping RabbitMQ (--no-amqp)"
fi

# ------------------------------------------------------------------ keycloak --

oauth_client_secret=""
if [[ "$WITH_OAUTH" == true ]]; then
	step "Provisioning Keycloak (authorization server)"

	if ! command -v docker &>/dev/null; then
		info "installing Docker engine"
		apt-get install -y -qq docker.io docker-compose-v2
		systemctl enable --now docker
	fi
	ok "docker $(docker --version | awk '{print $3}' | tr -d ,)"

	# The engine and the Compose v2 plugin are separate packages, so a host that
	# already had Docker installed skips the block above and may have no
	# `docker compose`. The failure is obscure when it happens: the CLI does not
	# report an unknown subcommand, it rejects the first flag instead —
	# "unknown shorthand flag: 'f' in -f" — so check for it explicitly.
	# Ubuntu names the package docker-compose-v2; Docker's own repo uses
	# docker-compose-plugin.
	if ! docker compose version &>/dev/null; then
		info "docker compose plugin missing; installing"
		apt-get install -y -qq docker-compose-v2 2>/dev/null \
			|| apt-get install -y -qq docker-compose-plugin 2>/dev/null \
			|| true
	fi
	if ! docker compose version &>/dev/null; then
		die "docker compose v2 is unavailable. Install docker-compose-v2 (Ubuntu) or docker-compose-plugin (Docker CE) and re-run."
	fi
	ok "docker compose $(docker compose version --short 2>/dev/null || echo v2)"

	# A fixed subnet collides on any host already running Docker workloads; the
	# daemon then refuses the network with "Pool overlaps with other one on this
	# address space" and nothing starts. Collect the pools already in use and
	# pick a free /24 rather than failing.
	if [[ -z "$DOCKER_SUBNET_PREFIX" ]]; then
		in_use="$(docker network inspect $(docker network ls -q) \
			--format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | tr ' ' '\n' | grep -v '^$' || true)"
		for candidate in 10.253.0 10.199.0 10.198.0 172.31.240 192.168.243; do
			if ! grep -q "^${candidate}\." <<<"$in_use"; then
				DOCKER_SUBNET_PREFIX="$candidate"
				break
			fi
		done
		[[ -n "$DOCKER_SUBNET_PREFIX" ]] || die "no free /24 found for the compose network; pass --docker-subnet-prefix"
		if [[ "$DOCKER_SUBNET_PREFIX" != "10.253.0" ]]; then
			warn "default subnet 10.253.0.0/24 is already in use on this host"
			info "using ${DOCKER_SUBNET_PREFIX}.0/24 for the compose network instead"
		fi
	fi
	info "compose network: ${DOCKER_SUBNET_PREFIX}.0/24"

	# The realm JSON reads its client secret from this variable at import time,
	# so it has to exist before compose starts. Reuse the previous value on a
	# re-run: rotating it would leave the resource server unable to introspect.
	# keycloak-admin.env is the authoritative copy: it is written before compose
	# starts, so it survives a run that fails after the realm has been imported
	# with this secret. server.env is only written at the very end, so relying on
	# it alone meant a mid-run failure left the secret in Keycloak's database
	# with nothing on disk, and the next run generated a different one.
	oauth_client_secret=""
	if [[ -f "${ENV_DIR}/keycloak-admin.env" ]]; then
		oauth_client_secret="$(sed -n 's/^MCP_OAUTH_CLIENT_SECRET=//p' "${ENV_DIR}/keycloak-admin.env" | head -n1)"
	fi
	[[ -n "$oauth_client_secret" ]] || oauth_client_secret="$(existing_env_value OAUTH_CLIENT_SECRET)"
	if [[ -z "$oauth_client_secret" ]]; then
		oauth_client_secret="$(openssl rand -hex 32)"
		info "generated a new OAuth client secret"
	else
		info "reusing OAuth client secret from the existing install"
	fi

	# Read back from keycloak-admin.env, which is where this password is WRITTEN — not from
	# server.env, which has never held it.
	#
	# This used to call existing_env_value, which reads $ENV_FILE (server.env). KEYCLOAK_ADMIN_PASSWORD
	# appears there zero times and is not in server.env.template either, so the lookup returned empty
	# on EVERY run and a fresh password was generated each time. It was then handed to the container
	# as KC_BOOTSTRAP_ADMIN_PASSWORD — which Keycloak only honours against an EMPTY database, so it
	# was a no-op, and the database kept the password from the very first install.
	#
	# The result was silent and cumulative: admin authentication failed, so `could not obtain a
	# Keycloak admin token; skipping realm provisioning` fired on every subsequent run and the realm
	# stopped receiving updates — DCR policy, scope defaults, the audience mapper. Recovering it
	# needed kc.sh bootstrap-admin against the live database, because the original password was
	# overwritten long ago.
	#
	# Its three siblings above and below (oauth_client_secret, keycloak_db_password,
	# realm_user_password) all read from keycloak-admin.env correctly. This one line was the odd one
	# out, and the run still printed reassuring "reusing ..." lines for the others, so nothing ever
	# looked wrong.
	keycloak_admin_password=""
	if [[ -f "${ENV_DIR}/keycloak-admin.env" ]]; then
		keycloak_admin_password="$(sed -n 's/^KEYCLOAK_ADMIN_PASSWORD=//p' "${ENV_DIR}/keycloak-admin.env" | head -n1)"
	fi
	if [[ -z "$keycloak_admin_password" ]]; then
		keycloak_admin_password="$(openssl rand -hex 24)"
		info "generated a new Keycloak admin password"
	else
		info "reusing Keycloak admin password"
	fi

	# Keycloak persists to Postgres rather than the container's H2 file, so this
	# password guards real state. Reuse an existing one: changing it would leave
	# Keycloak unable to open the database it already initialised.
	keycloak_db_password=""
	realm_user_password=""
	if [[ -f "${ENV_DIR}/keycloak-admin.env" ]]; then
		keycloak_db_password="$(sed -n 's/^KEYCLOAK_DB_PASSWORD=//p' "${ENV_DIR}/keycloak-admin.env" | head -n1)"
		realm_user_password="$(sed -n 's/^MCP_REALM_USER_PASSWORD=//p' "${ENV_DIR}/keycloak-admin.env" | head -n1)"
	fi
	if [[ -z "$keycloak_db_password" ]]; then
		keycloak_db_password="$(openssl rand -hex 32)"
		info "generated a new Keycloak database password"
	else
		info "reusing Keycloak database password"
	fi
	[[ -n "$realm_user_password" ]] || realm_user_password="$(openssl rand -hex 24)"

	# Persist BEFORE starting compose. POSTGRES_PASSWORD is consumed when the
	# volume is first initialised, so a run that failed after `up` but before this
	# write left a database whose password existed only in that dead shell — and
	# the next run generated a different one and could not authenticate.
	{
		printf 'KEYCLOAK_ADMIN_PASSWORD=%s\n' "$keycloak_admin_password"
		printf 'KEYCLOAK_DB_PASSWORD=%s\n' "$keycloak_db_password"
		printf 'MCP_REALM_USER_PASSWORD=%s\n' "$realm_user_password"
		printf 'MCP_OAUTH_CLIENT_SECRET=%s\n' "$oauth_client_secret"
	} > "${ENV_DIR}/keycloak-admin.env"
	chmod 600 "${ENV_DIR}/keycloak-admin.env"

	# Start only the keycloak service. A bare `--profile oauth up` would also
	# start mcp-server in a container, which would fight the systemd instance
	# for port 6270.
	# When Keycloak is published, pin the admin console to loopback. The tunnel
	# allowlist deliberately does not route /admin, so a console that generated
	# public-hostname URLs would redirect an SSH-forwarded session into a 404.
	keycloak_admin_url=""
	if [[ -n "$KEYCLOAK_PUBLIC_URL" ]]; then
		keycloak_admin_url="http://localhost:${KEYCLOAK_PORT}"
	fi

	# Compose auto-loads docker/.env from the project directory. Without it the
	# stack is only operable through this script: a bare `docker compose up`
	# would fall back to the defaults and fail on the network pool, or silently
	# use change_me_dev_only for the database. Written before `up` so the same
	# values drive both this run and any later manual command.
	compose_env="${APP_DIR}/docker/.env"
	umask 077
	cat > "$compose_env" <<-ENVEOF
		# Generated by scripts/install_ubuntu.sh — contains secrets, mode 0600.
		# Consumed automatically by docker compose in this directory.
		MCP_NETWORK_PREFIX=${DOCKER_SUBNET_PREFIX}
		KEYCLOAK_ADMIN_PASSWORD=${keycloak_admin_password}
		KEYCLOAK_DB_PASSWORD=${keycloak_db_password}
		KEYCLOAK_PUBLIC_URL=${KEYCLOAK_PUBLIC_URL%/}
		KEYCLOAK_ADMIN_URL=${keycloak_admin_url}
		MCP_OAUTH_CLIENT_SECRET=${oauth_client_secret}
		MCP_REALM_USER_PASSWORD=${realm_user_password}
	ENVEOF
	umask 022
	chmod 600 "$compose_env"
	info "wrote ${compose_env} (0600) so compose is usable without this script"

	MCP_OAUTH_CLIENT_SECRET="$oauth_client_secret" \
	KEYCLOAK_ADMIN_PASSWORD="$keycloak_admin_password" \
	KEYCLOAK_DB_PASSWORD="$keycloak_db_password" \
	KEYCLOAK_PUBLIC_URL="${KEYCLOAK_PUBLIC_URL%/}" \
	KEYCLOAK_ADMIN_URL="$keycloak_admin_url" \
	MCP_NETWORK_PREFIX="$DOCKER_SUBNET_PREFIX" \
	MCP_REALM_USER_PASSWORD="$realm_user_password" \
		docker compose -f "${APP_DIR}/docker/compose.yml" --profile oauth up -d postgres-keycloak keycloak

	info "waiting for Keycloak to build, migrate the schema, and import the realm"
	info "(first start runs an implicit build and creates the schema; allow a few minutes)"
	realm_url="http://127.0.0.1:${KEYCLOAK_PORT}/realms/${KEYCLOAK_REALM}/.well-known/openid-configuration"
	# 150 x 4s = 10 minutes. Production mode's first start runs an implicit build
	# and creates the whole schema, which is far slower than start-dev's H2 file.
	keycloak_ready=false
	for _ in {1..150}; do
		if curl -fsS --max-time 3 "$realm_url" &>/dev/null; then
			keycloak_ready=true
			break
		fi
		sleep 4
	done

	if [[ "$keycloak_ready" != true ]]; then
		warn "Keycloak did not publish realm '${KEYCLOAK_REALM}' within 10 minutes."
		warn "Inspect with:"
		warn "  docker compose -f ${APP_DIR}/docker/compose.yml logs keycloak"
		warn "  docker compose -f ${APP_DIR}/docker/compose.yml logs postgres-keycloak"
		die "aborting before writing an OAuth config that cannot work"
	fi
	ok "realm '${KEYCLOAK_REALM}' is live on 127.0.0.1:${KEYCLOAK_PORT}"

	# --- Provision the realm for MCP client onboarding -----------------------
	#
	# Applied here via the admin API rather than in keycloak-realm.json because
	# --import-realm is a no-op once the realm exists: a JSON-only change would
	# fix fresh installs and leave every existing one to be fixed by hand. All
	# three steps below are idempotent.
	kc_admin_token() {
		curl -fsS -X POST "http://127.0.0.1:${KEYCLOAK_PORT}/realms/master/protocol/openid-connect/token" \
			-d grant_type=password -d client_id=admin-cli -d username=admin \
			-d password="$keycloak_admin_password" 2>/dev/null \
			| python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])' 2>/dev/null
	}

	kc_tok="$(kc_admin_token || true)"
	if [[ -z "$kc_tok" ]]; then
		warn "could not obtain a Keycloak admin token; skipping realm provisioning."
		warn "MCP clients using dynamic registration may fail to connect."
	else
		kc_api="http://127.0.0.1:${KEYCLOAK_PORT}/admin/realms/${KEYCLOAK_REALM}"
		kc_realm_id="$(curl -fsS "http://127.0.0.1:${KEYCLOAK_PORT}/admin/realms/${KEYCLOAK_REALM}" \
			-H "Authorization: Bearer $kc_tok" 2>/dev/null \
			| python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' 2>/dev/null || true)"

		# 1. Realm default client scopes. A dynamically registered client inherits
		#    these, so without the mcp: scopes here the authorization request is
		#    rejected with invalid_scope. The standard OIDC scopes are included
		#    too: assigning only the mcp: ones leaves DCR clients without the
		#    claims that profile/email/roles provide.
		for scope_name in mcp:read mcp:tools mcp:resources profile email roles web-origins acr; do
			scope_id="$(curl -fsS "${kc_api}/client-scopes" -H "Authorization: Bearer $kc_tok" 2>/dev/null \
				| python3 -c "
import json,sys
for s in json.load(sys.stdin):
    if s['name'] == '${scope_name}':
        print(s['id']); break" 2>/dev/null || true)"
			[[ -n "$scope_id" ]] || continue
			curl -fsS -o /dev/null -X PUT "${kc_api}/default-default-client-scopes/${scope_id}" \
				-H "Authorization: Bearer $kc_tok" 2>/dev/null || true
		done
		ok "realm default client scopes include the mcp: scopes"

		# 1b. Audience mapper. Keycloak does NOT put the resource server's URI in `aud` on its
		#     own — by default an access token's audience is `account`. Without this mapper the
		#     server cannot validate audience at all, which MCP has required since 2025-06-18
		#     (a server MUST verify a token was issued for IT, not merely that it is valid).
		#
		#     Attached to the mcp:read client scope rather than to one client, because Claude
		#     registers dynamically: a mapper on a specific client would not reach DCR clients,
		#     and mcp:read is already a realm default scope every such client inherits.
		mcp_read_id="$(curl -fsS "${kc_api}/client-scopes" -H "Authorization: Bearer $kc_tok" 2>/dev/null \
			| python3 -c "
import json,sys
for s in json.load(sys.stdin):
    if s['name'] == 'mcp:read':
        print(s['id']); break" 2>/dev/null || true)"
		if [[ -n "$mcp_read_id" ]]; then
			# Idempotent: the installer is run repeatedly, so a second run must not stack duplicates.
			existing_mapper="$(curl -fsS "${kc_api}/client-scopes/${mcp_read_id}/protocol-mappers/models" \
				-H "Authorization: Bearer $kc_tok" 2>/dev/null \
				| python3 -c "
import json,sys
for m in json.load(sys.stdin):
    if m.get('name') == 'mcp-audience':
        print(m['id']); break" 2>/dev/null || true)"
			[[ -z "$existing_mapper" ]] || curl -fsS -o /dev/null -X DELETE \
				"${kc_api}/client-scopes/${mcp_read_id}/protocol-mappers/models/${existing_mapper}" \
				-H "Authorization: Bearer $kc_tok" 2>/dev/null || true

			# Built with printf, NOT a nested python heredoc inside $(...). The heredoc version
			# was mangled by the surrounding quoting and POSTed a malformed body; because the
			# call ended in `|| true` the failure was invisible and only the read-back below
			# revealed it, as `<none>`. PUBLIC_URL is a plain URL, so %s needs no escaping.
			mapper_json="$(printf '{"name":"mcp-audience","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper","config":{"included.custom.audience":"%s","access.token.claim":"true","id.token.claim":"false","introspection.token.claim":"true"}}' "${PUBLIC_URL}")"
			mapper_code="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
				"${kc_api}/client-scopes/${mcp_read_id}/protocol-mappers/models" \
				-H "Authorization: Bearer $kc_tok" -H 'Content-Type: application/json' \
				-d "$mapper_json" 2>/dev/null || echo 000)"
			# Report the status rather than discarding it. A swallowed create is exactly how this
			# went unnoticed the first time.
			[[ "$mapper_code" == "201" || "$mapper_code" == "204" ]] \
				|| warn "audience mapper POST returned HTTP ${mapper_code}"

			# READ IT BACK. This installer has no business reporting a mapper it did not verify —
			# a claimed audience that Keycloak is not actually emitting would make OAUTH_AUDIENCE
			# reject every token, and the operator would be debugging the server instead of this.
			verified_audience="$(curl -fsS "${kc_api}/client-scopes/${mcp_read_id}/protocol-mappers/models" \
				-H "Authorization: Bearer $kc_tok" 2>/dev/null \
				| python3 -c "
import json,sys
for m in json.load(sys.stdin):
    if m.get('name') == 'mcp-audience':
        print(m.get('config', {}).get('included.custom.audience', '')); break" 2>/dev/null || true)"
			if [[ "$verified_audience" == "${PUBLIC_URL}" ]]; then
				ok "audience mapper emits aud=${PUBLIC_URL} (verified by read-back)"
			else
				warn "audience mapper NOT confirmed (read back: '${verified_audience:-<none>}'). Leave OAUTH_AUDIENCE unset until this is resolved, or every token will be rejected."
			fi
		else
			warn "mcp:read client scope not found; skipped the audience mapper"
		fi

		# 2. Client registration policies. Trusted Hosts is scoped to the MCP
		#    client's domain: host-sending-registration-request-must-match is
		#    false because clients register from cloud IPs that cannot be
		#    allowlisted, while client-uris-must-match keeps registration
		#    restricted to clients whose redirect URIs live on that domain.
		#
		#    allowed-client-templates ("Allowed Client Scopes") is removed: it
		#    rejects any registration that names a scope explicitly, regardless
		#    of what its allowlist contains, which blocks every spec-compliant
		#    MCP client. Trusted Hosts remains the boundary.
		policies="$(curl -fsS "${kc_api}/components?parent=${kc_realm_id}&type=org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy" \
			-H "Authorization: Bearer $kc_tok" 2>/dev/null || true)"

		trusted_id="$(python3 -c "
import json,sys
for c in json.loads(sys.argv[1]):
    if c.get('subType') == 'anonymous' and c['providerId'] == 'trusted-hosts':
        print(c['id']); break" "$policies" 2>/dev/null || true)"
		if [[ -n "$trusted_id" ]]; then
			python3 -c "
import json,sys
c = json.loads(sys.argv[1])
c['config']['trusted-hosts'] = '${DCR_TRUSTED_HOSTS}'.split(',')
c['config']['host-sending-registration-request-must-match'] = ['false']
c['config']['client-uris-must-match'] = ['true']
print(json.dumps(c))" \
				"$(curl -fsS "${kc_api}/components/${trusted_id}" -H "Authorization: Bearer $kc_tok" 2>/dev/null)" \
				> /tmp/kc-trusted-hosts.json 2>/dev/null \
			&& curl -fsS -o /dev/null -X PUT "${kc_api}/components/${trusted_id}" \
				-H "Authorization: Bearer $kc_tok" -H 'Content-Type: application/json' \
				-d @/tmp/kc-trusted-hosts.json 2>/dev/null \
			&& ok "client registration restricted to redirect URIs on: ${DCR_TRUSTED_HOSTS}"
			rm -f /tmp/kc-trusted-hosts.json
		fi

		scopes_policy_id="$(python3 -c "
import json,sys
for c in json.loads(sys.argv[1]):
    if c.get('subType') == 'anonymous' and c['providerId'] == 'allowed-client-templates':
        print(c['id']); break" "$policies" 2>/dev/null || true)"
		if [[ -n "$scopes_policy_id" ]]; then
			curl -fsS -o /dev/null -X DELETE "${kc_api}/components/${scopes_policy_id}" \
				-H "Authorization: Bearer $kc_tok" 2>/dev/null \
				&& info "removed the Allowed Client Scopes registration policy"
		fi
	fi

	if [[ -n "$KEYCLOAK_PUBLIC_URL" ]]; then
		info "admin console pinned to ${keycloak_admin_url}; reach it with:"
		info "  ssh -L ${KEYCLOAK_PORT}:127.0.0.1:${KEYCLOAK_PORT} <user>@<this-host>"
		warn "do NOT route /admin or /realms/master through the tunnel — publish only"
		warn "/realms/${KEYCLOAK_REALM}/* and /resources/*. See docs/KEYCLOAK_PRODUCTION.md"
	fi

	# Persist the admin password so a re-run does not silently diverge from the
	# password Keycloak already bootstrapped into its database.
	info "Keycloak secrets saved to ${ENV_DIR}/keycloak-admin.env"
	warn "back that file up: without KEYCLOAK_DB_PASSWORD the realm database cannot be opened"
fi

# ------------------------------------------------------------------- tunnel --

if [[ "$WITH_TUNNEL" == true ]]; then
	step "Installing cloudflared"

	if ! command -v cloudflared &>/dev/null; then
		arch="$(dpkg --print-architecture)"
		deb="/tmp/cloudflared-${arch}.deb"
		if curl -fsSL --max-time 60 \
			"https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}.deb" -o "$deb"; then
			apt-get install -y -qq "$deb"
			rm -f "$deb"
		else
			warn "could not download cloudflared for ${arch}; install it manually"
		fi
	fi

	if command -v cloudflared &>/dev/null; then
		ok "cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}')"
		info "cloudflared needs your Cloudflare credentials, which this script does"
		info "not have. Finish the tunnel with:"
		info "  cloudflared tunnel login"
		info "  cloudflared tunnel create mcp-open-discovery"
		info "  cloudflared tunnel route dns mcp-open-discovery <hostname>"
		info "  # point the ingress at http://127.0.0.1:${HTTP_PORT}, then:"
		info "  cloudflared service install"
	fi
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

if [[ "$WITH_OAUTH" == true ]]; then
	oauth_enabled="true"
	keycloak_base="http://127.0.0.1:${KEYCLOAK_PORT}/realms/${KEYCLOAK_REALM}"
	# Introspection is a server-side call, so it stays on loopback: private and
	# one less hop. The authorization server is ADVERTISED to clients, so it must
	# be the public URL whenever clients fetch their own tokens.
	oauth_introspection_endpoint="${keycloak_base}/protocol/openid-connect/token/introspect"
	if [[ -n "$KEYCLOAK_PUBLIC_URL" ]]; then
		oauth_authorization_server="${KEYCLOAK_PUBLIC_URL%/}/realms/${KEYCLOAK_REALM}"
	else
		oauth_authorization_server="${keycloak_base}"
	fi
	oauth_client_id="$OAUTH_CLIENT_ID"
else
	oauth_enabled="false"
	oauth_authorization_server=""
	oauth_introspection_endpoint=""
	oauth_client_id=""
	oauth_client_secret=""
fi

# Published to clients via /.well-known/oauth-protected-resource, so it must be
# the address they actually reach rather than the local bind.
if [[ -n "$PUBLIC_URL" ]]; then
	oauth_resource_server_uri="${PUBLIC_URL%/}"
else
	oauth_resource_server_uri="http://$(hostname -I | awk '{print $1}'):${HTTP_PORT}"
fi

# A public URL means the server is reached through TLS, so requireHttps should
# be on. Without one it is a local/LAN install where enforcing it would reject
# every plain-HTTP client. --node-env overrides either way.
if [[ -z "$NODE_ENV_VALUE" ]]; then
	if [[ -n "$PUBLIC_URL" ]]; then
		NODE_ENV_VALUE="production"
	else
		NODE_ENV_VALUE="development"
	fi
fi
if [[ "$NODE_ENV_VALUE" == "production" ]]; then
	info "NODE_ENV=production: OAuth endpoints will require HTTPS"
	info "  proxied requests satisfy this via X-Forwarded-Proto (TRUST_PROXY=loopback)"
	warn "  a client speaking plain HTTP directly to this host will be refused with 400"
fi

template="${APP_DIR}/scripts/server.env.template"
[[ -f "$template" ]] || die "missing ${template} (is the checkout complete?)"

# Sourced from APP_DIR rather than SCRIPT_DIR, for the same reason the template
# is read from there: this script can be run detached from a checkout, and the
# staged tree is the one guaranteed to be present and to match the template.
env_merge_lib="${APP_DIR}/scripts/lib/env_merge.sh"
[[ -f "$env_merge_lib" ]] || die "missing ${env_merge_lib} (is the checkout complete?)"
# shellcheck source-path=SCRIPTDIR source=lib/env_merge.sh
. "$env_merge_lib"

# A loopback bind behind a proxy on this host needs the public hostname in
# HTTP_ALLOWED_HOSTS, or every proxied request is answered 403
# (env_render_allowed_hosts in scripts/lib/env_merge.sh). Judged on the bind the
# server will run with: a re-run keeps an HTTP_HOST already in the file, whatever
# --bind says.
effective_bind="$HTTP_BIND"
if [[ "$OVERWRITE_ENV" != true && -n "$(existing_env_value HTTP_HOST)" ]]; then
	effective_bind="$(existing_env_value HTTP_HOST)"
fi
if ! allowed_hosts="$(env_render_allowed_hosts "$effective_bind" "$PUBLIC_URL")"; then
	allowed_hosts=""
	warn "no hostname could be read from --public-url ${PUBLIC_URL}, so HTTP_ALLOWED_HOSTS"
	warn "is left empty and a proxy forwarding that hostname will be answered 403."
fi
if [[ -n "$allowed_hosts" ]]; then
	info "loopback bind behind ${PUBLIC_URL}: HTTP_ALLOWED_HOSTS=${allowed_hosts}"
fi

# Substituted with bash parameter expansion rather than sed: the generated
# base64 key contains '/' and '+', which would otherwise need escaping.
rendered="$(<"$template")"
rendered="${rendered//\{\{TRANSPORT_MODE\}\}/$transport_mode}"
rendered="${rendered//\{\{NODE_ENV\}\}/$NODE_ENV_VALUE}"
rendered="${rendered//\{\{HTTP_PORT\}\}/$HTTP_PORT}"
rendered="${rendered//\{\{HTTP_BIND\}\}/$HTTP_BIND}"
rendered="${rendered//\{\{HTTP_ALLOWED_HOSTS\}\}/$allowed_hosts}"
rendered="${rendered//\{\{DATA_DIR\}\}/$DATA_DIR}"
rendered="${rendered//\{\{APP_DIR\}\}/$APP_DIR}"
rendered="${rendered//\{\{MCP_CREDS_KEY\}\}/$creds_key}"
rendered="${rendered//\{\{AMQP_ENABLED\}\}/$amqp_enabled}"
rendered="${rendered//\{\{AMQP_URL\}\}/$amqp_url}"
rendered="${rendered//\{\{OAUTH_ENABLED\}\}/$oauth_enabled}"
rendered="${rendered//\{\{OAUTH_RESOURCE_SERVER_URI\}\}/$oauth_resource_server_uri}"
# Audience enforcement is enabled ONLY when the mapper above was verified by read-back. Setting it
# on an unverified mapper would 401 every request, and the operator would be debugging this server
# rather than Keycloak. An empty value disables the check and is the safe default.
oauth_audience=""
if [[ "${verified_audience:-}" == "${PUBLIC_URL:-}" && -n "${PUBLIC_URL:-}" ]]; then
	oauth_audience="${PUBLIC_URL}"
fi
rendered="${rendered//\{\{OAUTH_AUDIENCE\}\}/$oauth_audience}"
rendered="${rendered//\{\{OAUTH_VALIDATE_ISSUER\}\}/true}"
rendered="${rendered//\{\{OAUTH_AUTHORIZATION_SERVER\}\}/$oauth_authorization_server}"
rendered="${rendered//\{\{OAUTH_INTROSPECTION_ENDPOINT\}\}/$oauth_introspection_endpoint}"
rendered="${rendered//\{\{OAUTH_CLIENT_ID\}\}/$oauth_client_id}"
rendered="${rendered//\{\{OAUTH_CLIENT_SECRET\}\}/$oauth_client_secret}"

if [[ "$rendered" == *'{{'*'}}'* ]]; then
	die "unsubstituted placeholder left in ${template}: $(grep -o '{{[A-Z_]*}}' <<<"$rendered" | sort -u | tr '\n' ' ')"
fi

# Staged inside ENV_DIR so the final move is a rename on the same filesystem:
# the env file is never half-written, and never briefly missing. mktemp -d makes
# it 0700, so the rendered secrets are not readable in the window before the
# move.
env_stage="$(mktemp -d "${ENV_DIR}/.install.XXXXXX")"

{
	echo "# Generated by scripts/install_ubuntu.sh on $(date -Is)."
	echo "# Edit in place, then: systemctl restart ${SERVICE_NAME}"
	echo "# Source template: scripts/server.env.template"
	echo "#"
	echo "# Re-running the installer PRESERVES every key set in this file: the"
	echo "# template supplies defaults, the value here wins. Comments you add are"
	echo "# NOT carried across — values are. Re-run with --overwrite-env to take"
	echo "# the template's values instead."
	echo
	printf '%s\n' "$rendered"
} > "${env_stage}/rendered"

if [[ "$OVERWRITE_ENV" == true ]]; then
	if [[ -f "$ENV_FILE" ]]; then
		warn "--overwrite-env: discarding hand-edited settings in ${ENV_FILE}"
	fi
	cp "${env_stage}/rendered" "${env_stage}/merged"
else
	# The template is only the DEFAULT for each key; anything already in
	# $ENV_FILE wins. Before this, the write was a truncating `>` with three
	# secrets read back by name, so every other operator edit — REQUIRE_SIGNATURES
	# above all — was reverted on each redeploy, silently.
	env_merge_write "${env_stage}/rendered" "$ENV_FILE" "${env_stage}/merged" \
		> "${env_stage}/notes"

	kept_keys=(); extra_keys=(); dup_keys=(); partial_keys=()
	while read -r kind key; do
		case "$kind" in
			kept)    kept_keys+=("$key") ;;
			extra)   extra_keys+=("$key") ;;
			dup)     dup_keys+=("$key") ;;
			partial) partial_keys+=("$key") ;;
		esac
	done < "${env_stage}/notes"

	if ((${#extra_keys[@]})); then
		info "carried over ${#extra_keys[@]} setting(s) the template does not assign:"
		info "  ${extra_keys[*]}"
	fi
	if ((${#dup_keys[@]})); then
		warn "assigned more than once in the previous ${ENV_FILE}; kept the last"
		warn "value, which is the one systemd was using: ${dup_keys[*]}"
	fi
	if ((${#partial_keys[@]})); then
		warn "${ENV_FILE} did not end with a newline. That is what a write killed"
		warn "part-way leaves behind, so the value kept for this setting may be a"
		warn "truncated fragment rather than what you set: ${partial_keys[*]}"
		warn "Check it, or re-run with --overwrite-env to take this run's value."
	fi
	if ((${#kept_keys[@]})); then
		# Names only, never values: this file holds MCP_CREDS_KEY, the OAuth
		# client secret and the AMQP password.
		warn "KEPT your existing values for ${#kept_keys[@]} setting(s) that this run"
		warn "would otherwise have changed:"
		warn "  ${kept_keys[*]}"
		warn "so any flag you passed for those had NO effect. Edit ${ENV_FILE}"
		warn "and restart, or re-run with --overwrite-env to take this run's values."

		# The names above are not enough when the setting came from a flag typed
		# on THIS command line: an operator who passes --port and gets the old
		# port needs the two values side by side to believe it. Existing values
		# still win — this only makes the surprise visible. env_merge_flag_report
		# withholds the values of secret-bearing keys whatever it is handed, so
		# this list stays a list of flags rather than a list of things safe to
		# print.
		#
		# The pair list below is a CONSTANT: it says which flag owns which key,
		# not which flag was used. $FLAGS_TYPED is what says that, and without it
		# a bare re-run of an OAuth-enabled host reported `--with-oauth asked for
		# 'false'` — a flag that can only ask for true, on a command line that did
		# not mention it. Pairs whose flag is absent from $FLAGS_TYPED are
		# dropped; their keys are already named in the kept list printed above.
		while IFS= read -r flag_line; do
			warn "  ${flag_line}"
		done < <(env_merge_flag_report "${env_stage}/rendered" "${env_stage}/merged" \
			"${FLAGS_TYPED[*]:-}" \
			HTTP_PORT:--port \
			HTTP_HOST:--bind \
			HTTP_ALLOWED_HOSTS:--public-url \
			NODE_ENV:--node-env \
			TRANSPORT_MODE:--no-amqp \
			AMQP_ENABLED:--no-amqp \
			OAUTH_ENABLED:--with-oauth \
			OAUTH_INTROSPECTION_ENDPOINT:--with-oauth \
			OAUTH_CLIENT_ID:--with-oauth \
			OAUTH_AUTHORIZATION_SERVER:--keycloak-public-url \
			OAUTH_RESOURCE_SERVER_URI:--public-url \
			OAUTH_AUDIENCE:--public-url \
		)
	fi
fi

chown root:"$APP_USER" "${env_stage}/merged"
chmod 640 "${env_stage}/merged"
mv -f "${env_stage}/merged" "$ENV_FILE"
rm -rf "${env_stage:?}"
ok "wrote environment (root:${APP_USER}, mode 0640)"

# ------------------------------------------------------------------ systemd --

step "Installing systemd unit"

amqp_after=""
[[ "$WITH_AMQP" == true ]] && amqp_after=" rabbitmq-server.service"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=MCP Open Discovery Server
Documentation=https://github.com/VibeForge-Systems/mcp-open-discovery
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

# The net-utils, nmap and snmp plugins spawn external binaries, which no Node
# flag constrains — on a bare-host install THIS UNIT is their security
# boundary, exactly as the container is in the docker/ lab (docs/SECURITY_MODEL.md,
# docs/PLUGIN_SANDBOXING.md). Everything below sizes that boundary while still
# letting those plugins do their one job: spawn nmap, snmpwalk, ping and
# friends, and open the sockets those tools need.

# nmap needs raw sockets. Ambient capabilities hand CAP_NET_RAW/CAP_NET_ADMIN
# to every child without setuid; the installer additionally setcaps
# /usr/bin/nmap, and both grants are bounded by CapabilityBoundingSet. Keep
# the setcap list inside the bounding set: a file capability the bounding set
# masks makes execve of nmap fail with EPERM outright (the +e effective bit
# turns "insufficient caps" into an exec error), which surfaces as every scan
# tool failing. Keep AmbientCapabilities a subset too, or the unit refuses to
# start. testing/test_exec_boundary_parity.js pins both pairings.
AmbientCapabilities=CAP_NET_RAW CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_RAW CAP_NET_ADMIN CAP_NET_BIND_SERVICE

# NoNewPrivileges stays unset, but not for the reason an earlier revision
# gave. Two facts, so the next hardening pass does not re-litigate blind:
#  - The seccomp-backed options below do NOT switch no_new_privs on for a
#    system service: PID 1 is privileged and installs the filters with
#    CAP_SYS_ADMIN (systemd context_has_no_new_privileges gates the
#    implication on manager privilege). The unprivileged per-user manager is
#    the case that implies it — measured on systemd 259: a transient USER
#    unit gets NoNewPrivs:1 from LockPersonality alone. Either way, a live
#    deployment of this unit runs SYN scans successfully, so adding the
#    options below does not change what nmap can do.
#  - Explicit NoNewPrivileges=yes makes the kernel refuse the file-capability
#    elevation on /usr/bin/nmap ("file capabilities will not add to the
#    permitted set"). The AmbientCapabilities line should keep
#    CAP_NET_RAW/CAP_NET_ADMIN alive through the intersection the kernel
#    applies instead, but that interaction is subtle and unverified on a real
#    deployment, so this unit does not bet SYN scans on it.
# What NNP would add — no setuid binary can raise privileges from here — is
# mostly delivered already: the bounding set caps ANY elevation, setuid-root
# included, at the three network capabilities, RestrictSUIDSGID blocks
# creating new setuid files, and ProtectSystem=strict keeps the system tree
# unwritable. An operator who wants it anyway: systemctl edit, add
# NoNewPrivileges=yes, and verify a SYN scan still succeeds before trusting
# the override.

# The application tree is read-only at runtime; all writes go to DATA_DIR.
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=${DATA_DIR}
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

# Blocks socket families nothing here uses (AF_VSOCK, AF_BLUETOOTH, AF_ALG,
# ...). Every listed family is load-bearing: AF_PACKET is how libpcap captures
# the replies for nmap SYN scans, AF_NETLINK is interface and route
# enumeration (nmap, getifaddrs), AF_UNIX is nss-resolve and journal
# plumbing, AF_INET/AF_INET6 is everything else. Removing one breaks
# discovery tools at runtime, not at unit start — the parity test pins the
# list. Note this filters socket(2) only.
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK AF_PACKET
# Stops 32-bit-ABI syscalls bypassing the seccomp-backed options around it.
SystemCallArchitectures=native
# Neither node nor any spawned discovery tool creates namespaces, and
# unprivileged user namespaces are a recurring local-privilege-escalation
# ingredient.
RestrictNamespaces=yes
# No module loading, no kernel log access, no clock changes, no sethostname.
# The bounding set already withholds the capabilities; these close the
# syscall and filesystem paths as well.
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectClock=yes
ProtectHostname=yes
# Minimal private /dev. Raw network access is sockets, which this does not
# touch; device nodes are not something discovery tools use.
PrivateDevices=yes
# No realtime scheduling — a CPU-starvation lever nothing here needs.
RestrictRealtime=yes

# Considered and REJECTED, with reasons, so a later sweep does not add them:
#  - MemoryDenyWriteExecute: breaks V8's JIT; node dies at startup.
#  - SystemCallFilter=@system-service: would need re-auditing against every
#    binary the exec plugins spawn on every Ubuntu release, and a miss is a
#    silent SIGSYS kill mid-scan.
#  - ProtectProc=invisible: hides /proc/1 (whose cgroup file the snmp
#    plugin's container detection reads — hidden would masquerade as absent)
#    and other processes' entries that netstat PID attribution reads.

# DEFENCE IN DEPTH ON THE ARCHIVE LIMITS, not a substitute for them.
#
# A plugin install decompresses attacker-chosen bytes BEFORE the signature is
# verified. src/plugins/integrity/archive-limits.ts bounds that in-process at
# PLUGIN_MAX_ARCHIVE_ENTRY_BYTES per inflate, one entry live at a time.
#
# MEASURED, not estimated — peak RSS driving a max-budget hostile archive
# (ten declared-0 60 MiB entries against the 256 MiB total) through the real
# import path on node v22.22.1:
#
#     per-entry cap   peak RSS
#     10 MiB          120,868 KB
#     30 MiB          194,572 KB
#     64 MiB (default)  262,052 KB
#
# Peak tracks the PER-ENTRY cap and is flat in the number of entries (60 MiB x4
# and 60 MiB x10 both peak at ~258 MB), which is the streaming bound working.
# It is ~3.3x the per-entry cap rather than 1x because the allocator does not
# return freed multi-megabyte pages promptly. An earlier estimate of "~114 MiB"
# was arithmetic on the cap alone and was wrong by a factor of two.
#
# So 1G is ~4x headroom over the measured 262 MB default worst case. It is a
# backstop, not the primary bound: if the in-process bound is ever lost, the
# failure becomes a cgroup kill of one unit that systemd restarts, instead of
# the OOM killer picking a victim elsewhere on the host.
#
# RAISE THIS IF YOU RAISE PLUGIN_MAX_ARCHIVE_ENTRY_BYTES, by roughly
# 3.3 x the new cap plus 60 MB. At that variable's own 512 MiB ceiling the peak
# would be ~1.7 GB and this 1G limit would kill legitimate installs.
MemoryMax=1G

# Plugin archives unpack HERE, not in /tmp. PrivateTmp=yes above gives this unit
# a private tmpfs — RAM — so staging there means a 256 MiB archive is 256 MiB of
# unreclaimable memory that df cannot see, on top of the process's own heap.
# Under ProtectSystem=strict, DATA_DIR is the one writable volume, so pointing
# staging at it makes those bytes real, visible, bounded disk. Orphans left by a
# SIGKILL are swept at startup — try/finally does not survive a kill, and moving
# off tmpfs removed the accidental cleanup PrivateTmp used to provide.
Environment=PLUGIN_STAGING_DIR=${DATA_DIR}/plugin-staging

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
