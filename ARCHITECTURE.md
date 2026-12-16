# Ember architecture

Ember is an Electron desktop application. Its sandboxed React renderer has no Node access and calls an allowlisted, schema-validated IPC bridge. The main process owns SQLite, credentials, network requests, Java processes and filesystem operations. `src/shared/types.ts` is the serializable API contract; `src/main/contracts.ts` defines injectable backend services.

## Persistence and boundaries

SQL.js provides SQLite without a native ABI dependency. Parameterized writes are exported through atomic replacement with bounded Windows-lock retries. Electron safeStorage encrypts credentials on Windows. Renderer responses expose connection flags and account/status data, never saved secrets. Development profiles and credentials under `.local/` are excluded from packages.

Context isolation, renderer sandboxing, CSP, denied navigation/new windows, exact main-frame/origin checks and validated IPC inputs constrain the desktop bridge. External source files are selected through native dialogs. Archive extraction rejects traversal/symlinks and enforces size, entry and CRC checks. Default server networking binds to localhost; Ember does not configure public access.

## Catalog, installation and compatibility

Provider adapters normalize Modrinth and CurseForge metadata. Download destinations, supported sources, redirects and available checksums are validated. Installers stage beside the final directory, preserving same-volume commits and existing instances. Interrupted installs and transactions recover explicitly. Restricted downloads stay blocked, and provider shell scripts are not executed.

Modpack membership uses a separate SQL.js cache in the app profile. It stores the provider, project and inspected release, with a reverse index on `(provider, mod_id, pack_id)`. Mod detail cards and the Includes filter use that index. Excludes uses an indexed absence check over packs with complete evidence. SQLite resolves text prefixes, release-specific facets, ordering and pagination before returning cards to React. Tracked coverage counts keep the status display independent of catalog size.

Manual checks are the default. Users can enable periodic indexing in Connected catalogs. Ember then starts a pass after ten seconds and schedules the next one 15 minutes after the previous pass finishes. Disabling it cancels scheduled scans and keeps manual checks available. Each pass continues the popularity-ordered crawl and checks the first page of recently updated packs from Modrinth and any configured CurseForge catalog. **Check packs** and **Search more** queue a page in the current search scope. Completed cursors expire after 24 hours, including empty searches. Duplicate requests share a job, and query IPC reads an independent SQLite snapshot during each job. Publication switches the reader and notifies the renderer only after atomic disk replacement succeeds. A failed write can be retried while the prior snapshot continues to serve queries.

Indexing reads bounded official archive manifests without extracting or running content. CurseForge lists member project IDs directly. Modrinth resolves default mod JAR hashes through its bulk API. Unresolved identities, bundled override mods and restricted archives leave absence unverified. An explicit provider inclusion can still establish presence when the archive is unavailable.

Actual JAR descriptors drive compatibility checks. Universal JARs use the matching ecosystem. Fabric selection is bounded and considers root/nested candidates, dependencies, breaks, provided IDs and selected parents. Imported Fabric packs retain client artifacts as loader environment evidence while excluding their code from the server selection; schema-specific dependency softening follows Fabric behavior. Standalone client-only additions remain rejected. Forge/NeoForge constraints use Maven version semantics. Unknown comparisons remain visible as unverified warnings.

Fabric and legacy Forge descriptor parsing narrowly normalizes raw string controls accepted by their Gson readers; package manifests remain strict and original JAR bytes remain unchanged. Legacy Forge reads bounded class-file annotations without loading Java code. It follows active annotation/metadata precedence, dedicated-server filtering, Scala companion exclusions and manifest discovery rules. Supported manifest-reachable core-container constants supply candidate IDs with explicit runtime warnings; arbitrary dynamic Java behavior is not evaluated. Optional dependency versions and repeated constraints remain enforced. A bounded cache keys parsed results by actual JAR content hashes, loader and game version.

Retry revalidates a committed installation in place only after its provenance and launch files match the stored server. It preserves instance identity, worlds, configuration and EULA choices, and does not claim runtime verification. An incomplete installation without committed provenance retains the separate-instance retry path; the renderer opens that replacement. The validated MRPACK client index preserves authorized export references. Export never invents download URLs or redistributes restricted JARs.

## Runtime and transactions

Installation, EULA acceptance and runtime verification are separate states. Minecraft/custom starts require explicit EULA acceptance; Velocity is an independent proxy. Runtime verification needs both a genuine startup indicator and a protocol status response. Isolated runtime evidence is maintained in [TEST_RESULTS.md](TEST_RESULTS.md).

Mod/plugin mutations require stopped instances, stage proposed content, inspect metadata, create a pre-change backup and commit with rollback journals. Previously working, accepted servers can test staged content in disposable worlds. Validation excludes ordinary worlds/player data, uses localhost and stops before commit; it is not an operating-system sandbox.

Per-server locks, port reservations, persisted phases and typed events coordinate lifecycle changes. Shutdown cancels pending starts/downloads, stops processes/helpers, waits for operations and closes SQLite. Repeated Quit cannot bypass cleanup.

`automation.ts` coordinates opt-in start-on-open and crash recovery independently of stopped-only configuration changes. Starts retain installation/EULA gates and stagger across instances. Recovery uses a rolling ten-minute budget with 10/30/60-second delays and pauses after three attempts. Generation checks invalidate timers and pending preflight work on manual lifecycle actions or shutdown. Persisted recovery status drives the overview banner and cancellation controls.

The connection panel derives addresses from actual server properties, including Velocity's normalized bind. Loopback disables LAN copy; wildcard binds provide localhost and available LAN addresses with ports; specific addresses remain specific and IPv6 uses brackets. No network settings change as a side effect.

## Local and cloud backups

Deleting a server locks its lifecycle and checks the exact name and managed directory. Any nonempty installation receives a verified local snapshot. Ember temporarily renames the managed folders, commits the archived identity and removal of active records in one database snapshot, and then removes the retired folders. A failed database write rolls back the state and folder names. Recovery validates and scans a fresh extraction before publishing it. It rejects occupied destinations and restores a loopback configuration with automatic startup disabled.

Drive retention is independent of the local archive list. Each successful copy records an ID, server, path, size, time and SHA-256 digest. The desktop transport checks the destination identity, verifies surviving copies, and expires only matching older files after confirming the new copy. An interrupted, disconnected or failed cleanup cannot turn a successful transfer into a duplicate retry. The optional API transport checks local upload records against remote parents, application metadata and checksums before sending older copies to Trash.

Manual, local scheduled and cloud backups share the capture path. A running supported server receives `save-off` and an acknowledged `save-all`; files are copied to staging while saving is coordinated. Saving is restored before ZIP compression and cloud upload. Folia, custom servers and proxies use a per-file fallback. Capture metadata distinguishes `offline`, `live-save` and `live-files` and carries consistency warnings for active mod/player files; the renderer does not promise a globally atomic live image.

Restore requires a stopped instance. Extraction is validated before replacing files, and the original directory remains recoverable. Retained backups can recreate a removed server's recorded identity. Busy lifecycle or mutation operations defer scheduled capture.

The default Drive transport is a user-selected folder synchronized by the official Google Drive for desktop application. Detection offers known candidates without inferring account identity. A single candidate can be connected directly; ambiguous or mirrored locations use the native folder picker. Unrecognized paths require a clear reminder that Google must already sync that folder. Ember opens Google's installed app or official setup page; Google handles sign-in.

Backups are copied into this destination with local integrity checks. A copied/sync-pending state deliberately differs from verified remote upload: the filesystem does not expose reliable Google cloud completion. Disconnect unlinks Ember without signing out of Google or deleting files. No Cloud project/client credentials are part of the normal UI.

A separate live test confirmed a 1,499-byte ZIP in Google Drive through an independent connector metadata read, matching both local MD5 and SHA-256. This external test observation is evidence for that sync, not a remote-completion signal available to the application's folder transport.

The existing direct Drive API transport is retained for compatibility and developer protocol tests. It uses Desktop OAuth with PKCE/state/loopback, safeStorage tokens and the `drive.file` scope. Its authenticated transport status is not inferred for desktop-folder copies.

Each server has persisted backup status and a due time. Automatic backup defaults to 60 minutes, accepts 5-43,200 minutes, and runs while Ember is open. Failed copies retain local snapshots for retry. Retention affects eligible Ember snapshots; destination copies are preserved. [TEST_RESULTS.md](TEST_RESULTS.md) distinguishes local-copy tests from real-account synchronization evidence.

## Main modules

| Area | Responsibility |
| --- | --- |
| `catalog/`, `install/` | Provider APIs, software, manifests and installation stages |
| `compatibility/` | JAR metadata, constraints, candidate/dependency graphs and transactions |
| `runtime/` | Managed Java, downloads, process/status, backups, validation and history |
| `files/` | Contained paths, bounded archives and safe copying |
| `cloud/` | Drive desktop folder integration and retained direct API transport |
| `service.ts` | Application orchestration, persistence, locking and schedules |
| `renderer/` | Real desktop UI, progress, errors and backup consistency notes |

Implementation evidence and limitations live in [TEST_RESULTS.md](TEST_RESULTS.md) and [KNOWN_ISSUES.md](KNOWN_ISSUES.md).
