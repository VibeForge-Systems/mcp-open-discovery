#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
#
# fetch_mibs.sh <directory> — put the MIB files pins.env lists into a directory.
#
# Runs in the Ubuntu installer (dash) and in the image build (BusyBox), so it is POSIX sh. A file is
# only ever moved into place after its SHA-256 matched. One that cannot be downloaded is reported and
# left out, and the exit status stays 0: the snmp tools then refuse its names and still take numeric
# OIDs. One whose content is not the pinned content is an error, status 1.

set -eu

dest="${1:?usage: fetch_mibs.sh <directory>}"
# shellcheck source=scripts/lib/pins.env
. "$(dirname -- "$0")/pins.env"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$dest"

matches() { printf '%s  %s\n' "$1" "$2" | sha256sum -c >/dev/null 2>&1; }

status=0
# Word splitting is the point: the list is pairs of a checksum and a name.
# shellcheck disable=SC2086
set -- $MIBS_SHA256
while [ "$#" -ge 2 ]; do
	sum="$1"
	name="$2"
	shift 2
	if [ -f "$dest/$name" ] && matches "$sum" "$dest/$name"; then
		continue
	fi
	if ! wget -q -T 30 -O "$work/$name" \
		"https://raw.githubusercontent.com/librenms/librenms/${MIBS_COMMIT}/mibs/${name}"; then
		echo "could not download ${name}: the snmp tools will not know its names" >&2
		continue
	fi
	if ! matches "$sum" "$work/$name"; then
		echo "${name} does not match its pinned SHA-256 and was not installed" >&2
		status=1
		continue
	fi
	chmod 644 "$work/$name"
	mv -f -- "$work/$name" "$dest/$name"
done
exit "$status"
