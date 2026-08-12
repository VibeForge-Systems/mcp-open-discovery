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

# env_merge_write <rendered-file> <existing-file> <output-file>
#
# Writes the merged environment file to <output-file>. <existing-file> may be
# absent (first install), in which case the rendered file passes through
# unchanged.
#
# Prints one `<kind> <KEY>` record per line to stdout for the caller to report:
#
#   kept  KEY   existing value preserved, and it DIFFERS from what this run
#               rendered — i.e. this run's value was not applied
#   extra KEY   key carried over because the template does not assign it
#   dup   KEY   key was assigned more than once in the existing file
#
# Only key NAMES are emitted. Values never reach stdout or a log: this file
# handles MCP_CREDS_KEY, OAUTH_CLIENT_SECRET and the AMQP URL's password.
env_merge_write() {
	local rendered_file="$1" existing_file="$2" out_file="$3"

	[[ -f "$rendered_file" ]] || {
		echo "env_merge_write: no rendered file at ${rendered_file}" >&2
		return 1
	}

	if [[ ! -f "$existing_file" ]]; then
		# First install. Nothing to preserve, and no records to report.
		cat -- "$rendered_file" >"$out_file"
		return 0
	fi

	# Truncate up front: awk's `> out` redirection only creates the file on its
	# first write, and a merge that emits nothing would otherwise leave a stale
	# output file behind.
	: >"$out_file"

	# POSIX awk only (no gensub, no length(array)): Ubuntu's default `awk` is
	# mawk on server images, and this is a deployment path.
	awk -v out="$out_file" '
		# --- pass 1: the existing file, which is the authority on values ---
		FNR == NR {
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
