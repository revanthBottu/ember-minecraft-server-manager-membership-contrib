# Known issues and limits

Ember has working desktop, installation and management workflows with real runtime evidence. That evidence applies to the recorded releases and scenarios, not every Minecraft/mod combination. [TEST_RESULTS.md](TEST_RESULTS.md) is the definitive record of test results and artifacts.

## Release and account setup

- Review the [live modpack results](docs/MODPACK_TESTS.md) for tested versions and unresolved releases. These checks cover dedicated server startup and shutdown. They do not test a player joining with a matching client.
- The five-copy limit covers each server's verified Ember backups in the connected location. Missing records, changed files or a failed cleanup can leave additional ZIPs. Local recovery snapshots and backups in a previously connected folder are independent.
- The unpacked executable and actual portable bootstrap have smoke-test evidence. NSIS is built but has not been installed/uninstalled on the host. Artifacts are unsigned; publisher signing, isolated installer testing and broader soak tests remain release work.
- The normal Google Drive flow uses the official Drive for desktop app and an already-synchronized folder. No Cloud credentials are required. A real 1,499-byte test ZIP reached Google Drive with independently matching MD5 and SHA-256 checksums. Ordinary backup status remains **Copied / sync pending**: local copy verification cannot confirm Google's eventual upload. Check Drive's sync status. Authentication, paused sync, quota, offline state and account restrictions are controlled by Google's app. [TEST_RESULTS.md](TEST_RESULTS.md) records the precise evidence and limits.
- CurseForge features require a valid API key configured at runtime; releases do not bundle one. Dependency audit status belongs in the test evidence and may change with upstream releases.

## Provider and pack limits

- playit.gg needs one browser approval, an available agent slot and sufficient tunnel allocations. Ember targets four free ports. Other allocations can reduce available capacity. If playit.gg restricts visibility across agents, the provider may reject a reservation. The public port is provider-assigned. Extra mod ports, voice chat and Bedrock UDP need their own network configuration.
- **Tunnel ready** means the verified local agent has loaded the game’s route. A remote player join with a linked account has not been tested. An existing playit installation is independent of Ember and can still expose any ports you previously configured there.

| Pack or restriction | Current result |
| --- | --- |
| Create: Astral v2.1.5b | The official server archive lacks required Vinery 1.1.4. Fabric parser, alternative-version, alias and environment false positives were corrected; the remaining missing dependency is not suppressed. |
| Better MC archive tested | Requires 35 supplemental mods and hybrid-loader content. It is not a self-contained compatible server installation; automated readiness remains blocked. |
| All the Mods 10 8.7 | Declared duplicate IDs/incompatibilities remain blocked. No unchecked substitutions or blanket conflict suppression are applied. |
| Restricted provider files | A missing authorized download URL remains a blocked download. Ember does not bypass provider restrictions or run provider shell/bootstrap scripts. |

Fabric imported packs preserve client artifacts when the loader needs them as environment evidence; their client code is excluded from the server dependency selection. Standalone client-only additions remain rejected. Unknown metadata and unsupported constraints produce warnings. Bounded metadata resolution and runtime validation cannot guarantee every historical mod combination.

Legacy Forge inspection follows tested 1.12 discovery rules and reads actual class annotations. It can recognize simple constant core-container declarations without executing Java, but arbitrary computed registration, custom inheritance, external manifest overrides and unsupported bytecode remain outside that static analysis. Candidate core containers retain a runtime warning. The SevTech regression and original-file preservation evidence are recorded in [TEST_RESULTS.md](TEST_RESULTS.md).

MRPACK export uses authorized Modrinth references and preserved original client-only entries. Local/CurseForge JARs are not silently redistributed, and arbitrary client overrides are not reconstructed. Full Cobblemon Delta export remains blocked by bundled override JARs without authorized export URLs; a custom Waystones/Balm/Fabric API roundtrip has evidence. In-place whole-pack upgrades, CurseForge manifest export, optional-dependency suggestions and arbitrary configuration conflict analysis remain incomplete.

## Live backup limits

Backups do not intentionally stop running servers. Supported servers coordinate world saving, stage a copy, then restore automatic saving before compression/upload. Folia/custom/proxy fallback captures files individually and reports its limits. Active mod/plugin databases, player files or other changing files may not form one atomic point-in-time image; inspect each backup's consistency notes.

Schedulers run only while Ember is open. Other operations can delay backups. If a transfer fails, Ember keeps the local snapshot for retry. Google Drive for desktop must sync the selected folder for cloud protection. The Drive folder keeps the latest five verified copies per server, independently of local retention. Cleanup may be deferred if Ember cannot verify an older copy. Stop the server before restoring, switching worlds or changing mods and configuration.

## Startup and recovery scope

Start-on-open and crash restart are opt-in per server. They are app conveniences, not a Windows background service: Ember must be open, the server installed and its required EULA accepted. Recovery pauses after three attempts in ten minutes; inspect logs before manually starting again. Manual stops and app shutdown cancel pending attempts. LAN addresses describe configured interfaces, not a guarantee of firewall/router reachability.

## Platform and feature scope

- Windows x64 is the tested packaging/managed-Java target. Other operating systems and architectures are unverified.
- No dedicated Spigot BuildTools, Pufferfish, BungeeCord/Waterfall, Bedrock, Geyser/Floodgate or tunnel setup. Bukkit-compatible plugins use Paper/Purpur/Folia; Folia requires declared plugin support. NeoForge's separate 1.20.1 artifact is unsupported.
- CPU/process memory and status player counts use actual measurements. TPS/MSPT/JVM internals require additional instrumentation. Player management uses server commands.
- Restart schedules, advanced Java executable overrides, managed cache cleanup, merged provider search and richer mod-version comparisons remain future work.
- Imports use executable JARs rather than arbitrary launcher scripts. Disposable validation isolates normal world/player data but cannot sandbox third-party code from the current user's filesystem/network permissions.
