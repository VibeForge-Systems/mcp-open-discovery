# ADR: Should memory-cmdb encrypt at rest?

- **Status:** Proposed — the decision belongs to the maintainer (Recall task
  `01KZ2ZJ7ZVPVB9MYHM3087WZN6`, open since 2026-08-03). This document exists to make it
  decidable in ten minutes.
- **Date:** 2026-08-16
- **Deciders:** maintainer
- **Related:** PR #72 (`b01908f`, manifest retraction), `385f4e7` (`rotate_key` refusal),
  PR #67 (`61a9de2`, installer preserves `MCP_CREDS_KEY`),
  [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md), [SECURITY.md](../../SECURITY.md)

## The question, compressed

memory-cmdb stores CMDB data as plaintext JSON in SQLite. It used to _claim_ AES-256
encryption it never performed; that claim is fully retracted (`rotate_key` now refuses and
names the truth, the manifest discloses plaintext, and `testing/test_memory_cmdb_claims.js`
pins both with an on-disk plaintext canary). The open question is whether to now **build**
encryption at rest, and if so which kind — or to formally adopt plaintext-plus-disk-encryption
as the documented tier.

**Recommendation (§6): adopt Option D — document plaintext as the tier and point deployments
at volume/backup encryption. If a data-classification requirement ever forces encryption
inside the file, the honest upgrade is Option C (whole-file), not Option B (field-level),
because the identifying metadata this database leaks lives outside the encryptable column.**

## 1. What actually lands in the CMDB, and its sensitivity class

All evidence from the current tree.

**Schema** (`plugins/src/memory-cmdb/src/store.ts`, `MemoryDB` constructor):

| Table          | Columns that carry data                             | Content in practice                                       |
| -------------- | --------------------------------------------------- | --------------------------------------------------------- |
| `memory_store` | `ci_key` (TEXT UNIQUE), `ci_data` (TEXT), `ci_type` | the CI object as `JSON.stringify` plaintext               |
| `memory_audit` | `action`, `ci_key`, `details` (`type=<ciType>`)     | a plaintext log of every store/clear, **keyed by ci_key** |
| `memory_keys`  | `key_data`                                          | dead schema — the fake rotation wrote here, nothing reads |

The DB lives at `MEMORY_DB_PATH` or `<DATA_DIR>/mcp_memory.db`, in WAL mode — so recent
plaintext also sits in the `-wal` sidecar file until checkpoint, and any backup that copies
the directory copies both.

**Tool surface** (`plugins/src/memory-cmdb/src/types.ts`): `CiValueSchema` is
`z.record(z.string(), z.unknown())` — a free-form JSON object. Nothing constrains what a
caller writes. The schema's own example key is `ci:host:192.168.1.10`: **the key itself
embeds the host identifier by documented convention**, and the key is what `memory_store`
requires unique and what `memory_audit` logs.

**What callers are told to put there.** `determineCiType()` classifies values by sniffing
exactly these fields: `hostname`, `ip_address`, `cluster_name`, `proxmox_version`,
`service_name`, `protocol`, `network_range`, `gateway`, `storage_type`, `total_capacity` —
that list _is_ the expected content. The prompts plugin
(`plugins/src/prompts/src/prompts.ts`, Proxmox cluster validation workflow) instructs agents
to persist the full discovered cluster into CMDB memory: cluster, nodes, VMs, containers,
storage, networks, plus relationships ("cluster membership, hosting node, network
attachments, and backing storage"). SNMP discovery feeds it `ip`, `sysName`, `sysDescr`
(OS/firmware versions) and, via interface discovery, **MAC addresses**
(`ifPhysAddress`, OID `1.3.6.1.2.1.2.2.1.6` in `plugins/src/snmp/src/tools.ts`).

**Credentials.** SNMP community strings are tool _inputs_, not outputs — discovery results
do not echo them — so they land in the CMDB only if a caller writes them in. Nothing
prevents that (the value is free-form), but the plugin's own `rotate_key` refusal and the
manifest both direct secrets to the credentials plugin instead.

**Sensitivity class: internal infrastructure inventory / network reconnaissance data.**
A populated CMDB is a map of the environment — hostnames, IPs, MACs, software versions,
topology, storage layout. It is not credential material by design, but it is exactly what an
attacker wants first, and version strings (`sysDescr`, `proxmox_version`) tell them which
exploits apply. This is "sensitive-internal": below the credentials store, well above
public.

## 2. What at-rest encryption would and would not defend against here

Worth stating before costing options, because it bounds what any option can buy:

- **It would defend:** stolen or leaked _copies_ of `DATA_DIR` — backups, volume snapshots,
  decommissioned disks — provided the key is not in the same copy (i.e. env-provided, not
  the key file, which lives in the same directory).
- **It would not defend:** anything in-process. Plugins run in the server's process
  ([SECURITY.md](../../SECURITY.md): "Installing a plugin is equivalent to running its code
  as the server's user account"), and the entire CMDB additionally sits decrypted on
  `globalThis.__MCP_OD_MEMORY_CMDB__` (`GLOBAL_KEY` in `store.ts`) where any co-tenant can
  read it directly. A live attacker with file read on the box can usually also run the
  discovery tools and re-derive the data anyway.

So the honest threat model for this decision is **data-at-rest copies leaving custody**.

## 3. Options, honestly costed

### Option A — status quo, honestly labelled (accept plaintext, document the tier)

What it is: what the tree does today, post-PR #72. Manifest discloses plaintext;
`rotate_key` refuses with guidance ("filesystem permissions and disk encryption… use the
credentials plugin, which does encrypt"); the claims test pins both.

- **Cost:** none to build. Residual risk: plaintext copies of the network map in any backup
  or snapshot that is not itself encrypted.
- **Buys:** nothing new — but note the honesty work is already done and tested.

### Option B — field-level AES-256-GCM on `ci_data`, reusing creds-crypto

What it is: encrypt the `ci_data` column with the canonical
`plugins/scripts/creds-crypto-canonical.ts` module (synced per-plugin by `sync-shared.js`,
enforced by `test_shared_ts_sync.js`), `gcm:<iv>:<tag>:<ciphertext>` wire format, key from
`MCP_CREDS_KEY`-style env or key file.

Measured costs and non-costs:

- **Queryability: breaks nothing.** This was the expected showstopper and it is not one:
  no SQL `WHERE` ever touches `ci_data`. `getMemoryData()` is `SELECT * … ORDER BY
updated_at`, loaded once at init; `queryMemory()` and `getMemoryValue()` run against the
  in-memory map. The only reader of `ci_data` content in SQL is
  `SUM(LENGTH(ci_data))` in `getStats()`, which would silently start reporting ciphertext
  size — a semantic nit, not a break.
- **Migration: nearly free.** `triggerSave()` rewrites _every_ row on every save (and
  auto-save runs every 30s by default). A read path that distinguishes `gcm:` prefix from
  raw JSON (`{`) makes the first save cycle re-encrypt the whole store, exactly as the
  creds store migrates legacy CBC values on write. The flip side: every save pays the
  cipher for every CI, every 30 seconds. GCM throughput makes this negligible at CMDB
  scale, but it is a standing cost, not a one-time one.
- **The real problem: it protects the wrong bytes.** `ci_key` must stay plaintext (it is
  the UNIQUE upsert key), and the documented key convention embeds the host identifier —
  `ci:host:<ip>`, `ci:proxmox-vm:<vmid>`, `ci:proxmox-network:<node>:<iface>`. `ci_type`
  and the entire `memory_audit` table (action + ci_key + type, timestamped) also stay
  plaintext. **A stolen copy still yields the full inventory skeleton: every host, VM,
  interface and storage unit, typed and timestamped — only the attribute details are
  hidden.** Against the §2 threat model, Option B is a half-measure for this particular
  schema.
- Also required: real `rotate_key` (see §4), dropping or repurposing the dead
  `memory_keys` table, and the full §5 impact list.

### Option C — whole-file encryption (SQLCipher-class)

What it is: encrypt the entire database file, WAL included — every table, keys, audit and
all. `better-sqlite3` upstream does not ship SQLCipher; the practical route is the
`better-sqlite3-multiple-ciphers` fork (or equivalent), keyed via `PRAGMA key` from env.

- **Coverage:** the only option that actually closes the §2 threat: keys, types, audit,
  WAL — a stolen copy is opaque.
- **Costs:** swapping the one native addon in the fleet for a fork — a supply-chain and
  maintenance bet on a third-party build of a crypto-bearing native module. Sandbox tier is
  unchanged ([PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md): memory-cmdb already needs
  `--allow-addons`, which is all-or-nothing anyway), but the addon being swapped is machine
  code in the process, outside the permission model — provenance matters more here than for
  any JS dependency. The blessed-build/`dist.hash` integrity chain and
  `dependenciesPolicy: bundled-only` posture must account for the new addon's prebuilds.
  Migration is a one-time `sqlcipher_export()`-style rewrite of existing plaintext DBs,
  plus first-run detection. Key custody per §4.

### Option D — defer to disk-level encryption as a deployment concern (document, don't build)

What it is: Option A plus explicit deployment documentation: run `DATA_DIR` on an encrypted
volume (LUKS/dm-crypt, encrypted EBS, etc.) and encrypt backups. This is already the advice
`rotate_key`'s refusal message gives; Option D promotes it from an error string to the
documented tier in SECURITY.md.

- **Coverage:** against the §2 threat model (copies leaving custody), a properly encrypted
  volume and encrypted backups cover everything Option C covers — including the credentials
  store, plugin DB and logs in the same directory, which per-plugin encryption never
  touches.
- **Cost:** documentation only. Residual risk: deployments that ignore the guidance; the
  server cannot verify or enforce a property of the host's block layer.

## 4. Key custody (if B or C were adopted)

- **A second key, not `MCP_CREDS_KEY`.** Reusing the creds key looks free — the installer
  already preserves it across reinstalls (PR #67, `install_ubuntu.sh` reuses the existing
  value; `scripts/lib/env_merge.sh` names it a protected key) — but it couples two stores'
  rotation to one key. The creds `rotateKey()` already refuses when `MCP_CREDS_KEY` is set
  (it cannot update its own environment) and, when file-keyed, re-encrypts _only_ the creds
  store's `SECRET_FIELDS` and overwrites the shared key file — which would strand every
  CMDB row under the old key. Making one rotation atomically re-encrypt two stores owned by
  two plugins is a distributed transaction nobody should want; the creds-crypto header's
  proxmox/CBC incident is the standing record of what shared-crypto drift between two
  consumers does. A second env var (e.g. `MCP_MEMORY_KEY`) reuses the whole existing
  pattern — env-first, generated key file fallback, installer preservation extends by one
  line of the PR #67 mechanism — and keeps each store's rotation self-contained.
- **Rotation must be real this time.** The creds store's `rotateKey()` is the template:
  refuse under env-key, else decrypt-all/re-encrypt-all/write-key-file atomically-enough,
  audit the rotation. The claims test already demands it: its first branch fails the moment
  cipher calls appear, saying "replace this branch with a real round-trip test: write a
  value, rotate the key, and assert the value still reads back".
- **Never in the database.** The fake implementation stored `key_data` in `memory_keys` —
  inside the very file the key was supposedly protecting. That table should be dropped in
  any world where B or C ships (and is harmless dead weight under A/D).

## 5. Impact if an encryption option is adopted

- **Manifest** (`plugins/src/memory-cmdb/mcp-plugin.json`): the description currently
  disclaims encryption and discloses plaintext; both halves must flip. This is
  test-enforced in both directions — `test_memory_cmdb_claims.js` asserts the description
  makes no affirmative crypto claim **and** that it discloses plaintext, and
  `test_manifest_capability_truth.js` holds the cross-plugin rule (no manifest may
  advertise encryption its code does not perform) over all eleven plugins.
- **`testing/test_memory_cmdb_claims.js`**: deliberately fail-loud on this transition — the
  `encrypts` branch trips on the first cipher call and prescribes its own replacement (key
  round-trip, rotate, stored-bytes-not-plaintext). The plaintext canary assertion inverts:
  the canary must _not_ be findable on disk, including in the WAL file.
- **`rotate_key`**: the refusal in `store.ts` becomes a real rotation; `RotateKeyInputShape`
  and `MemoryRotateKeyResult` already exist in `types.ts`.
- **Docs**: [SECURITY.md](../../SECURITY.md) (data-at-rest posture),
  [PLUGIN_SANDBOXING.md](../PLUGIN_SANDBOXING.md) (memory-cmdb entry; Option C changes
  which addon the `--allow-addons` grant admits),
  [ENVIRONMENT_VARIABLES.md](../ENVIRONMENT_VARIABLES.md) (new key variable),
  `scripts/server.env.template` + `env_merge.sh` protected-keys list (second key
  preservation).
- **Audit posture**: under B, `memory_audit` remains a plaintext record of which CIs exist
  and when — say so explicitly wherever B is described, or it recreates the original sin of
  implying more coverage than exists. Under C the audit trail is inside the encrypted file.
- Under **A/D**: no code change; the work is SECURITY.md language plus deployment guidance,
  and this ADR cross-linked.

## 6. Recommendation

**Adopt Option D**: keep the store plaintext, document that as the tier, and state in
SECURITY.md that confidentiality of `DATA_DIR` at rest is a deployment property — encrypted
volume, encrypted backups — covering the CMDB alongside everything else in that directory.

Reasoning:

1. The data class (§1) is inventory, not credentials — secrets are already directed to the
   store that genuinely encrypts, and the retraction work made that boundary loud.
2. The one threat encryption-in-the-file addresses (§2, copies leaving custody) is fully
   covered by volume/backup encryption, which deployments need _anyway_ for the adjacent
   key file, audit logs and plugin DB — and which protects against nothing less than
   Option C while costing no fork, no migration, no second key.
3. The build options are either dishonest-by-shape or expensive: B leaks the inventory
   skeleton through `ci_key`/`memory_audit` while appearing to "encrypt the CMDB" — this
   project just spent three PRs purging exactly that flavor of overstated guarantee — and
   C's price is adopting a third-party fork of the fleet's only native addon.

What the rejected options would have bought:

- **B** would have bought hidden attribute detail (versions, capacities, relationship
  bodies) in stolen copies at modest build cost — but not hidden hosts, and a fresh
  obligation to caveat every description of it.
- **C** would have bought genuine opacity of the file, WAL and audit included — the right
  choice if a compliance regime ever mandates application-level encryption at rest, and the
  named upgrade path if that day comes.
- **A** alone (without D's documentation) would have bought nothing over D and left the
  deployment guidance buried in an error message.

If the maintainer weighs the stolen-backup scenario heavier than costed here, choose **C
with a second key (§4)** and skip B entirely — B is dominated: strictly less coverage than
C against the same threat, with most of the same manifest/test/custody obligations.

## Decision

_Pending — maintainer._ The ten-minute path: agree or disagree with the sensitivity class
(§1) and the threat model (§2); if agreed, the choice reduces to D now versus C now, per §6.
