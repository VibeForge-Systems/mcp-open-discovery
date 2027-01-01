# Plugin Operations

Installing plugins and running them once they are installed: how to install a signed plugin, where
an installed plugin lives, how to update, roll back and remove one, how to read the audit tools, and
what to do when an operation fails. Before you install a plugin you did not write, read
[Plugin execution](SECURITY_MODEL.md#plugin-execution-what-the-permission-model-does-and-does-not-do):
an installed plugin runs in the server process with everything that process can reach.

## Installing A Plugin

Every tool on this page is called from an MCP client connected to the server. An install needs a
signature that verifies against the server's own trust store, apart from the exceptions
[When an install needs a signature](SECURITY_MODEL.md#when-an-install-needs-a-signature) lists, so
the publisher's key comes first.

1. **Trust the publisher's key.** VibeForge's own plugins need nothing here: the server ships with
   the key that signs them ([The keys the server ships with](SECURITY_MODEL.md#the-keys-the-server-ships-with)).
   For any other publisher, set `VIBEFORGE_PUBLIC_KEY_PEM` and `VIBEFORGE_PUBLIC_KEY_ID` to
   the publisher's public key and the id it signs under
   ([Plugin Policy And Packaging](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)), and
   restart the server. `mcp_od_registry_list_signing_keys` then lists that id as `active`, with the
   key's fingerprint, `sha256:` and the SHA-256 of its SPKI DER, which
   `openssl pkey -pubin -outform DER | sha256sum` reproduces from the publisher's PEM. A key seeded
   this way stays in the trust store when the variables change, so to trust another publisher as
   well, restart with that publisher's id and PEM; both ids then list as `active`. On a server that
   set `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`, `mcp_od_registry_add_signing_key` adds a key over MCP
   instead.
2. **Install.** Call `mcp_od_registry_install` with a `source`: a `.zip` path or a plugin directory
   on the server's host, or an `https` URL. `auto_activate` defaults to `false`.

   ```json
   { "source": "https://example.com/releases/example-plugin-1.0.0.zip", "auto_activate": true }
   ```

   `mcp_od_store_install` does the same with the source as `url` or `filePath`, and activates the
   plugin when `autoLoad` is `true`. Its optional `checksum` and `signature` (with `publicKey`) check
   the downloaded or local archive itself, and are refused for a directory. A checksum is `sha256` or
   `sha512`, as `<algorithm>:<hex>` or with `checksumAlgorithm`. When it does not match, the answer
   says so and the server's log holds the digest that was computed.

   A download comes from the public internet, unless the operator names a private host
   ([Where an install may read from](ENVIRONMENT_VARIABLES.md#where-an-install-may-read-from)).

3. **Check the result** ([Reading An Install Result](#reading-an-install-result)). A plugin installed
   without automatic activation is not served until `mcp_od_registry_activate` is called with its
   `plugin_id`, `<name>@<version>`.

When a built-in of the same name is serving, activating the release replaces it
([Replacing A Built-in](#replacing-a-built-in)). When another installed release of that name is
serving, an install that asks for activation is refused before anything is written: use
[`mcp_od_registry_update`](#updating-and-rolling-back).

## Where An Installed Plugin Lives

- **An archive**, from a URL or a `.zip` path on this host, is unpacked in the staging directory
  ([`PLUGIN_STAGING_DIR`](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits)), verified, and
  copied to `<PLUGINS_ROOT>/.installed/<name>@<version>/`. The plugin runs from that copy. The
  staging directory is released whatever the outcome.
- **A directory** on this host is copied to the staging directory, verified there, and then installed
  like an archive. The plugin runs from the copy, so changing or removing the directory afterwards
  changes nothing. To install a change, give it a new version and update.
- **A directory installed by an earlier release** was not copied. That plugin still runs from the
  operator's own directory until it is removed or updated
  ([Upgrading](UPGRADING.md#what-a-plugin-install-reads-and-accepts)).
- **A built-in** loads from `<app>/plugins/src`. It is installed on the first boot and activated at
  every boot, unless an installed release has replaced it
  ([Replacing A Built-in](#replacing-a-built-in)). Built-ins carry no signature, so they always read
  as unsigned.

What a bundle must pass is under
[What The Installer Refuses](PLUGIN_AUTHORING.md#what-the-installer-refuses), and the size limits
under [Plugin archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits).

### Reading An Install Result

`mcp_od_registry_install` and `mcp_od_store_install` return `signatureVerified`, the verdict against
the trust store, which is what decided the install. `payloadChecksumVerified` reports a `checksum`
passed in the same `mcp_od_store_install` call. `payloadSignatureVerified` is true only for a local
archive whose caller-supplied signature and key match, and is always false for a URL install. A
checksum or signature that does not match fails the install. Neither field says anything about
trust.

`warnings` is there when something about the package is worth knowing that did not stop the install. A
plugin that declares no license gets one, and the same line is in the server's log. An update writes it
to the log only. `mcp_od_store_show` gives the license, the copyright holder, the source and the
maintainers of an installed plugin under `declaredByAuthor`, and `null` means that the manifest does not
say. They are the author's own statement, which the server does not verify
([License, Source And Maintainers](PLUGIN_AUTHORING.md#license-source-and-maintainers)). The built-ins are
covered by this repository's [LICENSE](../LICENSE), whatever their manifests say.

An unsigned URL install, which only `PLUGIN_ALLOW_UNSIGNED_NETWORK` allows, is left installed and
inactive for review unless `PLUGIN_ALLOW_NETWORK_AUTOACTIVATE` is on. Activate it with
`mcp_od_registry_activate` once you have reviewed it.

An unsigned plugin that is not a built-in activates only while the server allows unsigned installs:
`PLUGIN_ALLOW_UNSIGNED_NETWORK` on, and neither `REQUIRE_SIGNATURES` nor `PLUGIN_REQUIRE_SIGNED`.
Otherwise it is refused with `PLUGIN_UNSIGNED`, at boot too. Install a signed release of it, or remove
it.

## Stopping A Plugin

| To                                        | Call                                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stop serving a plugin, and keep it        | `mcp_od_registry_deactivate` with `plugin_id`                            | Removes its tools, resources and prompts from every connected session at once. An installed plugin stays inactive across restarts; a built-in that no release has replaced is activated again at the next boot.                                                                                                                                                                                                                  |
| stop serving one tool, prompt or resource | `mcp_od_registry_disable_capability` with `plugin_id`, `name` and `kind` | Persists across restarts, for built-ins too. [The per-capability gate](SECURITY_MODEL.md#the-per-capability-gate) states what it covers. `mcp_od_registry_enable_capability` reverses it. A capability that its plugin does not register for a while, because a setting it needs is missing for example, is still off when it comes back. Removing the plugin forgets it, and the audit entry of the removal names what was off. |
| uninstall                                 | `mcp_od_store_remove` with `pluginId`                                    | Removes the plugin's database rows and `<PLUGINS_ROOT>/.installed/<id>`, and nothing else.                                                                                                                                                                                                                                                                                                                                       |

Built-ins cannot be uninstalled. `mcp_od_store_remove` on a built-in is refused
(`Cannot uninstall built-in plugin: <id>`) before anything is withdrawn, so the built-in keeps
serving. To stop serving one across restarts, disable its capabilities, which any caller with the manage level can enable
again
([The per-capability gate](SECURITY_MODEL.md#the-per-capability-gate)).

Uninstall removes the server's own copy of a plugin, from an archive or a directory, and never a
directory it did not create. A plugin that an earlier release installed from a directory runs from the
operator's own directory, so uninstalling it leaves that directory in place, and the audit log records
`extractionReclaimed: "not-owned"`. The other outcomes are `removed`; `none`, when there was
nothing on disk to reclaim; and `in-use`, when another operation held the directory at that moment
or its claim could not be written, in which case the next boot's sweep removes it.

## Updating And Rolling Back

`mcp_od_registry_update` takes `plugin_name` and the new release's `source`, and replaces the version
that is serving. The new release carries a version that is not installed yet: the plugin id is
`<name>@<version>`, so a source whose version is already installed fails at step 1 with
`Plugin already installed: <id>`. A source whose manifest names another plugin is refused before
anything is withdrawn. The update runs in four steps:

1. It downloads and checks the new version, and installs it without activating it. A failed download,
   signature check, hash or extraction stops here and changes nothing. Other operations on the plugin
   do not wait for the download, so it can be deactivated meanwhile. The server runs three downloads at
   a time, for installs and updates together, and refuses another with `DOWNLOAD_BUSY`: try again when
   one has finished.
2. It withdraws the serving version.
3. It activates the new version. The plugin's capabilities are absent only between steps 2 and 3.
   Each tool, prompt and resource that was switched off with `mcp_od_registry_disable_capability` on
   the old version is off on the new one too, matched by name, so one that the new version renamed is
   served.
   The same holds when you activate a newly installed version yourself: it starts with what was off on
   the version that served last.
4. It removes the superseded version's install directory, unless that is an operator's own directory
   that an earlier release installed in place. The superseded version's row stays, inactive, as a record.

If the new version fails to activate, the old one is activated again if it was serving, and the new
one is removed. An old version that was not serving goes back to the state it had, and one listed as
`error` keeps the error recorded for it. An unsigned URL release waiting for review is left installed and inactive while the
old version keeps serving. In each of these cases, and when step 1 fails, the update call returns an
error, and the old version's audit log records `hot_swap_failed` with the `stage` that failed:
`install`, `review` or `activate`.

If the server stops part way through an update, the next boot serves the old version again, unless the
new one was already active.

**To roll back**, update to the older release again. Activating the superseded id does not work,
unless it runs from an operator's own directory: its files are gone, so activation fails with
`No plugin root available for <id>`. Its row still blocks a reinstall of the same id
(`Plugin already installed: <id>`), so remove it first:

1. `mcp_od_store_remove` with the superseded id, for example `example@1.0.0`.
2. `mcp_od_registry_update` with `plugin_name` and the older release's `source`.

### Replacing A Built-in

A release replaces a built-in of the same name that is serving when you install it with
`auto_activate` (`autoLoad` in `mcp_od_store_install`), when you activate it with
`mcp_od_registry_activate`, and when you pass it to `mcp_od_registry_update`. The first two return
the built-in's id as `replacedVersion`. All three withdraw the built-in, then activate the release.
If the release does not activate, the built-in is activated again: an update then removes the
release, and the other two leave it installed. A release listed as `error` does not replace a
built-in that is serving. Deactivate the built-in first.

The built-in's row stays, inactive, and cannot be removed. Later boots leave the built-in off while a
release of that name is active or failed to activate, and also after you deactivate the release, if it
served after the built-in last did. A release that never served has replaced nothing.

To go back to the built-in, deactivate the release and call `mcp_od_registry_activate` with the
built-in's id, or remove every installed release of that name with `mcp_od_store_remove` and restart
the server. The built-in returns with the capabilities that were switched off on it, not with those
switched off later on the release.

## Auditing Installed Plugins

- **`mcp_od_store_verify`** recomputes the hash of the plugin's `dist/` on disk and compares it with
  the manifest's `dist.hash`, checks the per-file checksums the manifest declares, and reports the
  signature verdict and where the signer's key stands now (`active`, `revoked`, `absent` or
  `unknown`). Every problem it finds is listed under `issues`. `mcp_od_store_rescan` recomputes the
  hash alone. `mcp_od_store_verify` reports `hash.match`, and `mcp_od_store_rescan` `match`, as
  `true` only when the recomputed `mcpod-dist-v2` value equals the declared one exactly, and both
  give a `code` when it does not: `DIST_HASH_MISMATCH`, a
  layout rule the tree on disk breaks, or `DIST_HASH_V1` for a plugin installed under the retired
  `sha256:` format, which they list as `v1 dist hash: re-sign needed` and never compare. For a plugin
  that is not a built-in, both also list under `issues` anything that sits beside `mcp-plugin.json` and
  `dist/`, which no hash covers and activation refuses. Both walk
  `dist/` under the same limits as an install and an activation
  ([Plugin archive expansion limits](ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits)), so
  a `dist/` over one of them fails the call with a refusal that names the variable.
  `mcp_od_store_verify` compares each per-file checksum with that walk's own digest of the file and
  opens no file itself. When the walk refuses `dist/`, it reports `checksums.checked: false` and
  lists `checksums not checked: dist/ refused` under `issues`.
- **`mcp_od_store_security_report`** summarises every installed plugin: effective policies,
  `unsignedPlugins`, `pluginsWithUntrustedSigner` (signed under a key the trust store no longer
  holds active), and the two lock-file counts below. Among the policies, `unsignedUrlInstallPermitted`
  is the answer to whether a plugin nobody trusted has signed can be installed from a URL now.
  `mcp_od_store_list_policies` shows it too.
- **`mcp_od_registry_audit_log`** with `plugin_id` returns that plugin's lifecycle history, newest
  first: install, activation, deactivation, update, capability gates and uninstall, each with the
  caller who made it and the outcome. The plugin does not have to be installed any more. Without
  `plugin_id` it returns the entries of every plugin. When there are more, the answer has
  `next_before_id`: pass it as `before_id` to get the next page. The reclaim outcomes of uninstall and update never carry a path. A failure's
  `reason` is the underlying error message and can name one (see
  [Known limitations](../SECURITY.md#known-limitations)).

**Refused installs** are in the log as `install_refused`, with the caller, the reason and a `code`.
`source` is the origin of a URL or the last part of a path. `plugin_id` is `-` when the install failed
before the server knew what the bundle was.

**Refused tool calls** are in it as `tool_call_refused`: a caller whose
[permission level](SECURITY_MODEL.md#who-can-call-tools) is below the one the tool needs. The detail has the
tool, the scope it needs, the scope the caller has, and whether a token or a transport's setting decided
that. It never has the arguments. `plugin_id` is `-` for a tool the server registers itself.

**How much the log keeps.** The newest 10,000 entries ([`PLUGIN_AUDIT_MAX_ROWS`](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging)).
Older ones are replaced by a single `log_summarised` entry with their number, by event, and the time
they cover. Refused installs have a tenth of the log to themselves and refused tool calls another, so neither can push out the rest.
One entry's text is cut at 2 KiB. To keep everything, copy the table out of `plugin_store.db` from time
to time.

**Who an entry names.** An operation called over MCP is recorded under the caller's actor:
`oauth:<sub>` for an OAuth caller whose token introspection named a subject,
`oauth-client:<clientId>` for an OAuth caller with no subject, `oauth:unidentified` when
introspection named neither, `unauthenticated` for a call over stdio, AMQP, or HTTP with OAuth off,
and `unknown` when the handler was given no request context. In Keycloak the subject is the user's
ID, which the admin console shows on the user's page; for the client credentials grant it is the ID
of the client's service account. A realm this project set up names it once
`scripts/keycloak-realm.js provision` has added the mapper
([Naming the person in the audit trail](UPGRADING.md#naming-the-person-in-the-audit-trail)). What the
server does by itself, at boot or after a sandbox restart, is recorded as `system`,
`system_startup` or `system_bootstrap`. At boot, a built-in whose stored row no longer matches the
manifest in `plugins/src/<name>/` has its row rewritten and audited as `builtin_refreshed`, with
`previousDistHash` and `distHash`. Nothing is installed and its version does not change. A refresh
that fails is logged at `ERROR` and does not stop the boot. The first boot of a release that moved
to `mcpod-dist-v2` refreshes every built-in row this way. Rows of other plugins are never
rewritten: the boot logs one `WARN` that lists every one still recorded under the retired
`sha256:` format (`<n> installed plugin(s) carry a retired v1 dist hash ...`). Each of them is then
refused at activation and listed as `error` ([When An Operation Fails](#when-an-operation-fails)),
and its manifest and dist hash stay as they were installed.
[Moving to mcpod-dist-v2](UPGRADING.md#moving-to-mcpod-dist-v2) is the procedure.

**Signature status comes from the plugin database**, written when the install verified the
signature, and every readout says so (`source: "database"`). It never comes from the plugin's own
files. Nothing in the server writes an `install.lock.json`. If a plugin's install directory holds
one, it came from the bundle: `mcp_od_store_verify` lists it under `issues`, as tampering when its
claims contradict the database, and `mcp_od_store_security_report` counts it under
`pluginsWithUnexpectedInstallLock` and `pluginsWithContradictoryInstallLock`. Its claims appear only
as `claimed*` fields beside the database verdict. Treat a contradicting one as a sign the bundle was
altered to look signed.

Built-ins read as unsigned on every server. That is the expected answer, not a fault.

`signerKey.covers`, beside a signer's state, says what that key's signature vouches for: `dist`, the
plugin's code alone, or `manifest`, the whole manifest and the code
([What a signature covers](SECURITY_MODEL.md#what-a-signature-covers)).
`mcp_od_registry_list_signing_keys` shows the same for each key, as `signature_covers`.

## Withdrawing Trust In A Key

Run `node scripts/revoke-signing-key.js <key-id> "<reason>"` on the host, from the application
directory of a built tree, with the same `DATA_DIR` or `PLUGIN_DB_PATH` the server uses; against any
other database it revokes a key nothing reads. `mcp_od_registry_revoke_signing_key` does the same
over MCP, on a server that set `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`.

A key is revoked by id. If the same public key is trusted under another id already, signatures naming
that id still verify, so revoke every id it is held under. A revoked key cannot be added again under
any id, by the tool or through `VIBEFORGE_PUBLIC_KEY_PEM`. A revoked id stays revoked across restarts,
the one seeded from `VIBEFORGE_PUBLIC_KEY_ID` included, because the server never overwrites an id
already in the trust store. The same holds for a key the server ships with, which stays revoked
through an upgrade as well. When the environment names a key that is not the one trusted under its id,
the server logs an error at every start that names the id. To trust none of those without revoking them one by one, set
`PLUGIN_TRUST_SHIPPED_KEYS=false`.

Revocation decides what verifies from then on. Signatures are checked at install, so a plugin
already installed under the key stays installed and keeps activating at boot. Each boot names the active
ones in one `WARN` (`<n> active plugin(s) were installed under a signing key this server no longer
trusts`). With `PLUGIN_REVERIFY_AT_ACTIVATION` on, the server refuses to activate them instead, with
`PLUGIN_SIGNATURE_WITHDRAWN`, and lists them as `error`.
`mcp_od_store_verify` lists its signer as revoked under `issues`, and the security report counts it
under `pluginsWithUntrustedSigner`. Assess each one, and deactivate or remove what you no longer
trust. To rotate the marketplace key rather than withdraw it, see `VIBEFORGE_PUBLIC_KEY_ID` in
[ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md#plugin-policy-and-packaging).

A revoke reason is required: at most 1024 characters once trimmed, with no control characters. The
tool and the script enforce the same bounds on it, and the tool takes a `key_id` of 1 to 200
characters with no control characters. The trust store records who revoked the key: the caller's
actor ([Who an entry names](#auditing-installed-plugins)) over MCP, and `host-script:<OS user>` from
the script, or `host-script:uid-<uid>` when that user has no account entry.
`mcp_od_registry_list_signing_keys` shows each key's state, who added it and when, and, for a
revoked key, when, by whom and why.

## When An Operation Fails

- **`<id> is busy: ... is already in flight`.** An install takes a claim on its install directory,
  and fails at once if another operation holds it: another install of the same id, an uninstall or
  update removing that directory, a second server sharing `PLUGINS_ROOT`, or a booting server's
  sweep. Retry when that operation finishes. Within one server, activate, deactivate, update and
  uninstall of the same plugin, and an install that activates, queue behind each other instead of
  failing.
- **A claim left by a process that died.** It is broken as soon as its process is gone, when both
  ran on the same host. A claim whose process still runs is honoured however old it is. After a
  container restart the old process cannot be checked, so the claim is honoured until nobody has
  touched it for 15 minutes, and a claim file still being written is honoured for a minute. Wait it
  out. Deleting a claim file under
  `<PLUGINS_ROOT>/.installed/.claims/` by hand can break an operation that is still running.
- **An install that failed part way through copying**, a symbolic link refused at copy time among
  the causes, leaves its plugin row and a partial directory behind. An install is not transactional.
  Remove it with `mcp_od_store_remove`, then install again.
- **An install whose automatic activation fails** is left `installed`, not `active`, and audited as
  `activation_failed` with the error as `reason`; the install call fails with that error. Fix the
  cause, then call `mcp_od_registry_activate`. A routed plugin that does not come back after a
  sandbox restart is withdrawn, set `inactive`, and audited the same way.
- **A plugin listed as `error`** failed to activate when the server started. The server starts
  without it and logs `Plugin failed to activate at boot and is not served` at `ERROR`, with the
  plugin's id, a `code` such as `DIST_HASH_V1` and the error, one line per plugin for up to 20 and
  one more line that counts the rest. It is audited as `activation_failed` with the same `code` and
  `reason`, in which every absolute path reads `<path>`. Its tools, resources and prompts are not
  served, and `/health` does not count them. `mcp_od_registry_list_plugins` with `filter_state`
  `error` lists every such plugin. Each start tries it again, and one that activates is `active`
  again. Fix the cause and restart, or call `mcp_od_registry_activate`. A built-in that failed
  before it was ever installed has no row, so it is in the log only, and the next start installs it.
  When no plugin at all activates, the server refuses to start. For a plugin that is not a built-in,
  `mcp_od_registry_deactivate` stops the retries.
- **A plugin stuck in `uninstalling`** after a crash keeps its directory, and the boot sweep leaves
  it alone because the database still accounts for it. Run `mcp_od_store_remove` on it again.
- **A plugin that no longer activates after a limit was lowered.** Activation hashes `dist/` under
  the archive limits, so a limit below the plugin's size refuses it, naming the variable. Raise the
  limit, or remove the plugin.
- **`DIST_HASH_V1` at install or activation.** The bundle, or the installed row, carries the
  retired `sha256:` dist hash, which this server refuses everywhere. An install is refused before
  anything is staged. An installed plugin keeps its row and is refused at every activation, which
  at boot lists it as `error`. The row blocks a reinstall under the same id, so remove it with
  `mcp_od_store_remove` and install the release its publisher re-signed
  ([Moving to mcpod-dist-v2](UPGRADING.md#moving-to-mcpod-dist-v2)).
- **A layout code at install or activation** (`ENTRY_OUTSIDE_DIST`, `PATH_DOT_SEGMENT`,
  `CASE_COLLISION` and the others in
  [Bundle Layout](PLUGIN_AUTHORING.md#bundle-layout)). The bundle breaks a packaging rule, and the
  message names the entry. Only its publisher can fix it, by repackaging and re-signing.

## Disk Use And Cleanup

At boot the server sweeps two places, and neither sweep can stop the boot:

- **Staging** (`PLUGIN_STAGING_DIR`): staging directories, recognised by the name prefix the server
  gives them, left by an install the process did not finish, a crash or an out-of-memory kill among
  the causes.
- **The install root** (`<PLUGINS_ROOT>/.installed/`): every real directory the database no longer
  accounts for, such as one an uninstall or update had to leave as `in-use`. Keep nothing of your
  own as a directory there.

Each sweep deletes only under a claim. A directory whose claim it cannot take, or cannot write, is
skipped rather than deleted. Files, symbolic links and names starting with `.` are left alone.
