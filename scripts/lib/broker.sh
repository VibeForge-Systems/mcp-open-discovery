# SPDX-License-Identifier: MPL-2.0
# shellcheck shell=bash
#
# Where the RabbitMQ that scripts/install_ubuntu.sh installs listens. Sourced by it; this file
# defines functions and runs nothing on its own.

# broker_listener_conf <address> <tls directory or empty>
#
# Prints the listener settings. The server connects over loopback, so that listener is always there.
# <address> is where other machines connect: with TLS on 5671 when there is a certificate, in
# plaintext on 5672 otherwise. A loopback address opens nothing else.
broker_listener_conf() {
	local address="$1" tls="$2"
	echo "# Written by scripts/install_ubuntu.sh, which replaces it only when it is given --amqp-bind."
	if [[ "$address" == 0.0.0.0 && -z "$tls" ]]; then
		echo "listeners.tcp.any = 0.0.0.0:5672"
		return 0
	fi
	echo "listeners.tcp.local = 127.0.0.1:5672"
	if [[ -n "$tls" ]]; then
		echo "listeners.ssl.remote = ${address}:5671"
		echo "ssl_options.certfile = ${tls}/cert.pem"
		echo "ssl_options.keyfile = ${tls}/key.pem"
		echo "ssl_options.versions.1 = tlsv1.3"
		echo "ssl_options.versions.2 = tlsv1.2"
	elif ! broker_is_loopback "$address"; then
		echo "listeners.tcp.remote = ${address}:5672"
	fi
}

broker_is_loopback() { [[ "$1" == 127.* || "$1" == ::1 ]]; }

# broker_exposed_addresses <port>
#
# Lists the addresses other than loopback on which something listens on the port. Status 2 when the
# sockets could not be listed.
broker_exposed_addresses() {
	local sockets address
	sockets="$(ss -H -l -t -n "sport = :$1")" || return 2
	while read -r _ _ _ address _; do
		[[ -n "$address" ]] || continue
		address="${address%:*}"
		address="${address#\[}"
		address="${address%\]}"
		# An IPv4 address on an IPv6 socket, and an interface after the address.
		address="${address#::ffff:}"
		broker_is_loopback "${address%%%*}" || printf '%s\n' "$address"
	done <<<"$sockets"
}

# broker_has_guest
#
# Status 0 when the broker still has the account guest, 1 when it does not, 2 when it did not say.
broker_has_guest() {
	local users
	users="$(rabbitmqctl list_users 2>/dev/null)" || return 2
	grep -qE '^guest[[:space:]]' <<<"$users"
}
