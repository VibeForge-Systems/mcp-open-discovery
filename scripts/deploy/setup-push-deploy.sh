#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# One-time setup of push-to-deploy on a host that scripts/install_ubuntu.sh
# already installed (docs/OPERATIONS.md, "Push to deploy"). Run it as root
# from a checkout or an unpacked tree of this repository, and run it again to
# update od-deploy and the hook after they change.
#
#   sudo ./scripts/deploy/setup-push-deploy.sh --authorized-key release.pub
#   sudo ./scripts/deploy/setup-push-deploy.sh --authorized-key release.pub \
#        --allowed-signers signers
#
# What it leaves behind:
#   - an account, `oddeploy`, whose shell is git-shell: it can receive a push
#     and nothing else, and only from the key given here;
#   - a bare repository it owns, with a root-owned hooks directory, so a push
#     cannot replace the hook;
#   - /usr/local/sbin/od-deploy and od-deploy-push, root-owned, and ONE
#     sudoers rule letting `oddeploy` run od-deploy-push, which accepts a
#     release tag and nothing else;
#   - optionally /etc/mcp-open-discovery/deploy-allowed-signers, which makes
#     od-deploy refuse a tag not signed by a key listed in it.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"

DEPLOY_USER="oddeploy"
DEPLOY_HOME="/srv/od-deploy"
REPO="${DEPLOY_HOME}/mcp-open-discovery.git"
DEPLOY_BIN="/usr/local/sbin/od-deploy"
PUSH_BIN="/usr/local/sbin/od-deploy-push"
SUDOERS_FILE="/etc/sudoers.d/od-deploy"
SIGNERS_FILE="/etc/mcp-open-discovery/deploy-allowed-signers"

AUTHORIZED_KEY=""
ALLOWED_SIGNERS=""

die() {
	printf 'setup-push-deploy: %s\n' "$*" >&2
	exit 1
}
ok() { printf '    ok: %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
	case "$1" in
		--authorized-key)
			AUTHORIZED_KEY="${2:?--authorized-key needs a public key file}"
			shift 2
			;;
		--allowed-signers)
			ALLOWED_SIGNERS="${2:?--allowed-signers needs a file}"
			shift 2
			;;
		-h | --help)
			sed -n '3,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
			exit 0
			;;
		*) die "unknown argument: $1" ;;
	esac
done

[[ "${EUID}" -eq 0 ]] || die "must run as root"
umask 022
# This installs the files beside it as root's. Earlier releases gave the installed application tree
# to the service account, so a copy there is not one to install from.
if id -u mcpod &>/dev/null && [[ -n "$(find "$SCRIPT_DIR" "$(dirname -- "$SCRIPT_DIR")" -maxdepth 1 -user mcpod -print -quit)" ]]; then
	die "the files in ${SCRIPT_DIR} belong to mcpod, the service account; run this from a checkout of your own"
fi
[[ -d /etc/mcp-open-discovery ]] || die "no /etc/mcp-open-discovery: run scripts/install_ubuntu.sh first"
for tool in git git-shell rsync curl flock visudo runuser setsid systemd-run tar pkill pgrep; do
	command -v "$tool" >/dev/null 2>&1 || die "${tool} is not installed"
done
git_shell="$(command -v git-shell)"

# ---------------------------------------------------------------- account --

if ! id "$DEPLOY_USER" &>/dev/null; then
	useradd --system --home-dir "$DEPLOY_HOME" --create-home --shell "$git_shell" "$DEPLOY_USER"
	ok "created ${DEPLOY_USER} (shell: git-shell)"
else
	usermod --shell "$git_shell" "$DEPLOY_USER"
	ok "${DEPLOY_USER} already exists"
fi
# sshd refuses a login shell that /etc/shells does not list.
grep -qxF "$git_shell" /etc/shells || echo "$git_shell" >>/etc/shells

ssh_dir="${DEPLOY_HOME}/.ssh"
if [[ -n "$AUTHORIZED_KEY" ]]; then
	[[ -f "$AUTHORIZED_KEY" ]] || die "no such file: ${AUTHORIZED_KEY}"
	ssh-keygen -l -f "$AUTHORIZED_KEY" >/dev/null || die "${AUTHORIZED_KEY} is not a public key"
	install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$ssh_dir"
	# `restrict` turns off forwarding, PTYs and the rest; with git-shell as the
	# login shell the key is good for git over SSH and nothing else. The file
	# is REPLACED, so the keys that may deploy are exactly the ones named here.
	keys_tmp="$(mktemp)"
	sed 's/^/restrict /' "$AUTHORIZED_KEY" >"$keys_tmp"
	install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$keys_tmp" "${ssh_dir}/authorized_keys"
	rm -f "$keys_tmp"
	ok "installed $(wc -l <"${ssh_dir}/authorized_keys") push key(s)"
elif [[ ! -s "${ssh_dir}/authorized_keys" ]]; then
	die "no push key installed yet: pass --authorized-key <public key file>"
fi

# ------------------------------------------------------------- repository --

if [[ ! -d "$REPO" ]]; then
	runuser -u "$DEPLOY_USER" -- git init --quiet --bare --initial-branch=main "$REPO"
	ok "created ${REPO}"
fi
# A push may move main forward and add tags, and no more: a branch may not be
# rewound or deleted, because main is what "on main" means for every tag
# od-deploy checks; and every object received is checked as git itself
# would, before any of it is stored. (git applies the first two to branches
# only. A deleted tag deploys nothing, and a moved one is checked like any
# other.) Set as the deploy account, which owns the configuration; a push
# cannot change it.
for setting in receive.denyNonFastForwards receive.denyDeletes receive.fsckObjects; do
	runuser -u "$DEPLOY_USER" -- git --git-dir="$REPO" config "$setting" true
done
ok "the repository refuses a rewound or deleted branch, and checks every object"
# The hooks directory is root's. The repository's objects and refs belong to
# the deploy account, which is what a push writes; the hook is what runs
# afterwards, and a push must not be able to replace it.
install -d -m 755 -o root -g root "${REPO}/hooks"
find "${REPO}/hooks" -mindepth 1 -delete
install -m 755 -o root -g root "${SCRIPT_DIR}/post-receive.sh" "${REPO}/hooks/post-receive"
ok "installed ${REPO}/hooks/post-receive"

# ------------------------------------------------------- od-deploy and sudo --

install -m 755 -o root -g root "${SCRIPT_DIR}/od-deploy.sh" "$DEPLOY_BIN"
install -m 755 -o root -g root "${SCRIPT_DIR}/od-deploy-push.sh" "$PUSH_BIN"
ok "installed ${DEPLOY_BIN} and ${PUSH_BIN}"

# One command, with NO argument pattern: od-deploy-push limits its own
# arguments to one release tag. A pattern here would not do it. sudo-rs
# rejects wildcards in command arguments (this rule, written `od-deploy v*`,
# failed to validate on Ubuntu 26.04), and the original sudo's wildcard also
# matches spaces.
#
# env_reset is sudo's default, and said here so that a host that turned it off
# does not hand the deploy account's environment to this command. The scripts
# take nothing from the environment either way.
sudoers_tmp="$(mktemp)"
{
	printf 'Defaults:%s env_reset\n' "$DEPLOY_USER"
	printf '%s ALL=(root) NOPASSWD: %s\n' "$DEPLOY_USER" "$PUSH_BIN"
} >"$sudoers_tmp"
visudo -c -q -f "$sudoers_tmp" || {
	rm -f "$sudoers_tmp"
	die "the generated sudoers rule did not validate; nothing installed"
}
install -m 440 -o root -g root "$sudoers_tmp" "$SUDOERS_FILE"
rm -f "$sudoers_tmp"
ok "installed ${SUDOERS_FILE}"

# ---------------------------------------------------------------- signers --

if [[ -n "$ALLOWED_SIGNERS" ]]; then
	[[ -s "$ALLOWED_SIGNERS" ]] || die "no such file, or empty: ${ALLOWED_SIGNERS}"
	# World-readable on purpose: it holds public keys, and git verifies as the
	# deploy account. Root-owned, so that account cannot add a key to it.
	install -m 644 -o root -g root "$ALLOWED_SIGNERS" "$SIGNERS_FILE"
	ok "installed ${SIGNERS_FILE}: unsigned tags will be refused"
elif [[ -f "$SIGNERS_FILE" ]]; then
	ok "${SIGNERS_FILE} is present: unsigned tags are refused"
else
	printf '    note: no %s, so any release tag on main deploys.\n' "$SIGNERS_FILE"
	printf '          Re-run with --allowed-signers <file> to require signed tags.\n'
fi

host="$(hostname -f 2>/dev/null || hostname)"
cat <<EOF

Push-to-deploy is set up. On the machine you release from:

  git remote add deploy ${DEPLOY_USER}@${host}:${REPO}
  git push deploy main            # the history the tag must be on
  git push deploy v1.2.3          # deploys it

EOF
