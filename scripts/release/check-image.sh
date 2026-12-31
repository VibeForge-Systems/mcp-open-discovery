#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
#
# check-image.sh <tag> — may ghcr.io/vibeforge-systems/mcp-open-discovery:<tag> be published?
#
# Reads the image this machine has under that name and asks no registry for it. The merge bar's
# docker-image check runs it on the image a checkout builds, and .github/workflows/release-image.yml
# on the image it is about to publish, once per architecture. It needs Docker with Compose, publishes
# no port, ignores docker/.env, and removes the containers and volumes it makes.

set -euo pipefail

[[ $# -eq 1 && -n "$1" ]] || {
	echo "usage: check-image.sh <tag>" >&2
	exit 64
}
export MCP_IMAGE_TAG="$1"
image="ghcr.io/vibeforge-systems/mcp-open-discovery:${MCP_IMAGE_TAG}"
docker_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../docker" && pwd)"
work="$(mktemp -d)"
project="od-image-check-$$"
files=(-f "${docker_dir}/compose.release.yml")

compose() {
	docker compose --project-name "$project" --env-file /dev/null "${files[@]}" -f "${work}/check.yml" "$@"
}
cleanup() {
	compose down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
	rm -rf -- "$work"
}
trap cleanup EXIT
fail() {
	echo "check-image: $*" >&2
	exit 1
}
start() {
	compose up --detach --pull never --wait --wait-timeout 180 "$@" >"${work}/up.log" 2>&1 && return
	tail -n 20 "${work}/up.log" >&2
	compose logs --tail 40 >&2 || true
	fail "the server did not become healthy"
}

cat >"${work}/check.yml" <<'YAML'
services:
  mcp-server:
    ports: !reset []
    env_file: !reset []
YAML

docker image inspect "$image" >/dev/null 2>&1 || fail "this machine has no image ${image}"

# Nothing of Nmap, as a package or as a file. The plugin named after it is this project's own code.
found="$(docker run --rm --network none --user root --entrypoint sh "$image" -c '
	apk info 2>/dev/null | grep -E "^(nmap|ncat|ndiff|nping)" || true
	find / -xdev \( -path /proc -o -path /home/mcpuser/app \) -prune -o \
		\( -name "*nmap*" -o -name ncat -o -name ndiff -o -name nping \) -print')"
[[ -z "$found" ]] || fail "the image contains Nmap:"$'\n'"${found}"
echo "  ok  no Nmap"

docker run --rm --network none --entrypoint sh "$image" -c \
	'test -s LICENSE && test -s NOTICE && test -s LICENSES/MPL-2.0.txt && command -v snmpget >/dev/null' \
	|| fail "a licence text or the Net-SNMP tools are missing"
echo "  ok  licence texts and Net-SNMP are in the image"

start
version="$(compose exec -T mcp-server node -p 'require("./package.json").version')"
label="$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')"
# shellcheck disable=SC2016 # the ${...} is JavaScript
served="$(compose exec -T mcp-server node -e '
	fetch("http://127.0.0.1:6270/health")
		.then((answer) => answer.json())
		.then(({ status, version }) => console.log(`${status} ${version}`));')"
[[ "$label" == "$version" ]] || fail "the image is labelled ${label:-with no version}, and package.json says ${version}"
[[ "$served" == "healthy ${version}" ]] || fail "/health answers '${served}', and package.json says ${version}"
echo "  ok  compose.release.yml starts version ${version}, healthy, with no capability"

files+=(-f "${docker_dir}/compose.nmap.yml")
start --build
scan="$(compose exec -T mcp-server nmap --privileged -n -Pn -sS -p 6270 127.0.0.1 2>&1)" || true
grep -qE '^6270/tcp +open' <<<"$scan" || fail "compose.nmap.yml adds no Nmap that can open raw sockets:"$'\n'"${scan}"
echo "  ok  compose.nmap.yml adds Nmap, raw scans included"
