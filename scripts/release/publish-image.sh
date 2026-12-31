#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# publish-image.sh <image> <version> <archive>... — publish one version of an image.
#
# Each archive is the OCI archive of one platform, with its SBOM and provenance, as
# .github/workflows/release-image.yml built and checked it. Their content is pushed unchanged and
# without a tag, and the last step makes <image>:<version> the index of them all. A published version
# never changes: when the registry has other content under it, that stays and this fails. Running it
# again with the same archives is safe. It needs skopeo, Docker with Buildx, and a login to the
# registry. Prints the digest of the index, and nothing else, on standard output.

set -euo pipefail

[[ $# -ge 3 ]] || {
	echo "usage: publish-image.sh <image> <version> <archive>..." >&2
	exit 64
}
image="$1"
version="$2"
shift 2
errors="$(mktemp)"
trap 'rm -f -- "$errors"' EXIT

fail() {
	echo "publish-image: $*" >&2
	exit 1
}
sha256() { sha256sum | cut -d' ' -f1; }
published() { docker buildx imagetools inspect "${image}:${version}" --format '{{.Manifest.Digest}}' 2>"$errors"; }

refs=()
for archive in "$@"; do
	digest="sha256:$(skopeo inspect --raw "oci-archive:${archive}" | sha256)"
	skopeo copy --quiet --all --preserve-digests "oci-archive:${archive}" "docker://${image}@${digest}" >&2
	refs+=("${image}@${digest}")
done

# The index exactly as the registry will store it, so its digest is known before the tag exists.
index="$(docker buildx imagetools create --dry-run "${refs[@]}")"
wanted="sha256:$(printf '%s' "$index" | sha256)"

if current="$(published)"; then
	[[ "$current" == "$wanted" ]] \
		|| fail "${image}:${version} is already published as ${current}, not ${wanted}. Release a new version."
else
	grep -q 'not found' "$errors" || fail "cannot tell whether ${image}:${version} exists: $(cat -- "$errors")"
	docker buildx imagetools create --tag "${image}:${version}" "${refs[@]}" >&2
	current="$(published)" || fail "${image}:${version} was pushed and cannot be read back: $(cat -- "$errors")"
	[[ "$current" == "$wanted" ]] || fail "${image}:${version} is ${current} after the push, not ${wanted}"
fi
printf '%s\n' "$wanted"
