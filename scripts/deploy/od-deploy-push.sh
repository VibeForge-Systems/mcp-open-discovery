#!/bin/bash -p
# SPDX-License-Identifier: MPL-2.0
#
# od-deploy-push — the one command the deploy account may run as root
# (docs/OPERATIONS.md, "Push to deploy"). setup-push-deploy.sh installs it as
# /usr/local/sbin/od-deploy-push, and the post-receive hook calls it.
#
# It takes ONE release tag and hands it to od-deploy, and that is all. The
# options od-deploy has, --allow-older and --rollback, are root's, and this is
# what keeps them root's: the sudoers rule names this file with no argument
# pattern, so every argument list reaches it, and it refuses all but one tag.
#
# The limit is here and not in sudoers because a sudoers rule cannot be
# relied on to express it. sudo-rs, the sudo of Ubuntu 25.10 and later,
# rejects wildcards in command arguments outright, and in the original sudo a
# wildcard also matches spaces, so `od-deploy v*` would admit `v1 --rollback`.

set -euo pipefail

# Fixed, and `-p` above keeps bash from reading BASH_ENV: nothing the deploy
# account can export changes what runs. od-deploy drops the environment itself.
OD_DEPLOY=/usr/local/sbin/od-deploy

if [[ $# -ne 1 || ! "$1" =~ ^v[0-9][0-9A-Za-z.+-]*$ ]]; then
	echo "usage: od-deploy-push <tag>   (a release tag: v1.2.3, v1.0.0-beta.2)" >&2
	exit 1
fi
exec "$OD_DEPLOY" "$1"
