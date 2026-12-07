#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# post-receive hook of the deploy repository on a host (docs/OPERATIONS.md,
# "Push to deploy"). setup-push-deploy.sh installs it as hooks/post-receive.
#
# A push that carries ONE new or moved release tag (v1.2.3, v1.0.0-beta.2)
# starts od-deploy for it, and the deploy's output is the push's output. A
# push of branches alone deploys nothing: that is how `main` reaches the host
# ahead of the tag that names a commit on it.
#
# This hook only chooses the tag, and starts od-deploy-push, the one command
# its account may run as root. Every check that matters (the tag is on main,
# its signature, the build, the health check) is od-deploy's, which runs as
# root and trusts nothing this hook or the pusher says.
#
# git ignores a post-receive hook's exit status: the refs are already
# written. So a failure is said in words, on the last line, where the pusher
# reads it.

set -uo pipefail

DEPLOY_BIN="${OD_DEPLOY_PUSH_BIN:-/usr/local/sbin/od-deploy-push}"

tags=()
while read -r _old new ref; do
	case "$ref" in
		refs/tags/v[0-9]*) ;;
		*) continue ;;
	esac
	# An all-zero new id is a deleted tag. Deleting a tag deploys nothing.
	[[ "$new" =~ ^0+$ ]] && continue
	tags+=("${ref#refs/tags/}")
done

if ((${#tags[@]} == 0)); then
	echo "od-deploy: no release tag in this push; nothing deployed"
	exit 0
fi
if ((${#tags[@]} > 1)); then
	echo "od-deploy: ${#tags[@]} release tags in one push (${tags[*]}); NOTHING DEPLOYED."
	# Not "ssh <host> od-deploy <tag>": the pushing account's shell is
	# git-shell, and od-deploy needs root. Pushing one of them again starts
	# nothing either, because the repository already has it.
	echo "od-deploy: which one should be live is your decision. As root on the host, run: od-deploy <tag>"
	exit 1
fi

tag="${tags[0]}"
echo "od-deploy: deploying ${tag}"
sudo -n "$DEPLOY_BIN" "$tag"
status=$?
case "$status" in
	0) echo "od-deploy: OK, ${tag} is live" ;;
	2) echo "od-deploy: FAILED and ROLLED BACK. The previous release is live; ${tag} is not." ;;
	3) echo "od-deploy: FAILED, and the rollback is NOT healthy. Look at the host now." ;;
	*) echo "od-deploy: REFUSED or failed before the switch (status ${status}). The live release is unchanged." ;;
esac
exit "$status"
