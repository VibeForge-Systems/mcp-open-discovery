#!/bin/bash -p
# SPDX-License-Identifier: MPL-2.0
#
# od-deploy — deploy one release tag to a host that scripts/install_ubuntu.sh
# set up, from a bare repository on that same host. docs/OPERATIONS.md,
# "Push to deploy", is the operator's guide.
#
#   od-deploy <tag>                build the tag beside the live release, then switch
#   od-deploy --allow-older <tag>  the same, for a tag older than the live release
#   od-deploy --rollback           put back the release and the state the last deploy replaced
#   od-deploy --config <file> ...  any of these, with the settings in <file>
#
# It runs as root, normally started by the repository's post-receive hook
# through od-deploy-push, the one command the deploy account may run as root,
# which passes a tag and nothing else. It is INSTALLED as /usr/local/sbin/od-deploy by
# setup-push-deploy.sh and never run from a pushed tree: whoever may push
# decides what the service account runs, and must not also decide what root
# runs.
#
# The order is what makes it safe to run unattended:
#   1. refuse anything that is not a release tag on `main`, a tag older than
#      the live release, and, when an allowed-signers file is installed, a
#      tag not signed under its own name by a listed key;
#   2. build the new tree BESIDE the live one, each build step in a sandboxed
#      transient unit (build_step below). The old release keeps serving, and
#      a build that fails leaves the host exactly as it was;
#   3. stop, end whatever the service account still runs, copy DATA_DIR and
#      the env file, rename the trees, start. The service is down for these
#      steps, and any of them can fail: a full disk, a failed rename, a start
#      systemd refuses. A failure before the new release starts puts the
#      trees and root's record back and starts the previous release; a failure
#      of the start itself is handled as in step 4;
#   4. wait for /health to report the new version. If it does not, put the old
#      tree and the copied state back and start that instead.
#
# State is restored on a rollback because the server changes its plugin
# database in place at startup and has no way back to an earlier schema
# (docs/OPERATIONS.md, "Before you upgrade").
#
# Exit status: 0 deployed (or already deployed), 1 refused or failed before
# the service was stopped (nothing changed), 2 the new release is not live and
# the previous one is live again (it was not healthy, did not start, or the
# switch failed part way), 3 the previous release did not come back healthy.

set -euo pipefail

# NOTHING IS TAKEN FROM THE CALLER'S ENVIRONMENT. `-p` on the first line keeps bash from reading
# BASH_ENV or importing functions, and everything the caller exported is dropped here, so no
# variable decides what root reads, writes or runs, for this script or a command it starts.
for name in $(compgen -e); do unset -v "$name" 2>/dev/null || true; done
umask 022

# Paths, names and limits have the defaults below. Root changes one in CONFIG, a line per setting,
# NAME=value, under the names used below (docs/OPERATIONS.md, "Push to deploy"). It is read, not
# sourced. testing/test_push_deploy.js drives this file against a temporary directory the same way.
CONFIG=/etc/mcp-open-discovery/od-deploy.conf
OWN_CONFIG=false
SETTINGS=" OD_DEPLOY_REPO OD_DEPLOY_USER OD_APP_DIR OD_APP_USER OD_DATA_DIR OD_ENV_FILE OD_BACKUP_ROOT
 OD_LIVE_RECORD OD_LOG_DIR OD_BUILD_HOME OD_LOCK_FILE OD_SERVICE OD_HEALTH_URL OD_ALLOWED_SIGNERS
 OD_MAIN_REF OD_KEEP OD_MIN_FREE_MB OD_HEALTH_TRIES OD_HEALTH_INTERVAL OD_PATH "

config_refused() {
	printf 'od-deploy: %s\n' "$*" >&2
	exit 1
}
if [[ $# -ge 3 && "$1" == --config ]]; then
	CONFIG="$2"
	OWN_CONFIG=true
	shift 2
	[[ -e "$CONFIG" ]] || config_refused "no such file: ${CONFIG}"
fi
if [[ -e "$CONFIG" || -L "$CONFIG" ]]; then
	# -O: owned by the account this runs as, which on a host is root.
	[[ -f "$CONFIG" && ! -L "$CONFIG" && -O "$CONFIG" && -z "$(PATH=/usr/bin:/bin find "$CONFIG" -perm /022)" ]] \
		|| config_refused "${CONFIG} must be a regular file that root owns and nobody else can write"
	while IFS= read -r line || [[ -n "$line" ]]; do
		[[ -n "$line" && "$line" != \#* ]] || continue
		name="${line%%=*}"
		[[ "$line" == *=* && "$name" =~ ^OD_[A-Z_]+$ && "${SETTINGS//$'\n'/ }" == *" ${name} "* ]] \
			|| config_refused "${CONFIG}: not a setting: ${name}"
		printf -v "$name" '%s' "${line#*=}"
	done <"$CONFIG"
fi
export PATH="${OD_PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"

REPO="${OD_DEPLOY_REPO:-/srv/od-deploy/mcp-open-discovery.git}"
REPO_USER="${OD_DEPLOY_USER:-oddeploy}"
APP_DIR="${OD_APP_DIR:-/opt/mcp-open-discovery}"
APP_USER="${OD_APP_USER:-mcpod}"
DATA_DIR="${OD_DATA_DIR:-/var/lib/mcp-open-discovery}"
ENV_FILE="${OD_ENV_FILE:-/etc/mcp-open-discovery/server.env}"
BACKUP_ROOT="${OD_BACKUP_ROOT:-/var/backups/mcp-open-discovery}"
# Root's own record of which commit is live. APP_DIR/REVISION says the same,
# for people, but on a tree an earlier od-deploy built the service account can rewrite that file.
LIVE_RECORD="${OD_LIVE_RECORD:-/var/lib/od-deploy/live-commit}"
LOG_DIR="${OD_LOG_DIR:-/var/log/mcp-open-discovery-deploy}"
# The build's HOME, and with it npm's cache and node-gyp's: the service
# account's, in a directory of root's (build_step below).
BUILD_HOME="${OD_BUILD_HOME:-/var/cache/od-deploy/build-home}"
# In a directory of root's own, not /run/lock: that one is writable by every
# account, so any of them could create the file first (and, with
# fs.protected_regular on, make root's open of it fail) or put a symlink there.
LOCK_FILE="${OD_LOCK_FILE:-/run/od-deploy/lock}"
SERVICE="${OD_SERVICE:-mcp-open-discovery}"
# Where /health answers is read from ENV_FILE (health_url below), the way the
# unit reads it. OD_HEALTH_URL replaces that, for the tests and for root.
ALLOWED_SIGNERS="${OD_ALLOWED_SIGNERS:-/etc/mcp-open-discovery/deploy-allowed-signers}"
MAIN_REF="${OD_MAIN_REF:-refs/heads/main}"
# Previous releases, and their state copies, kept for --rollback.
KEEP="${OD_KEEP:-1}"
# A tree is ~75 MB built, and the state copy is the size of DATA_DIR.
MIN_FREE_MB="${OD_MIN_FREE_MB:-1024}"
HEALTH_TRIES="${OD_HEALTH_TRIES:-45}"
HEALTH_INTERVAL="${OD_HEALTH_INTERVAL:-2}"

say() { printf '==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() {
	printf 'od-deploy: %s\n' "$*" >&2
	exit 1
}

usage() {
	cat >&2 <<'EOF'
usage: od-deploy <tag>                deploy a release tag (v1.2.3, v1.0.0-beta.2)
       od-deploy --allow-older <tag>  deploy a tag older than the live release
       od-deploy --rollback           restore the release and state the last deploy replaced
       od-deploy --config <file> ...  the same, with the settings in <file>
EOF
	exit 1
}

# THREE argument lists, and nothing else. The two options are root's: the
# deploy account reaches this file only through od-deploy-push, which passes
# one tag. This file still refuses every other shape itself, `v1 --rollback`
# and `v1 anything` included, so that what a push can do does not rest on
# the wrapper alone.
MODE=deploy
TAG=""
ALLOW_OLDER=false
if [[ $# -eq 2 && "$1" == --allow-older ]]; then
	ALLOW_OLDER=true
	shift
fi
[[ $# -eq 1 ]] || usage
case "$1" in
	--rollback)
		[[ "$ALLOW_OLDER" == false ]] || usage
		MODE=rollback
		;;
	*)
		[[ "$1" =~ ^v[0-9][0-9A-Za-z.+-]*$ ]] || usage
		TAG="$1"
		;;
esac

# With settings of its own another account may run this too: it then has only its own rights.
[[ "${EUID}" -eq 0 || "$OWN_CONFIG" == true ]] || die "must run as root"
[[ "$KEEP" =~ ^[0-9]+$ ]] || die "OD_KEEP must be a whole number"

# ---------------------------------------------------------------- logging --
#
# Everything below is also written to a log file, and survives the pusher
# going away. A deploy is started over an SSH connection that can drop between
# "stopped the old release" and "started the new one"; this must not be the
# step that leaves the service down. HUP is ignored, and `tee -p` keeps
# writing the file when the pipe back to the pusher has closed.
trap '' HUP
# Root's alone: the log names paths and commits on a production host. The
# tight umask is for the log file only, which the tee below creates; the
# tree that gets built keeps the modes an installer run gives it.
install -d -m 700 "$LOG_DIR"
previous_umask="$(umask)"
umask 077
LOG_FILE="${LOG_DIR}/$(date -u +%Y%m%dT%H%M%SZ)-${TAG:-rollback}.log"
exec > >(
	trap '' HUP INT TERM
	exec tee -p -a "$LOG_FILE"
) 2>&1
TEE_PID=$!
umask "$previous_umask"
# A tree being built that must not outlive a failure; empty once it is live.
HALF_BUILT=""
# shellcheck disable=SC2329 # the EXIT trap below calls it
finish() {
	local status=$?
	[[ -z "$HALF_BUILT" ]] || rm -rf -- "$HALF_BUILT"
	# Close our ends so tee sees end-of-file, then wait for it: without the
	# wait the last lines can still be in the pipe when the caller reads the
	# exit status.
	exec >&- 2>&-
	wait "$TEE_PID" 2>/dev/null || true
	exit "$status"
}
trap finish EXIT

# One deploy at a time. A second push while one runs is refused, not queued:
# the pusher finds out now instead of deploying over a half-switched tree.
#
# The lock's directory must be this account's own, and a real directory, so
# no other account can have put a file or a link where the lock goes. It is
# opened to append: opening it never truncates anything, whatever it is.
lock_dir="$(dirname "$LOCK_FILE")"
install -d -m 700 "$lock_dir"
[[ ! -L "$lock_dir" && "$(stat -c %u "$lock_dir")" == "$EUID" ]] \
	|| die "${lock_dir} must be a directory owned by uid ${EUID}, not a link"
exec 9>>"$LOCK_FILE"
flock -n 9 || die "another deploy is running (${LOCK_FILE})"

# ---------------------------------------------------------------- helpers --

# Runs a command as a less-privileged account, cut off from this process:
# its own session, so it has no controlling terminal, nothing on stdin, and
# without the lock descriptor. Root may be running this from a terminal (a
# retry, --allow-older), and what runs here reads pushed content. Sharing
# root's terminal with it would let it type into root's shell.
detached_as() {
	local user="$1"
	shift
	setsid -w runuser -u "$user" -- "$@" </dev/null 9>&-
}

# Runs one build step in the tree being built ($1), as the service account,
# in a transient unit of its own. The build is pushed code: npm ci runs every
# dependency's lifecycle scripts, dev dependencies' included, and npm run
# build runs the release's own. Run through runuser it saw the host as the
# service account does: that account can read the server's state and server.env. The unit is
# confined like the service (install_ubuntu.sh writes its unit), and tighter
# where a build needs less:
#   - the filesystem is read-only (ProtectSystem=strict) except for the tree
#     being built and BUILD_HOME; no home directories, a /tmp and a /dev of
#     its own;
#   - DATA_DIR and ENV_FILE are not there at all: the server's state and
#     secrets are not the build's to read;
#   - no capabilities, and no way to gain one (an empty bounding set,
#     NoNewPrivileges). The service keeps CAP_NET_RAW and CAP_NET_ADMIN for
#     nmap; a build needs neither;
#   - the service's socket families except AF_PACKET, which only nmap's
#     capture uses. npm ci needs the registry, so the network stays;
#   - the service's kernel, namespace, personality and realtime limits.
# systemd ends whatever a step leaves running when the step ends: all of it
# is in the unit's cgroup.
#
# HOME is BUILD_HOME, not DATA_DIR: npm reads
# ~/.npmrc, and reuses what its cache and node-gyp's hold, and the running
# server can write DATA_DIR. A server that could plant those would choose what the next
# release is built from. BUILD_HOME is the service account's, in a directory
# of root's, so that account cannot put a link in its place either, and the
# service's own unit cannot write it.
#
# The unit gets nothing from this process but its three standard streams
# (--pipe): stdin is /dev/null, so a root terminal never reaches it, and
# stdout and stderr are the deploy log. Its environment is systemd's, plus
# HOME. --wait returns the step's exit status. systemd-run itself keeps the
# lock descriptor, so the lock is held for as long as a step runs. Keep the
# command to fixed words: systemd 254 and later expand `$NAME` in it, as they
# do in ExecStart=.
#
# better-sqlite3 is compiled rather than downloaded: its release publishes no
# checksum for the prebuilt binary. With the headers of the installed Node.js
# present, as Ubuntu's npm brings them, nothing is fetched for it.
build_step() {
	local tree="$1"
	shift
	local -a native=(--setenv=npm_config_build_from_source=true)
	[[ ! -f /usr/include/node/node.h ]] || native+=(--setenv=npm_config_nodedir=/usr)
	systemd-run --quiet --wait --pipe --collect \
		--uid="$APP_USER" --gid="$APP_USER" \
		-p WorkingDirectory="$tree" \
		--setenv=HOME="$BUILD_HOME" "${native[@]}" \
		-p ProtectSystem=strict \
		-p ReadWritePaths="$tree" \
		-p ReadWritePaths="$BUILD_HOME" \
		-p InaccessiblePaths="$DATA_DIR" \
		-p InaccessiblePaths="-${ENV_FILE}" \
		-p ProtectHome=yes \
		-p PrivateTmp=yes \
		-p PrivateDevices=yes \
		-p NoNewPrivileges=yes \
		-p CapabilityBoundingSet= \
		-p "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" \
		-p RestrictNamespaces=yes \
		-p RestrictSUIDSGID=yes \
		-p RestrictRealtime=yes \
		-p LockPersonality=yes \
		-p SystemCallArchitectures=native \
		-p ProtectKernelTunables=yes \
		-p ProtectKernelModules=yes \
		-p ProtectKernelLogs=yes \
		-p ProtectControlGroups=yes \
		-p ProtectClock=yes \
		-p ProtectHostname=yes \
		-- "$@" </dev/null
}

# git runs as the account that owns the repository, never as root: a
# repository is input from whoever may push, and git reads configuration from
# it. (git also refuses a repository owned by someone else outright.)
#
# --no-replace-objects: a replace ref makes git read one object in place of
# another, and whoever may push can push one. With them honoured, the commit
# the checks below look at need not be the commit that gets built.
repo_git() { detached_as "$REPO_USER" git --no-replace-objects --git-dir="$REPO" "$@"; }

live_record() { [[ -f "$LIVE_RECORD" ]] && head -n 1 "$LIVE_RECORD" || true; }
set_live_record() {
	if [[ -n "$1" ]]; then
		install -d -m 700 "$(dirname "$LIVE_RECORD")"
		printf '%s\n' "$1" >"$LIVE_RECORD"
	else
		rm -f -- "$LIVE_RECORD"
	fi
}

# One setting from ENV_FILE, as the unit's EnvironmentFile= reads it: the last
# KEY=value line, trimmed, with one pair of surrounding quotes removed. Empty
# when the file or the key is missing.
env_file_value() {
	[[ -f "$ENV_FILE" ]] || return 0
	local value
	value="$(sed -n "s/^[[:space:]]*${1}[[:space:]]*=//p" "$ENV_FILE" | tail -n 1)"
	value="${value#"${value%%[![:space:]]*}"}"
	value="${value%"${value##*[![:space:]]}"}"
	if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then
		value="${BASH_REMATCH[1]}"
	fi
	printf '%s' "$value"
}

# Where the service answers /health: the port and address the installer wrote
# to ENV_FILE (--port, --bind), with the server's own defaults, so a host
# installed on another port or address is checked where it listens. Read at
# every check, because a rollback can put an earlier ENV_FILE back. Fails,
# printing nothing, when the values cannot make a URL.
health_url() {
	if [[ -n "${OD_HEALTH_URL:-}" ]]; then
		printf '%s\n' "$OD_HEALTH_URL"
		return 0
	fi
	local port host
	# The server reads HTTP_PORT, then PORT (src/server.ts).
	port="$(env_file_value HTTP_PORT)"
	[[ -n "$port" ]] || port="$(env_file_value PORT)"
	[[ -n "$port" ]] || port=6270
	[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port >= 1 && 10#$port <= 65535)) || return 1
	host="$(env_file_value HTTP_HOST)"
	host="${host#[}"
	host="${host%]}"
	case "$host" in
		"" | 0.0.0.0) host=127.0.0.1 ;; # unset: the server binds 127.0.0.1; 0.0.0.0 includes it
		::) host=::1 ;;                  # every IPv6 address, loopback included
	esac
	[[ "$host" =~ ^[A-Za-z0-9.:-]+$ ]] || return 1
	[[ "$host" == *:* ]] && host="[${host}]"
	printf 'http://%s:%s/health\n' "$host" "$((10#$port))"
}

health_body() {
	local url
	url="$(health_url)" || return 1
	curl -fsS -m 5 "$url" 2>/dev/null
}

# Waits for /health to say healthy and, when given a version, to say that
# version: a port answered by the wrong build is not a successful deploy.
wait_healthy() {
	local want_version="${1:-}" body
	for ((i = 0; i < HEALTH_TRIES; i++)); do
		if body="$(health_body)" && [[ "$body" == *'"status":"healthy"'* ]]; then
			if [[ -z "$want_version" || "$body" == *"\"version\":\"${want_version}\""* ]]; then
				return 0
			fi
		fi
		sleep "$HEALTH_INTERVAL"
	done
	return 1
}

# Read as the service account: a build can leave package.json a link to any file. Read as root, the first "version" line of a
# file only root may read would be echoed to whoever pushed.
tree_version() {
	local json
	json="$(detached_as "$APP_USER" cat -- "$1/package.json" 2>/dev/null)" || return 0
	sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' <<<"$json" | head -n 1
}

# The commit a tree's REVISION names, or nothing. Read as the service account, for the same reason.
tree_revision() {
	local id
	id="$(detached_as "$APP_USER" head -n 1 -- "$1/REVISION" 2>/dev/null || true)"
	[[ ! "$id" =~ ^[0-9a-f]{40,64}$ ]] || printf '%s\n' "$id"
}

# Makes a tree the service account's build wrote this account's own (root's), so that the service
# reads the release it runs and cannot change it. Called once that account has no process left, so
# none can still have a file open. Only what the service account owns gets its mode widened: a file of
# root's with secrets, such as docker/.env, stays as it is.
seal_tree() {
	find "$1" -xdev ! -type l -user "$APP_USER" -exec chmod u+rwX,go+rX,go-w,u-s,g-s {} + \
		&& find "$1" -xdev ! -type l -perm /022 -exec chmod go-w {} + \
		&& find "$1" -xdev \( -user "$APP_USER" -o -group "$APP_USER" \) -exec chown -h "${EUID}:$(id -g)" {} +
}

# Ends every process the service account still runs, once the service is
# stopped and before root copies, moves or takes over what that account owns.
# `systemctl stop` ends what runs in the service's own cgroup, and nothing
# else. The build's units end what each step leaves behind, but the account
# can run other things: what runuser starts here as it, and whatever else
# runs as it on the host, outlives the service. Left running, it could
# rewrite the tree being switched in or the one kept for a rollback, or race
# root's rsync over the state. The account is the service's, so nothing of
# its should be running while the service is stopped.
end_app_processes() {
	pkill -KILL -u "$APP_USER" 2>/dev/null || true
	for ((i = 0; i < 50; i++)); do
		pgrep -u "$APP_USER" >/dev/null 2>&1 || return 0
		sleep 0.1
	done
	info "warning: ${APP_USER} still has processes after SIGKILL; carrying on"
	return 0
}

# The nearest directory that exists, for measuring free space where a path
# will be created.
existing_dir() {
	local d="$1"
	while [[ ! -d "$d" ]]; do d="$(dirname "$d")"; done
	printf '%s\n' "$d"
}

# Newest first. Names end in a UTC timestamp, so name order is age order.
# shellcheck disable=SC2012 # the names are od-deploy's own, without spaces or newlines
newest_first() { ls -1d "$@" 2>/dev/null | sort -r || true; }

# The state copies this script made, newest first. Only names it gives them count: a backup somebody
# put in the same directory is neither removed nor taken for a copy to roll back to.
state_copies() {
	newest_first "${BACKUP_ROOT}"/*/ | grep -E '/[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}/$' || true
}

# Keep the newest $KEEP of each kind and remove the rest, so a host does not
# collect a tree per deploy. A tree a rollback withdrew is kept, for
# inspection, until the next one replaces it.
prune_old() {
	local n=0 d
	while read -r d; do
		[[ -n "$d" ]] || continue
		n=$((n + 1))
		if ((n > KEEP)); then
			info "removing old release ${d}"
			rm -rf -- "$d"
		fi
	done < <(newest_first "${APP_DIR}".prev-*)
	n=0
	while read -r d; do
		[[ -n "$d" ]] || continue
		n=$((n + 1))
		if ((n > KEEP)); then
			info "removing old state copy ${d}"
			rm -rf -- "$d"
		fi
	done < <(state_copies)
	n=0
	while read -r d; do
		[[ -n "$d" ]] || continue
		n=$((n + 1))
		((n > 1)) && rm -rf -- "$d"
	done < <(newest_first "${APP_DIR}".withdrawn-*)
	return 0
}

# Puts back the tree and the state a deploy replaced, and starts it.
#   $1  state copy directory   $2  where to move the tree being replaced
# Returns 2, having changed nothing, when the state copy is incomplete.
restore_previous() {
	local backup="$1" set_aside="$2" prev
	prev="$(cat "${backup}/prev-dir")"
	[[ -d "$prev" && -d "${backup}/data" ]] || {
		printf 'od-deploy: state copy %s is incomplete; nothing restored\n' "$backup" >&2
		return 2
	}
	systemctl stop "$SERVICE" || true
	end_app_processes
	# Called from an `if`, where `set -e` is off: each step that must not be
	# skipped past says so itself.
	mv -- "$APP_DIR" "$set_aside" || return 1
	mv -- "$prev" "$APP_DIR" || return 1
	# A tree an earlier od-deploy or installer left is the service account's.
	seal_tree "$APP_DIR" || info "warning: could not take ownership of all of ${APP_DIR}"
	rsync -a --delete --exclude .npm "${backup}/data/" "${DATA_DIR}/" || return 1
	if [[ -f "${backup}/server.env" ]] && ! cmp -s "${backup}/server.env" "$ENV_FILE"; then
		cp -p -- "${backup}/server.env" "$ENV_FILE"
	fi
	# The record goes back to what it said before that deploy, which may be
	# nothing: the tree a first deploy replaced was not one od-deploy built.
	set_live_record "$(cat "${backup}/prev-commit" 2>/dev/null || true)"
	systemctl start "$SERVICE"
	wait_healthy "$(tree_version "$APP_DIR")"
}

# --------------------------------------------------------------- rollback --

if [[ "$MODE" == rollback ]]; then
	say "Rolling back"
	backup="$(state_copies | head -n 1)"
	backup="${backup%/}"
	[[ -n "$backup" && -f "${backup}/prev-dir" ]] || die "no state copy under ${BACKUP_ROOT}; nothing to roll back to"
	# It names the tree to put live, so it has to be one this account wrote.
	[[ -O "$BACKUP_ROOT" && -O "$backup" && ! -L "$backup" && -O "${backup}/prev-dir" ]] \
		|| die "${backup} was not written by od-deploy; nothing changed"
	stamp="$(date -u +%Y%m%dT%H%M%SZ)"
	info "restoring $(cat "${backup}/prev-dir") and ${backup}/data"
	restored=0
	restore_previous "$backup" "${APP_DIR}.withdrawn-${stamp}" || restored=$?
	if ((restored == 0)); then
		# This state copy described the release that is live again; it is used up.
		rm -rf -- "$backup"
		restored_commit="$(tree_revision "$APP_DIR")"
		say "Rolled back to ${restored_commit:-the previous release}"
		exit 0
	fi
	((restored == 2)) && die "nothing changed: ${backup} is not a complete state copy"
	printf 'od-deploy: the restored release is not healthy; see journalctl -u %s\n' "$SERVICE" >&2
	exit 3
fi

# ------------------------------------------------------------- what to deploy --

say "Checking ${TAG}"
# Before anything changes: a health check that cannot be made would withdraw
# a good release.
health_at="$(health_url)" \
	|| die "cannot make a health URL from HTTP_HOST and HTTP_PORT in ${ENV_FILE}; fix them, or set OD_HEALTH_URL in ${CONFIG}"
info "health check: ${health_at}"
[[ -d "$REPO" ]] || die "no repository at ${REPO}"
# The ref is read ONCE. Everything after this line names objects by id, so a
# push that moves the tag while this runs changes nothing that is checked,
# and what is checked is what is built.
tag_oid="$(repo_git rev-parse --verify --quiet "refs/tags/${TAG}")" || die "no tag ${TAG} in ${REPO}"
commit="$(repo_git rev-parse --verify --quiet "${tag_oid}^{commit}")" || die "${TAG} does not name a commit"
short="${commit:0:12}"

# A release is a commit that went through review and the merge bar, which is
# what being on main means here. A tag on a side branch is not one.
repo_git merge-base --is-ancestor "$commit" "$MAIN_REF" 2>/dev/null \
	|| die "${TAG} (${short}) is not on ${MAIN_REF#refs/heads/}; push main first, and tag a commit on it"

# With an allowed-signers file installed, only a tag signed by a key in it
# deploys. The file is root's, so the account that pushes cannot extend it.
if [[ -f "$ALLOWED_SIGNERS" ]]; then
	tag_object="$(repo_git cat-file tag "$tag_oid" 2>/dev/null || true)"
	grep -q -- '-----BEGIN SSH SIGNATURE-----' <<<"$tag_object" \
		|| die "${TAG} carries no SSH signature, and ${ALLOWED_SIGNERS} requires one (git tag -s)"
	# The signature covers the tag OBJECT, which records the name it was
	# signed under; the ref it is pushed as is the pusher's choice. Without
	# this, the signed object for v1.0.0 pushed as refs/tags/v2.0.0 verifies.
	signed_name="$(sed -n '1,/^$/s/^tag //p' <<<"$tag_object" | head -n 1)"
	[[ "$signed_name" == "$TAG" ]] \
		|| die "the tag pushed as ${TAG} was signed under the name '${signed_name}'"
	repo_git -c "gpg.ssh.allowedSignersFile=${ALLOWED_SIGNERS}" verify-tag "$tag_oid" \
		|| die "the signature on ${TAG} is not from a key in ${ALLOWED_SIGNERS}"
	info "signature verified against ${ALLOWED_SIGNERS}"
else
	info "no ${ALLOWED_SIGNERS}: tag signatures are not required"
fi
info "${TAG} is ${commit}, on ${MAIN_REF#refs/heads/}"

# The tree is a pusher's choice, and a symbolic link in it would send whatever
# is later written or read under its name to another place on the host. A
# release tracks none, so a commit with one is refused, before it is unpacked.
tracked="$(repo_git ls-tree -r "$commit")" || die "could not list the files of ${TAG}"
link="$(grep -m 1 '^120000 ' <<<"$tracked" || true)"
[[ -z "$link" ]] || die "${TAG} tracks a symbolic link, which a release may not: ${link#*$'\t'}"
! grep -q $'\tREVISION/' <<<"$tracked" || die "${TAG} tracks a directory named REVISION; od-deploy writes a file there"

# What is live, by root's record when there is one. A host od-deploy has not
# deployed to yet has none, and APP_DIR/REVISION, when someone wrote one by
# hand, only answers "is this tag already live".
live_commit="$(live_record)"
recorded=true
if [[ -z "$live_commit" ]]; then
	recorded=false
	live_commit="$(tree_revision "$APP_DIR")"
fi

# The record says what od-deploy last put live; APP_DIR/REVISION says what
# the tree is. They part when something else replaced the tree: an installer
# run syncs a tree over APP_DIR, drops REVISION and leaves the record alone.
# Every check below would then reason about a release that is no longer
# live, and a tag newer than the record could quietly replace a newer tree.
# So a record the tree does not match stops the deploy, until root has
# looked and says so with --allow-older. REVISION is only repeated when it is a
# commit id.
tree_matches=true
if [[ "$recorded" == true ]]; then
	tree_commit="$(tree_revision "$APP_DIR")"
	if [[ "$tree_commit" != "$live_commit" ]]; then
		tree_matches=false
		shown="${tree_commit:0:12}"
		[[ -n "$shown" ]] || shown="missing or not a commit"
		[[ "$ALLOW_OLDER" == true ]] \
			|| die "the live tree (${APP_DIR}/REVISION: ${shown}) is not the release od-deploy last deployed (${live_commit:0:12}); something else, such as an installer run, replaced it. Check what is live, then, as root, run: od-deploy --allow-older ${TAG}"
		info "the live tree is not the recorded release; deploying anyway, as --allow-older asks"
	fi
fi

if [[ "$tree_matches" == true && "$live_commit" == "$commit" ]]; then
	say "${TAG} is already the live release; nothing to do"
	exit 0
fi

# A release older than the live one is refused unless root asks for it. The
# account that pushes can otherwise put back any old release, signed or not,
# with the faults it was replaced for. "Older" is ancestry, not version
# strings: the tag's commit is one the live commit already contains.
#
# It fails CLOSED: with a record that this repository cannot place (not a
# commit id, or a commit it does not have), nothing can be said about older
# or newer, and the deploy is refused.
#
# A host with no record is one od-deploy has not deployed to yet. There the
# check still runs against APP_DIR/REVISION when that names a commit the
# repository has, so a tree someone deployed by hand is not a way around it.
# Only a host with neither has nothing to compare against.
if [[ "$ALLOW_OLDER" == false ]]; then
	placed=false
	[[ "$live_commit" =~ ^[0-9a-f]{40,64}$ ]] && repo_git cat-file -e "${live_commit}^{commit}" 2>/dev/null && placed=true
	if [[ "$recorded" == true && "$placed" == false ]]; then
		die "the live release (${live_commit:0:12}) is not a commit in ${REPO}, so ${TAG} cannot be shown to be newer; as root, run: od-deploy --allow-older ${TAG}"
	fi
	if [[ "$placed" == true ]] && repo_git merge-base --is-ancestor "$commit" "$live_commit" 2>/dev/null; then
		die "${TAG} (${short}) is older than the live release (${live_commit:0:12}); as root, run: od-deploy --allow-older ${TAG}"
	fi
fi

free_mb="$(df -Pm "$(dirname "$APP_DIR")" | awk 'NR==2 {print $4}')"
((free_mb >= MIN_FREE_MB)) || die "only ${free_mb} MB free beside ${APP_DIR}; ${MIN_FREE_MB} MB needed"
# The state copy is taken with the service stopped, so running out of room for
# it is an outage, however briefly. Check for it now, while that costs nothing:
# DATA_DIR's size, a tenth more, on whatever filesystem BACKUP_ROOT is on.
data_mb="$(du -sm --exclude=.npm "$DATA_DIR" | awk '{print $1}')"
backup_free_mb="$(df -Pm "$(existing_dir "$BACKUP_ROOT")" | awk 'NR==2 {print $4}')"
need_mb=$((data_mb + data_mb / 10 + 16))
((backup_free_mb >= need_mb)) \
	|| die "only ${backup_free_mb} MB free for the state copy under ${BACKUP_ROOT}; ${DATA_DIR} needs ${need_mb} MB"

# ------------------------------------------------------------------ build --

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
new_dir="${APP_DIR}.new-${short}"
prev_dir="${APP_DIR}.prev-${stamp}"
backup="${BACKUP_ROOT}/${stamp}-${short}"

# Names carry a timestamp to the second. A second deploy inside the same
# second would move the live tree INTO the first one's directory.
[[ ! -e "$prev_dir" && ! -e "$backup" ]] || die "${prev_dir} or ${backup} already exists; try again in a second"

say "Building ${TAG} beside the live release"
rm -rf -- "$new_dir"
mkdir -p -- "$new_dir"
# From here until the switch, any failure removes the half-built tree and
# leaves the live release untouched.
HALF_BUILT="$new_dir"
# `git archive` writes the tagged commit's files and nothing else: no .git,
# no untracked file, nothing from a working tree. The archive is pushed
# content, so it is unpacked by the account that owns the repository, not by
# root: tar then cannot write outside what that account may write, or set an
# owner or a mode root would give. The tree is handed to the service account
# after, for the build.
# detached_as with the archive on stdin (detached_as itself reads /dev/null).
chown "${REPO_USER}:" "$new_dir"
repo_git archive --format=tar "$commit" \
	| setsid -w runuser -u "$REPO_USER" -- tar -x --no-same-owner -C "$new_dir" 9>&-
# Written by the account that unpacked the tree, not by root. The commit has no
# link this could follow: checked above.
printf '%s\n' "$commit" \
	| setsid -w runuser -u "$REPO_USER" -- tee -- "${new_dir}/REVISION" 9>&- >/dev/null
chown -hR "${APP_USER}:" "$new_dir"
# A unit whose ReadWritePaths= does not exist fails to start. BUILD_HOME's
# directory is root's and a real directory, as the lock's is, so no other
# account has put BUILD_HOME, or a link in its place, there.
build_home_dir="$(dirname "$BUILD_HOME")"
install -d -m 755 "$build_home_dir"
[[ ! -L "$build_home_dir" && "$(stat -c %u "$build_home_dir")" == "$EUID" ]] \
	|| die "${build_home_dir} must be a directory owned by uid ${EUID}, not a link"
install -d -m 700 "$BUILD_HOME"
chown "${APP_USER}:" "$BUILD_HOME"
info "npm ci (compiles the native SQLite addon; may take a few minutes)"
# Each step's status is systemd-run's, which --wait makes the step's own. A
# failed step is a failed build: the half-built tree goes, nothing else
# changed, and the exit status is 1, whatever the step's was.
build_step "$new_dir" npm ci --no-fund --no-audit \
	|| die "npm ci failed in its build unit (status $?); the live release is unchanged"
build_step "$new_dir" npm run build \
	|| die "npm run build failed in its build unit (status $?); the live release is unchanged"
build_step "$new_dir" npm prune --omit=dev \
	|| die "npm prune failed in its build unit (status $?); the live release is unchanged"
[[ -f "${new_dir}/dist-ts/src/main.js" ]] || die "the build produced no dist-ts/src/main.js"
new_version="$(tree_version "$new_dir")"
[[ -n "$new_version" ]] || die "could not read a version from ${new_dir}/package.json"
info "built ${new_version} (${short})"

# ----------------------------------------------------------------- switch --

say "Switching"
mkdir -p -- "$BACKUP_ROOT"
chown "${EUID}:$(id -g)" "$BACKUP_ROOT"
chmod 700 "$BACKUP_ROOT"
# A state copy without these two files would be the newest one, and the one
# --rollback picks; so it is complete, or it is not there.
{ mkdir -- "$backup" && printf '%s\n' "$prev_dir" >"${backup}/prev-dir" && live_record >"${backup}/prev-commit"; } || {
	rm -rf -- "$backup"
	die "could not start the state copy in ${backup}"
}
started_at="$(date +%s)"

# docker/.env holds Keycloak's secrets and the network it runs on. The installer writes it into the
# tree and git does not track it, so a deploy has to take it along: without it the next `docker
# compose` run by hand would start on the defaults. Called once the new tree is root's and that
# account has no process left. The build may have left a link in either place, so neither is followed.
keep_compose_env() {
	local from="${APP_DIR}/docker/.env" to="${new_dir}/docker/.env"
	[[ -e "$from" || -L "$from" ]] || return 0
	if [[ -L "$from" || ! -f "$from" || ! -O "$from" ]]; then
		info "warning: ${from} is not a file of uid ${EUID}'s; not carried over"
		return 0
	fi
	[[ -d "${new_dir}/docker" && ! -L "${new_dir}/docker" ]] || {
		info "warning: ${TAG} has no docker directory; ${from} is not carried over"
		return 0
	}
	rm -rf -- "$to" && cp -p -- "$from" "$to"
}

# From the stop to the start the service is down, so no step here may end the
# script, as `set -e` would: each one says it failed, and the caller puts back
# what was done. SWITCHED says how far it got, and STEP what it was doing.
SWITCHED=none
STEP=""
switch_in() {
	STEP="stopping ${SERVICE}"
	systemctl stop "$SERVICE" || return 1
	end_app_processes
	STEP="taking ownership of ${new_dir}"
	seal_tree "$new_dir" || return 1
	STEP="copying ${APP_DIR}/docker/.env to ${new_dir}"
	keep_compose_env || return 1
	# Copied with the server stopped, so the SQLite files and the credential
	# store are one consistent set (docs/OPERATIONS.md, "Taking a consistent copy").
	STEP="copying ${DATA_DIR} to ${backup}/data"
	rsync -a --exclude .npm "${DATA_DIR}/" "${backup}/data/" || return 1
	if [[ -f "$ENV_FILE" ]]; then
		STEP="copying ${ENV_FILE} to ${backup}"
		cp -p -- "$ENV_FILE" "${backup}/server.env" || return 1
	fi
	STEP="moving ${APP_DIR} to ${prev_dir}"
	mv -- "$APP_DIR" "$prev_dir" || return 1
	SWITCHED=old-out
	STEP="moving ${new_dir} to ${APP_DIR}"
	mv -- "$new_dir" "$APP_DIR" || return 1
	SWITCHED=new-in
	HALF_BUILT=""
	STEP="recording ${commit} in ${LIVE_RECORD}"
	set_live_record "$commit" || return 1
	# From here the new release may have run, and written to DATA_DIR, even
	# when systemd reports that the start failed.
	SWITCHED=started
	STEP="starting ${SERVICE}"
	systemctl start "$SERVICE" || return 1
}

# Undoes a switch that failed before the new release started, and starts the
# previous release again. DATA_DIR needs nothing put back: the service was
# stopped and the new release never ran, and the state copy only read from it.
put_back_switch() {
	case "$SWITCHED" in
		new-in)
			mv -- "$APP_DIR" "${APP_DIR}.withdrawn-${stamp}" || return 1
			mv -- "$prev_dir" "$APP_DIR" || return 1
			;;
		old-out)
			mv -- "$prev_dir" "$APP_DIR" || return 1
			;;
	esac
	# The record matters less than the service: a record that cannot be put
	# back (a full disk) is reported, and the previous release starts anyway.
	set_live_record "$(cat "${backup}/prev-commit" 2>/dev/null || true)" \
		|| info "warning: could not put back ${LIVE_RECORD}; check that it names the live commit"
	# The state copy is of a deploy that did not happen, and may be partial.
	# Left in place it would be the newest, the one --rollback picks.
	rm -rf -- "$backup"
	systemctl start "$SERVICE" || return 1
	wait_healthy "$(tree_version "$APP_DIR")"
}

if switch_in; then
	if wait_healthy "$new_version"; then
		info "healthy after $(($(date +%s) - started_at))s: $(health_body | head -c 160)"
		prune_old
		say "Deployed ${TAG} (${short})"
		info "roll back with: od-deploy --rollback"
		exit 0
	fi
	say "DEPLOY FAILED: ${TAG} did not report healthy as ${new_version}; rolling back"
elif [[ "$SWITCHED" == started ]]; then
	say "DEPLOY FAILED: ${SERVICE} did not start on ${TAG}; rolling back"
else
	say "DEPLOY FAILED while ${STEP}, before ${TAG} started; putting the previous release back"
	if put_back_switch; then
		say "Put back. The previous release is live again; ${TAG} is not"
		exit 2
	fi
	printf 'od-deploy: THE PREVIOUS RELEASE DID NOT COME BACK HEALTHY after a failed switch. ' >&2
	printf 'Live tree: %s; previous tree: %s. See journalctl -u %s\n' "$APP_DIR" "$prev_dir" "$SERVICE" >&2
	exit 3
fi

# ---------------------------------------------------------- failed: put back --

# The service's own log is not copied here: this output goes to whoever
# pushed, and the journal is root's to read.
info "why: journalctl -u ${SERVICE} --since '@${started_at}', on the host"
if restore_previous "$backup" "${APP_DIR}.withdrawn-${stamp}"; then
	rm -rf -- "$backup"
	say "Rolled back. The previous release is live again; the tree that failed is ${APP_DIR}.withdrawn-${stamp}"
	exit 2
fi
printf 'od-deploy: ROLLBACK DID NOT COME BACK HEALTHY. State copy: %s. See journalctl -u %s\n' "$backup" "$SERVICE" >&2
exit 3
