# Catalog and installation services

`Catalog` (`../catalog/index.ts`) implements `CatalogService`. Its constructor receives a key getter; credentials stay in the main process. Search, project, version lists, exact releases, dependency metadata and CurseForge server-pack IDs are normalized to the shared types. A missing official download URL is a distribution restriction, never an invitation to reconstruct a CDN URL.

`Installer` implements `InstallerService` and receives `InstallContext`. `SoftwareInstaller` handles official distribution metadata and Java installer processes. `versions(kind)` returns game versions (proxy software versions for Velocity); `versions(kind, minecraftVersion)` returns loader/build versions. Vanilla returns released Minecraft versions.

Installation stages in a validated `.ember-install-{serverId}` sibling of the destination. This keeps the final rename on the same volume even when storage is on another drive. Existing nonempty destination directories are never overwritten. Failure retains staging evidence; a retry may replace its own staging directory. Success writes `.ember-install.json` and `.ember-mods.json`, then leaves runtime verification to the application service. Minecraft installations preserve the explicit EULA gate. Velocity is a separate GPL proxy: it starts stopped/unverified without creating or accepting a Minecraft EULA. Official installer subprocesses use a scrubbed environment and are registered for application shutdown cleanup.

Supported automatic software: Vanilla, Paper, Purpur, Folia, Fabric, Forge (including 1.12.2), NeoForge, Quilt, Velocity, and explicitly selected custom JARs. NeoForge's separate 1.20.1 legacy artifact is not implemented. Fabric/Quilt/Forge/NeoForge installers run as Java subprocesses; provider-supplied shell scripts never run. Modpack configuration may contain scripts used by mods, which remain third-party executable content.

MRPACK paths, hashes, component versions and file environment fields are validated. Shared overrides apply before server overrides; client overrides do not apply. The validated original index is saved in generated `.ember-client-index.json` for matching client exports, including hashes/approved URLs for client-only artifacts that were never downloaded to the server. All `.ember*` paths are reserved, case-insensitively, including within overrides. For CurseForge, the exact client manifest supplies Minecraft/loader versions and the author's official server archive takes priority. Single-ZIP wrappers accompanied only by readme/license text are safely unwrapped with depth and aggregate-size bounds. If the archive contains no bundled mods, files are resolved through the authorized manifest API; unsupported custom bootstrap scripts are not executed. Exact authored file IDs can warn about incomplete API game-version labels, while actual JAR constraints still block incompatible installations. JAR compatibility scanning occurs in the application service after installation. Fabric packs preserve original client artifacts so the loader's environment and candidate-selection semantics can apply. Installing files is not a runtime-success claim.

Official API requests identify the application version and the public [Ember repository](https://github.com/schekuri4/ember-minecraft-server-manager). Forks can set `EMBER_CONTACT_URL` to their own HTTPS publisher contact/homepage.

## Live evidence — 2026-12-13

The explicit harness `tests/install-live.ts` uses real HTTPS downloads, checksums, managed Java, archive extraction and official loader installers. It does not accept the EULA or start a Minecraft server. Evidence is preserved under `.local/install-live/`.

| Installation | File/loader result |
| --- | --- |
| Vanilla 1.21.1 / Java 21 | Passed |
| Paper 1.21.1 | Passed |
| Purpur 1.21.1 | Passed |
| Folia 26.3 build 31 / Java 25 | Passed |
| Velocity 4.4.0 build 1 / Java 25 | Passed; real proxy lifecycle verified separately below |
| Fabric 1.21.1 | Passed |
| Forge 1.20.1 | Passed |
| NeoForge 1.21.1 | Passed |
| Quilt 1.20.1 | Passed |
| Vanilla 1.12.2 / Java 8 | Passed |
| Forge 1.12.2 / Java 8 | Passed |
| Vanilla 26.4 / Java 25 | Passed |
| Modrinth Cobblemon Delta 4.7.0 | Installed; metadata scan has zero errors after disabling client-only Bobby, three warnings |
| CurseForge OptiSup [Server] 2_1.21.1_fabric | Installed; 12 mods, zero metadata errors, three warnings |
| CurseForge All the Mods 10 8.7 official server pack | Installed; 472 mods; metadata reports genuine duplicate/conflicting requirements and blocks readiness |
| CurseForge Prominence II Hasturian Era v4.1.12 | Fresh AppService installation passed; 375 mods, zero compatibility errors, EULA gate verified |
| CurseForge FTB StoneBlock 3 1.11.7 | Fresh AppService installation passed; 227 scanned mods, zero compatibility errors, EULA gate verified |
| Modrinth Better MC Forge BMC4 v59 | Files installed; blocked by genuinely missing authored downloads and unverified hybrid-loader support |

Some CF pack selections correctly failed because the pack or a required mod restricted third-party downloads. These were not bypassed. A small Fabric launcher exposed an invalid file-size heuristic during testing; validation was changed to accept legitimate manifest-only ZIP/JAR launchers.

Unit/integration coverage includes `tests/catalog.test.ts`, `tests/install-manifests.test.ts`, `tests/install-transaction.test.ts`, `tests/install-archives.test.ts`, `tests/install-mrpack-recovery.test.ts`, and `tests/install-velocity.test.ts`, including bounded Windows rename-lock recovery, permanent-failure staging preservation, safe wrapper extraction, and exact-provider/hash validation before reconciling an incorrect MRPACK file size. `tests/install-scan.ts` records actual installed JAR metadata issues separately from file installation results.

`tests/service-live.ts` also completed eight real application-service checks: Vanilla/Fabric/OptiSup/Cobblemon installation, post-install client filtering, explicit EULA gating, Waystones → Balm → Fabric API transitive dependency installation, pre-modification backups, blocked dependency removal without manifest changes, safe disable/enable/removal, and persistence after shutdown/reopen. Its JSON evidence is `.local/install-live/service-live-results.json`. No Minecraft EULA was accepted and no server startup success is claimed.

`tests/export-live.ts` verified a real custom Fabric Waystones/Balm/Fabric API MRPACK export/import roundtrip: exact hashes and loader version were retained, and the imported instance remained awaiting EULA. Full Cobblemon Delta export is correctly blocked: its archive bundles four override JARs (Delta, Bobby, Regions Unexplored, Joy of Painting) with no indexed distribution URLs. Exact SHA1 queries to Modrinth returned 404 for all four; Ember must not substitute other versions or fabricate URLs. The 28 original client-only index references are preserved, but that alone does not make the full pack exportable. Evidence is `.local/install-live/export-live-results.json` and `override-hash-lookup.json`.

`tests/velocity-live.ts` verified the actual Velocity 4.4.0 proxy using managed Java 25.0.5.1: localhost binding, startup marker plus protocol status, console command, graceful stop/exit 0, released port, restart, application shutdown while running, and persisted stopped state. EULA acceptance remained false and no Minecraft game server started. Evidence is `.local/install-live/velocity-live-results.json`. The live run caught inherited sample forced-host mappings in a partial configuration; generated configs now explicitly clear those mappings and set the forwarding-secret filename. A default backend points only to another localhost port, never back to the proxy itself. Connecting players to an actual backend was not tested.

`tests/live-catalog-mods.ts` completed 19 real AppService checks in an isolated `.local/live-catalog-mods` database. CurseForge Waystones installed Balm on Fabric 1.21.1, Forge 1.20.1, and NeoForge 1.21.1; the Fabric dependency graph also installed Fabric API. Modrinth Lithium (Fabric) and FerriteCore (Forge/NeoForge) were added to those same instances. Official file hashes and source URLs were verified, required-dependency removal/disable was blocked, both providers' disable/enable/remove/re-add paths passed, and pre-change ZIP backups preserved a test world canary. An explicitly injected persistence failure after the actual directory swap restored all prior files and metadata. Application restart retained those records and recovered the transaction journal. Evidence is `.local/live-catalog-mods/results.json` and timestamped history files. All Minecraft instances remain awaiting EULA and runtime-unverified; NeoForge's unknown environment/language-loader/prerelease constraints remain visible warnings, with zero metadata errors. Run without arguments for the full matrix, with a loader name for one platform, or `--discover` to inspect current authorized provider releases.

`tests/live-pack-regressions.ts` records the fresh Prominence and StoneBlock results in `.local/pack-regressions/results.json`. Both source instances remain awaiting EULA with runtime verification false; their `.ember-live-server.json` markers support separate isolated runtime testing. Prominence uses the author's twice-wrapped official server archive without requesting restricted client-only files. StoneBlock's exact Harvest JAR declares Minecraft `[1.18.1,1.19)` despite an API label listing only 1.18.1. Maven qualifier semantics correctly accept its PolyLib build version. The new Maven comparator matched 18,990 metadata-only oracle cases each against actual Forge-bundled Maven 3.6.3 and 3.8.5; a legacy/current disagreement stays unverified when the exact library dialect is unknown. Evidence is `.local/pack-investigation/maven-oracle-results-*.json`.

Better MC v59's authored `config/missing_mods_checker.json` lists 51 additional downloads, including 35 mod files absent from both the MRPACK index and override JARs. Four missing core files are explicitly pinned there: Temporal API, FLIB, Sinytra Connector, and Twilight Forest. Their exact CurseForge API releases currently permit downloads, but Ember does not execute this pack's interactive bootstrap or silently treat Connector Extras as Connector. Additional tested hybrid-loader handling would be required after resolving the authored files. Structory/PacketFixer's optional NeoForge declarations and Maven range interpretation were corrected independently; genuine missing bridge/dependency errors remain. Read-only archive, JAR, API and bytecode evidence is under `.local/pack-investigation/better-mc-*.json` and `missingmods-bytecode.txt`.

## Official references

- [Modrinth API](https://docs.modrinth.com/api/)
- [MRPACK format](https://support.modrinth.com/en/articles/8802351-modrinth-modpack-format-mrpack)
- [CurseForge API](https://docs.curseforge.com/rest-api/)
- [PaperMC downloads service](https://docs.papermc.io/misc/downloads-service/)
- [Velocity setup and Java requirements](https://docs.papermc.io/velocity/getting-started/)
- [Velocity configuration](https://docs.papermc.io/velocity/configuration/)
- [Fabric server installation](https://fabricmc.net/use/server/)
- [Quilt server installation](https://quiltmc.org/en/install/server/)
- [NeoForge server installation](https://docs.neoforged.net/user/docs/server/)
