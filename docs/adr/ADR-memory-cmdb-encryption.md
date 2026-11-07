# ADR: Should memory-cmdb encrypt at rest?

- **Status:** Proposed. The decision belongs to the maintainer, and none is recorded.
- **Current behaviour:** memory-cmdb does not encrypt. It writes each configuration item as
  plaintext JSON (`JSON.stringify`) into the `memory_store` table of a SQLite database at
  `MEMORY_DB_PATH`, or `<DATA_DIR>/mcp_memory.db` by default. `mcp_od_memory_rotate_key` changes
  nothing and returns an error result saying that memory-cmdb does not encrypt data at rest, so
  there is no key to rotate, and directing secrets to the credentials plugin. The manifest
  description says the data is not encrypted at rest.
  [Credentials and data at rest](../SECURITY_MODEL.md#credentials-and-data-at-rest) states the
  server's data-at-rest position, this database included.
- **Date:** 2026-08-16
- **Deciders:** maintainer
- **Related:** `b01908f` (the manifest's encryption claim retracted), `385f4e7` (`rotate_key`
  refuses), `61a9de2` (the installer preserves `MCP_CREDS_KEY`),
  [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md),
  [SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest)

## The question, compressed

memory-cmdb stores CMDB data as plaintext JSON in SQLite, and says so: the manifest discloses
plaintext, `rotate_key` refuses, and `testing/test_memory_cmdb_claims.js` pins both with an on-disk
plaintext canary. The open question is whether to **build** encryption at rest, and if so which
kind, or to adopt plaintext plus disk encryption as the documented tier.

**Recommendation (§6): adopt Option D, which documents plaintext as the tier and points deployments
at volume and backup encryption. If a data-classification requirement ever forces encryption inside the
file, the upgrade is Option C (whole-file), not Option B (field-level), because the identifying
metadata this database exposes lives outside the column B would encrypt.**

## 1. What lands in the CMDB, and its sensitivity class

All evidence is from the current tree.

**Schema** (`plugins/src/memory-cmdb/src/store.ts`, `MemoryDB` constructor):

| Table          | Columns that carry data                             | Content in practice                                                                       |
| -------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `memory_store` | `ci_key` (TEXT UNIQUE), `ci_data` (TEXT), `ci_type` | the CI object as `JSON.stringify` plaintext                                               |
| `memory_audit` | `action`, `ci_key`, `details` (`type=<ciType>`)     | a plaintext log of every store and clear, **keyed by `ci_key`**                           |
| `memory_keys`  | `key_data`                                          | dead schema: `storeMemoryKey` can write it but has no caller, and nothing reads the table |

The database lives at `MEMORY_DB_PATH` or `<DATA_DIR>/mcp_memory.db`, in WAL mode, so recent
plaintext also sits in the `-wal` sidecar file until a checkpoint, and any backup that copies the
directory copies both.

**Tool surface** (`plugins/src/memory-cmdb/src/types.ts`): `CiValueSchema` is
`z.record(z.string(), z.unknown())`, a free-form JSON object, so nothing constrains what a caller
writes. The schemas' example key has the form `ci:host:<ip address>`: **by documented convention the
key itself embeds the host identifier**, and the key is what `memory_store` requires unique and what
`memory_audit` logs.

**What callers are told to put there.** `determineCiType()` classifies values by these fields:
`hostname`, `ip_address`, `cluster_name`, `proxmox_version`, `service_name`, `protocol`,
`network_range`, `gateway`, `storage_type`, `total_capacity`. That list is the expected content. The
prompts plugin (`plugins/src/prompts/src/prompts.ts`, the Proxmox cluster validation workflow)
instructs agents to persist the discovered cluster into CMDB memory: cluster, nodes, VMs,
containers, storage, networks, and relationships ("cluster membership, hosting node, network
attachments, and backing storage"). SNMP discovery yields `ip`, `sysName`, `sysDescr` (OS and
firmware versions) and, through interface discovery, **MAC addresses** (`ifPhysAddress`, OID
`1.3.6.1.2.1.2.2.1.6` in `plugins/src/snmp/src/tools.ts`).

**Credentials.** SNMP community strings are tool inputs, not outputs, and discovery results do not
echo them, so they land in the CMDB only if a caller writes them in. Nothing prevents that, because
the value is free-form, but the `rotate_key` refusal and the manifest both direct secrets to the
credentials plugin instead.

**Sensitivity class: internal infrastructure inventory and network reconnaissance data.** A
populated CMDB is a map of the environment: hostnames, IP and MAC addresses, software versions,
topology and storage layout. It is not credential material by design, but it is what an attacker
wants first, and version strings (`sysDescr`, `proxmox_version`) say which exploits apply. The class
is sensitive-internal: below the credential store, well above public.

## 2. What at-rest encryption would and would not defend against here

This bounds what any option can buy:

- **It would defend:** stolen or leaked copies of `DATA_DIR` (backups, volume snapshots,
  decommissioned disks), provided the key is not in the same copy, that is, provided by the
  environment rather than by a key file in the same directory.
- **It would not defend:** anything in the server process. Plugins run in the server's process
  ([SECURITY.md](../../SECURITY.md#security-model-and-operator-responsibilities): "Installing a
  plugin is equivalent to running its code as the server's user account"), and the whole CMDB also
  sits decrypted on `globalThis.__MCP_OD_MEMORY_CMDB__` (`GLOBAL_KEY` in
  `plugins/src/memory-cmdb/src/store.ts`), where any plugin in that process can read it. An attacker
  with live file read on the host can usually also run the discovery tools and derive the data
  again.

So the threat model for this decision is **copies of the data at rest leaving custody**.

## 3. Options and their costs

### Option A: the status quo, labelled (accept plaintext, document the tier)

What it is: what the tree does today. The manifest discloses plaintext; `rotate_key` refuses with
guidance ("Protect the database file with filesystem permissions and disk encryption … use the
credentials plugin, which does encrypt"); the claims test pins both.

- **Cost:** nothing to build. Residual risk: plaintext copies of the network map in any backup or
  snapshot that is not itself encrypted.
- **Buys:** nothing new; the disclosure is already in place and tested.

### Option B: field-level AES-256-GCM on `ci_data`, reusing creds-crypto

What it is: encrypt the `ci_data` column with the canonical module
`plugins/scripts/creds-crypto-canonical.ts` (synced into each plugin by
`plugins/scripts/sync-shared.js` and held in sync by `testing/test_shared_ts_sync.js`), in the
`gcm:<iv>:<tag>:<ciphertext>` wire format, with the key from an environment variable in the
`MCP_CREDS_KEY` style or a key file.

Costs and non-costs, read from the code:

- **Queryability: nothing breaks.** No SQL `WHERE` touches `ci_data`. `getMemoryData()` is
  `SELECT * … ORDER BY updated_at DESC`, loaded once at initialisation, and `queryMemory()` and
  `getMemoryValue()` run against the in-memory map. The only SQL reader of `ci_data` content is
  `SUM(LENGTH(ci_data))` in `getStats()`, which would start reporting ciphertext size: a change in
  meaning, not a break.
- **Migration: nearly free.** `triggerSave()` rewrites every row on every save, and auto-save runs
  every 30 seconds by default. A read path that tells a `gcm:` prefix from raw JSON (`{`) makes the
  first save re-encrypt the whole store, as the credential store migrates legacy CBC values on
  write. The other side of that: every save pays the cipher for every CI, every 30 seconds. GCM
  throughput makes this negligible at CMDB scale, but it is a standing cost, not a one-time one.
- **It protects the wrong bytes.** `ci_key` must stay plaintext, because it is the UNIQUE upsert key,
  and the documented key convention embeds the host identifier: `ci:host:<ip>`,
  `ci:proxmox-vm:<vmid>`, `ci:proxmox-network:<node>:<iface>`. `ci_type` and the whole
  `memory_audit` table (action, `ci_key` and type, timestamped) stay plaintext too. **A stolen copy
  still yields the full inventory skeleton, every host, VM, interface and storage unit, typed and
  timestamped; only the attribute details are hidden.** Against the §2 threat model, Option B is a
  half-measure for this schema.
- It also requires a real `rotate_key` (§4), dropping or repurposing the dead `memory_keys` table,
  and everything §5 lists.

### Option C: whole-file encryption (SQLCipher-class)

What it is: encrypt the whole database file, WAL included: every table, keys and audit with it.
`better-sqlite3` does not ship SQLCipher; the practical route is the
`better-sqlite3-multiple-ciphers` fork or an equivalent, keyed with `PRAGMA key` from the
environment.

- **Coverage:** the only option that closes the §2 threat: keys, types, audit and WAL. A stolen copy
  is opaque.
- **Costs:** it swaps the one native addon the built-in plugins use for a fork, a supply-chain and
  maintenance bet on a third-party build of a native module that carries cryptography. The sandbox
  position is unchanged ([PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md#the-one-native-addon-memory-cmdb):
  memory-cmdb already needs `--allow-addons`, which admits every addon anyway), but the swapped
  addon is machine code in the process, outside the permission model, so its provenance matters more
  than any JavaScript dependency's. The blessed-build and `dist.hash` integrity chain and the
  `dependenciesPolicy: bundled-only` posture must account for the new addon's prebuilt binaries.
  Migration is a one-time `sqlcipher_export()`-style rewrite of existing plaintext databases, plus
  first-run detection. Key custody is as in §4.

### Option D: disk-level encryption as a deployment concern (document, do not build)

What it is: Option A plus explicit deployment guidance: run `DATA_DIR` on an encrypted volume
(LUKS/dm-crypt, an encrypted cloud volume, or similar) and encrypt backups. `rotate_key`'s refusal
already gives this advice; Option D makes it the documented tier in
[SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest).

- **Coverage:** against the §2 threat model, an encrypted volume and encrypted backups cover
  everything Option C covers, and also the credential store, the plugin database and the logs in the
  same directory, which encryption inside one plugin never touches.
- **Cost:** documentation only. Residual risk: deployments that ignore the guidance, since the server
  cannot verify or enforce a property of the host's block layer.

## 4. Key custody (if B or C were adopted)

- **A second key, not `MCP_CREDS_KEY`.** Reusing the credential key looks free, because the
  installer already preserves it across reinstalls (`scripts/install_ubuntu.sh` reuses the existing
  value, and `scripts/lib/env_merge.sh` names it a protected key), but it couples the rotation of
  two stores to one key. The credentials plugin's `rotateKey()` refuses when `MCP_CREDS_KEY` is set,
  since a process cannot update its own environment, and when the key comes from the file it
  re-encrypts only the credential store's `SECRET_FIELDS` and overwrites the shared key file, which
  would strand every CMDB row under the old key. Making one rotation atomically re-encrypt two
  stores owned by two plugins is a distributed transaction, and the header of
  `plugins/scripts/creds-crypto-canonical.ts` records what drift between two consumers of shared
  cryptography has cost before. A second variable (for example `MCP_MEMORY_KEY`) reuses the existing
  pattern (environment first, a generated key file as fallback, and preservation by the installer,
  extended by one line) and keeps each store's rotation self-contained.
- **Rotation must be real.** The credential store's `rotateKey()` is the template: refuse under an
  environment key; otherwise decrypt everything, re-encrypt everything and write the key file, and
  audit the rotation. The claims test already demands it: its first branch fails as soon as cipher
  calls appear, and says "replace this branch with a real round-trip test: write a value, rotate the
  key, and assert the value still reads back".
- **Never in the database.** A key stored in `memory_keys` would sit inside the file it protects.
  That table should be dropped in any world where B or C ships, and under A or D it is harmless dead
  weight.

## 5. Impact if an encryption option is adopted

- **Manifest** (`plugins/src/memory-cmdb/mcp-plugin.json`): the description disclaims encryption
  and discloses plaintext, and both halves must flip. Tests enforce this in both directions:
  `testing/test_memory_cmdb_claims.js` asserts that the description makes no affirmative claim of
  encryption **and** that it discloses plaintext, and `testing/test_manifest_capability_truth.js`
  holds the rule that no manifest may advertise encryption its code does not perform over every
  built-in manifest.
- **`testing/test_memory_cmdb_claims.js`** fails loudly on this transition by design: the `encrypts`
  branch trips on the first cipher call and prescribes its own replacement (a key round trip, a
  rotation, stored bytes that are not plaintext). The plaintext canary assertion inverts: the canary
  must not be findable on disk, in the WAL file included.
- **`rotate_key`**: the refusal in `plugins/src/memory-cmdb/src/store.ts` becomes a real rotation;
  `RotateKeyInputShape` and `MemoryRotateKeyResult` already exist in
  `plugins/src/memory-cmdb/src/types.ts`.
- **Docs**: [SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest) (the data-at-rest
  position), [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md#the-one-native-addon-memory-cmdb) (the
  memory-cmdb entry; Option C changes which addon the `--allow-addons` grant admits),
  [ENVIRONMENT_VARIABLES.md](../ENVIRONMENT_VARIABLES.md) (the new key variable), and
  `scripts/server.env.template` with the protected-keys list in `scripts/lib/env_merge.sh` (so the
  installer preserves the second key).
- **Audit posture**: under B, `memory_audit` remains a plaintext record of which CIs exist and when.
  Every description of B must say so, or it implies more coverage than exists. Under C the audit
  trail is inside the encrypted file.
- Under **A or D**: no code change. The work is the data-at-rest statement in
  [SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest) plus deployment guidance,
  cross-linked to this ADR.

## 6. Recommendation

**Adopt Option D**: keep the store plaintext, document that as the tier, and state in
[SECURITY_MODEL.md](../SECURITY_MODEL.md#credentials-and-data-at-rest) that the confidentiality of
`DATA_DIR` at rest is a property of the deployment (an encrypted volume and encrypted backups),
covering the CMDB together with everything else in that directory.

Reasoning:

1. The data class (§1) is inventory, not credentials. Secrets are already directed to the store
   that encrypts, and the manifest and `rotate_key` say so.
2. The one threat that encryption inside the file addresses (§2, copies leaving custody) is fully
   covered by volume and backup encryption, which deployments need anyway for the key file, audit
   logs and plugin database beside it, and which protects as much as Option C without a fork, a
   migration or a second key.
3. The build options either overstate their coverage or cost a great deal. B leaves the inventory
   skeleton exposed through `ci_key` and `memory_audit` while appearing to "encrypt the CMDB", and
   C's price is adopting a third-party fork of the only native addon the built-in plugins use.

What the rejected options would have bought:

- **B**: hidden attribute detail (versions, capacities, relationship bodies) in stolen copies, at
  modest build cost, but not hidden hosts, and a standing obligation to qualify every description of
  it.
- **C**: real opacity of the file, WAL and audit included. It is the right choice if a compliance
  regime ever requires application-level encryption at rest, and the named upgrade path if that
  happens.
- **A** alone, without D's documentation: nothing over D, with the deployment guidance left in an
  error message.

If the maintainer weighs the stolen-backup scenario more heavily than this record does, choose **C
with a second key (§4)** and skip B. B is dominated: it covers strictly less than C against the same
threat, with most of the same manifest, test and custody obligations.

## Decision

_Pending: maintainer._ To decide: agree or disagree with the sensitivity class (§1) and the threat
model (§2). If both are agreed, the choice is D now or C now, per §6.
