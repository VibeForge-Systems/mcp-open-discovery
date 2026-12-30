# SPDX-License-Identifier: MPL-2.0
# shellcheck shell=bash
#
# Merge an operator-edited server.env over a freshly rendered template.
#
# Sourced by scripts/install_ubuntu.sh; it defines functions and runs nothing on
# its own, so it deliberately has no shebang and is not executable.
#
# WHY THIS EXISTS
#
# The installer used to write the rendered template straight over
# /etc/mcp-open-discovery/server.env with a truncating `>`, and recover exactly
# three keys first: the AMQP password, OAUTH_CLIENT_SECRET and MCP_CREDS_KEY.
# Every other operator edit was silently reverted on the next re-run. The one
# that mattered most was REQUIRE_SIGNATURES: an operator who turned plugin
# signature enforcement ON got it back OFF after a redeploy, with no warning and
# no diff — the server came back accepting unsigned plugins.
#
# The fix is not a longer read-back list. A hand-maintained list of "keys worth
# keeping" is what produced the bug: every setting added to the template after
# the list was written defaults to being thrown away. The rule here has no list.
#
#   The template supplies DEFAULTS. Any key already present in the existing file
#   WINS, whatever it is.
#
# What is preserved, precisely:
#   - values, for every `KEY=value` assignment in the existing file;
#   - the template's ordering and comments for keys the template assigns;
#   - keys the template does not assign (operator additions, and template
#     entries that ship commented out and were uncommented on this host) —
#     appended verbatim in a labelled block at the end.
#
# What is NOT preserved: comments the operator added to the existing file. The
# merged file is built from the template's prose, so hand-written notes are
# lost. Values are what correctness depends on; this is the documented tradeoff.
#
# Duplicate assignments of the same key collapse to ONE line holding the LAST
# value. That is the value systemd's EnvironmentFile was actually using, so it
# is the one the operator is running with — appending an override at the bottom
# of the file is a normal way to edit one, and keeping the first would revert
# exactly the edit this whole file exists to protect.
#
# HALF-WRITTEN EXISTING FILES
#
# The installer this replaced wrote server.env with a truncating `> "$ENV_FILE"`,
# so a run killed between the truncate and the write leaves a partial file on
# disk. Every shape that produces is handled here; each was measured, not
# reasoned about:
#
#   zero bytes        Treated as a FIRST INSTALL (`! -s`, not `! -f`). awk's
#                     `FNR == NR` first-file test cannot see an empty first
#                     file — it reads no record from it, so the first record of
#                     the rendered template arrives with FNR == NR == 1 and the
#                     template gets classified as the "existing" pass. The file
#                     that came out held every key at this run's value but as
#                     bare KEY=value lines under the "Preserved from the
#                     previous" header, with the template's comments and
#                     ordering gone and every key reported `extra`.
#   comments only     Already correct, and NOT covered by `! -s`: one record is
#   whitespace only   enough for the pass split to work, no assignments are
#   a lone newline    found, so the rendered template passes through verbatim
#                     with nothing reported. No special case needed.
#   last line cut     Preserved, and reported `partial KEY`. A file whose last
#   short, with no    line has no terminating newline was not written by this
#   trailing newline  installer — the render and this merge both end every line
#                     — so it is the signature of a write that died mid-stream,
#                     and the value on that line may be a fragment (`6270` cut
#                     to `62`). It is kept anyway: a truncated fragment and a
#                     deliberate short value are indistinguishable, and dropping
#                     operator values is the bug this file exists to prevent.
#                     The operator gets told which key to check.
#   last line cut     No record. The fragment is not an assignment, so nothing
#   before the `=`    is preserved from it and the template's value stands.

# env_merge_write <rendered-file> <existing-file> <output-file>
#
# Writes the merged environment file to <output-file>. <existing-file> may be
# absent (first install), in which case the rendered file passes through
# unchanged.
#
# Prints one `<kind> <KEY>` record per line to stdout for the caller to report:
#
#   kept    KEY   existing value preserved, and it DIFFERS from what this run
#                 rendered — i.e. this run's value was not applied
#   extra   KEY   key carried over because the template does not assign it
#   dup     KEY   key was assigned more than once in the existing file
#   partial KEY   the existing file's last line carried this assignment and had
#                 no terminating newline, so its value may be a truncated
#                 fragment left by an interrupted write. It was kept regardless.
#
# Only key NAMES are emitted. Values never reach stdout or a log: this file
# handles MCP_CREDS_KEY, OAUTH_CLIENT_SECRET and the AMQP URL's password.
env_merge_write() {
	local rendered_file="$1" existing_file="$2" out_file="$3"

	[[ -f "$rendered_file" ]] || {
		echo "env_merge_write: no rendered file at ${rendered_file}" >&2
		return 1
	}

	# `! -s` and not `! -f`: a ZERO-BYTE existing file has to take this branch
	# too. See HALF-WRITTEN EXISTING FILES above — awk cannot tell an empty first
	# file from no first file, so letting one through mislabels the rendered
	# template as the operator's own.
	if [[ ! -s "$existing_file" ]]; then
		# First install. Nothing to preserve, and no records to report.
		cat -- "$rendered_file" >"$out_file"
		return 0
	fi

	# A final line with no newline after it is what a write killed mid-stream
	# leaves behind; `$(...)` strips trailing newlines, so this is empty exactly
	# when the file ends properly. The file is known non-empty by here.
	local unterminated=0
	[[ -z "$(tail -c 1 -- "$existing_file")" ]] || unterminated=1

	# Truncate up front: awk's `> out` redirection only creates the file on its
	# first write, and a merge that emits nothing would otherwise leave a stale
	# output file behind.
	: >"$out_file"

	# POSIX awk only (no gensub, no length(array)): Ubuntu's default `awk` is
	# mawk on server images, and this is a deployment path.
	awk -v out="$out_file" -v unterminated="$unterminated" '
		# --- pass 1: the existing file, which is the authority on values ---
		FNR == NR {
			last_key = ""       # reset every line: only the FINAL one can be cut
			if (match($0, /^[ \t]*[A-Za-z_][A-Za-z0-9_]*=/)) {
				k = substr($0, RSTART, RLENGTH - 1)
				sub(/^[ \t]+/, "", k)
				v = substr($0, RSTART + RLENGTH)
				if (k in have) {
					dup[k] = 1
				} else {
					have[k] = 1
					order[++n] = k
				}
				val[k] = v          # last assignment wins, as systemd does
				last_key = k
			}
			next
		}

		# --- pass 2: the rendered template, which supplies shape and defaults ---
		{
			line = $0
			if (match(line, /^[ \t]*[A-Za-z_][A-Za-z0-9_]*=/)) {
				k = substr(line, RSTART, RLENGTH - 1)
				sub(/^[ \t]+/, "", k)
				if (k in have) {
					used[k] = 1
					if (substr(line, RSTART + RLENGTH) != val[k]) print "kept " k
					line = k "=" val[k]
				}
			}
			print line > out
			next
		}

		END {
			# The value on an unterminated last line survived the merge like any
			# other, so say which key to go and look at. Nothing is emitted when
			# that last line was a comment or a fragment cut before its `=`,
			# because then no value was preserved from it.
			if (unterminated == 1 && last_key != "") print "partial " last_key

			# Keys set on this host that the template does not assign: operator
			# additions, and template entries shipped commented out that were
			# uncommented here. Dropping them is the same bug in a different
			# place, so they are carried across in their original order.
			header = 0
			for (i = 1; i <= n; i++) {
				k = order[i]
				if (k in used) continue
				if (!header) {
					print "" > out
					print "########################################" > out
					print "# Preserved from the previous server.env" > out
					print "########################################" > out
					print "# Set on this host but not assigned by the template above, so the" > out
					print "# installer carried them across rather than dropping them. Delete a" > out
					print "# line to fall back to the built-in default." > out
					header = 1
				}
				line = k "=" val[k]
				print line > out
				print "extra " k
			}
			for (i = 1; i <= n; i++) {
				k = order[i]
				if (k in dup) print "dup " k
			}
		}
	' "$existing_file" "$rendered_file"
}

# Print the LAST assignment of <key> in <file>, or nothing if it is not assigned.
# Last, not first, for the same reason the merge collapses duplicates that way:
# it is the one systemd's EnvironmentFile ends up using.
env_merge_value_of() {
	awk -v want="$2" '
		match($0, /^[ \t]*[A-Za-z_][A-Za-z0-9_]*=/) {
			k = substr($0, RSTART, RLENGTH - 1)
			sub(/^[ \t]+/, "", k)
			if (k == want) { v = substr($0, RSTART + RLENGTH); found = 1 }
		}
		END { if (found) print v }
	' "$1"
}

# env_merge_flag_report <rendered-file> <merged-file> <flags-typed> [KEY:flag ...]
#
# Names, in prose meant for an operator's terminal, every listed key whose value
# this run computed differently from the value that actually landed in the
# merged file. Prints nothing when they agree, and nothing at all on a first
# install (the two files are then the same).
#
# <flags-typed> is the whitespace-separated list of long options the operator
# ACTUALLY TYPED on this command line. A KEY:flag pair whose flag is absent from
# it is skipped, whatever the two files say. See "ATTRIBUTION" below — this
# argument is the whole reason the function can be trusted, so it is required
# and positional rather than optional: a caller that forgets it loses its first
# pair and notices, instead of silently going back to fabricating.
#
# WHY THIS EXISTS, and why it does not change anything
#
# The merge rule is "a key already in server.env WINS, whatever it is". That is
# right for REQUIRE_SIGNATURES, which is the setting the merge was written for.
# It is SURPRISING for a command-line flag: on a re-run `--port 7000` no longer
# moves an HTTP_PORT that was edited by hand, and `--with-oauth` will not flip an
# OAUTH_ENABLED=false back to true even though that same run went and installed
# and configured Keycloak. An operator who passes a flag and silently gets the
# old value is the failure this repairs — by SAYING SO, not by changing who wins.
#
# ATTRIBUTION
#
# This text tells the operator what THEY asked for, so it may only ever describe
# a flag they typed. The first cut of it took the caller's pair list as proof
# that the flag was passed, and the pair list is a constant. `--with-oauth` is
# store-true — it cannot ask for anything but true — yet a re-run of an
# OAuth-enabled host passing NO FLAGS AT ALL renders OAUTH_ENABLED=false as its
# default, diverges from the `true` on disk, and printed:
#
#     OAUTH_ENABLED: --with-oauth asked for 'false'
#
# on the single highest-stakes line in the file, in a warning whose entire job is
# to stop that setting moving unseen. An operator reading it concludes the
# installer is about to turn OAuth off. Divergence from a rendered DEFAULT is not
# evidence of anything the operator did, so <flags-typed> gates the list and the
# wording claims only what this run computed. Keys that diverge without a flag
# behind them are still reported by name — env_merge_write emits `kept KEY` for
# every one of them, and the caller prints that list first.
#
# Values are printed here, which env_merge_write deliberately never does, so the
# rule is inverted to fail closed: a key matching the secret shapes below is
# still named, but both of its values are withheld no matter what the caller
# asked for. Mapping a secret-bearing key to a flag is then a harmless mistake
# rather than an installer that prints MCP_CREDS_KEY to the console.
env_merge_flag_report() {
	local rendered_file="$1" merged_file="$2" flags_typed="$3"
	shift 3

	local pair key flag from_run in_file
	for pair in "$@"; do
		key="${pair%%:*}"
		flag="${pair#*:}"

		# Whole-token match, spaces on both sides: `--port` must not be found
		# inside a `--portal` the operator typed, nor `--node-env` inside
		# `--no-node-env`.
		case " ${flags_typed} " in
			*" ${flag} "*) ;;
			*) continue ;;
		esac

		from_run="$(env_merge_value_of "$rendered_file" "$key")"
		in_file="$(env_merge_value_of "$merged_file" "$key")"
		[[ "$from_run" != "$in_file" ]] || continue

		# "this run computed", never "the flag asked for": one flag maps to
		# several keys — `--with-oauth` decides OAUTH_CLIENT_ID and the
		# introspection endpoint as well as OAUTH_ENABLED — and the operator
		# asked for none of those by name.
		case "$key" in
			*SECRET*|*PASSWORD*|*PASSWD*|*TOKEN*|*CREDS*|*_KEY|*_URL)
				printf '%s: this run computed a different value after %s; KEPT the one already in the file (both hidden — %s holds a secret)\n' \
					"$key" "$flag" "$key"
				;;
			*)
				printf "%s: this run computed '%s' after %s, the file already has '%s' — KEPT '%s'\n" \
					"$key" "$from_run" "$flag" "$in_file" "$in_file"
				;;
		esac
	done
}

# env_render_allowed_hosts <bind-address> <public-url>
#
# The HTTP_ALLOWED_HOSTS value the installer renders into server.env. Not part
# of the merge: it lives here because this is the server.env library the
# installer sources, and so the test can drive it as bash.
#
# On a loopback bind the server refuses a Host header that names anything but
# localhost, 127.0.0.1 or [::1] (src/transports/core/http-request-validation.ts),
# and a proxy on this host that serves the public URL, cloudflared above all,
# forwards the public hostname in Host. So for a loopback bind with a public URL
# this prints that hostname and the local names, which keep the installer's own
# /health wait and other callers on this host working. For any other bind, or
# without a public URL, it prints nothing, and the empty value leaves the
# server's default.
#
# Returns 1, printing nothing, when the URL holds no usable hostname, so the
# caller can say so instead of rendering an entry that stops the server.
env_render_allowed_hosts() {
	local bind="${1,,}" public_url="$2" rest host

	case "$bind" in
		127.*|localhost|::1|'[::1]') ;;
		*) return 0 ;;
	esac
	[[ -n "$public_url" ]] || return 0

	rest="${public_url#*://}"
	rest="${rest%%[/?#]*}"
	rest="${rest##*@}"
	if [[ "$rest" == \[* ]]; then
		host="${rest%%]*}]"
	else
		host="${rest%%:*}"
	fi
	host="${host,,}"

	if [[ ! "$host" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ && ! "$host" =~ ^\[[0-9a-f:.]+\]$ ]]; then
		return 1
	fi
	printf '%s,localhost,127.0.0.1\n' "$host"
}

# Print the value for HTTP_ALLOW_UNAUTHENTICATED: `true` for a bind other than
# loopback with OAuth off, and nothing otherwise.
#
# The server refuses to start on such a bind unless the setting is on
# (src/transports/core/exposure.ts). An operator who passed --bind, or whose env
# file already holds the bind, has made that choice, so the installer writes it
# down where it can be read. For a loopback bind it prints nothing, so widening
# HTTP_HOST later stops the server until somebody decides again.
env_render_allow_unauthenticated() {
	local bind="${1,,}" oauth="${2,,}"

	case "$bind" in
		127.*|localhost|::1|'[::1]') return 0 ;;
	esac
	case "$oauth" in
		1|true|yes|on) return 0 ;;
	esac
	echo true
}
