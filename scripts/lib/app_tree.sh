# SPDX-License-Identifier: MPL-2.0
# shellcheck shell=bash
#
# How the installer fills /opt/mcp-open-discovery, and who may write there. Sourced by
# scripts/install_ubuntu.sh and scripts/check_install_ownership.sh; it defines functions and runs
# nothing on its own.

# app_tree_export <checkout> <directory> <owner:group> [path...]
#
# Copies the files git tracks, as they are in the working tree, and nothing else: an untracked .env,
# a data directory or an editor's backup stays behind. With paths, only what is under them. Files are
# compared by content, so a copy that was changed in place is put right whatever its time says.
app_tree_export() {
	local checkout="$1" dest="$2" owner="$3"
	shift 3
	git -C "$checkout" ls-files -z --cached -- "$@" \
		| rsync -a --checksum --chown="$owner" --chmod=u+rwX,go+rX,go-w \
			--files-from=- --from0 --ignore-missing-args "${checkout}/" "${dest}/"
}

# app_tree_take <built tree> <directory>
#
# Copies a tree the service account built into one of root's. A copy, not a chown: a process of that
# account that still has a file of the built tree open cannot change the copy. docker/ and scripts/
# are left out, because root uses what is in them and a build writes nothing there; app_tree_export
# puts them, and every other tracked file, there from the checkout.
app_tree_take() {
	rsync -a --no-devices --no-specials --chown="$(id -u):$(id -g)" \
		--chmod=u+rwX,go+rX,go-w,u-s,g-s \
		--exclude=/docker --exclude=/scripts "$1/" "$2/"
}

# app_tree_writable_by <account> <path>...
#
# Lists what the account could change at or under each path, and any directory above one of them
# that it could change: owning a file, its group having the write bit, or everyone having it.
# A path that does not exist is skipped. A symbolic link counts when the account owns it.
app_tree_writable_by() {
	local account="$1" path dir gid
	shift
	local -a test=(-user "$account" -o ! -type l -perm -o+w)
	for gid in $(id -G -- "$account"); do
		test+=(-o ! -type l -group "$gid" -perm -g+w)
	done
	for path in "$@"; do
		[[ -e "$path" || -L "$path" ]] || continue
		find "$path" \( "${test[@]}" \) -print || return 2
		dir="$(dirname -- "$(realpath -- "$path")")"
		while :; do
			# A sticky directory, such as /tmp, lets nobody replace another's entry.
			find "$dir" -maxdepth 0 ! \( -perm -1000 ! -user "$account" \) \( "${test[@]}" \) -print || return 2
			[[ "$dir" != / ]] || break
			dir="$(dirname -- "$dir")"
		done
	done | sort -u
}
