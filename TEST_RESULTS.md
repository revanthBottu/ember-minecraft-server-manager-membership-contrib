# Test evidence

## Modpack membership review on Windows x64, December 16, 2026

- The production build and **847 local Vitest tests** passed. The real clipboard test runs on hosted Windows only. All **9 Playwright Electron workflows** passed without retries.
- The original filter marked a CurseForge pack with a trailing slash in its override folder and a bundled mod as fully checked. The regression now verifies it cannot appear in exclusions. CurseForge tests used simulated responses.
- Tests covered disabling automatic checks during a request, restarting them, checking packs manually with the setting off, and refreshing an exhausted search after 24 hours. The Electron workflow verified the setting defaults to off and saves both ways.
- A live Modrinth search for Adrenaline on Fabric 1.21.1 inspected three packs. All three matched Sodium, survived reopening the index and were absent from the corresponding exclusions. No games were launched for this review.

## Modpack membership search on Windows x64, December 15, 2026

- Contribution check on the final snapshot version passed the production build and **845 Vitest checks**, with the hosted clipboard check skipped. The final full Electron run passed all nine workflows with one retry for the existing playit.gg switch test. The playit.gg and Drive folder tests also passed in an isolated rerun after intermittent failures in the first full run.
- The periodic snapshot refresh passed the production build, all **25 targeted Vitest checks**, and the Electron membership workflow. Timer tests verify recurring refresh and shutdown. A paused snapshot write and a simulated write failure both leave the previous results readable until publication succeeds.
- The production build passed. Vitest finished with **844 passing tests** in 48 files and skipped the hosted-only clipboard check. Membership tests cover provider scope, release-specific facets, result ranking, restricted archives, progress across restarts and a failed index snapshot write.
- The full Playwright run passed **8 of 9** workflows, including the new Includes, Excludes and related-modpack flow. The existing backup-deletion test hit a Windows `EPERM` renaming an isolated fixture directory during the suite. The test passed when run alone on both the original checkout and the updated build.
- An isolated live Modrinth check indexed 12 popular packs and found nine Sodium inclusions. Three of the 12 packs had fully identified contents, and the page produced zero verified Sodium exclusions. SQLite's query plan used the `(provider, mod_id, pack_id)` primary key for the inclusion lookup. CurseForge was exercised with simulated official responses and manifests.

## 0.3.1 live backups on Windows x64, December 14, 2026

- TypeScript, renderer build and Electron build passed. Local Vitest ran **839 passing tests** in 47 files and skipped the hosted-only clipboard check. All **8 Playwright Electron tests** passed, including display of the new local restore point after a Drive folder copy.
- Reproduced missed save confirmations in Vanilla 26.4. Ember now recognizes the server thread's system chat prefix for save replies. Tests reject player chat and stale replies. The first Vanilla 1.12.2 run encountered a changing region file after save confirmation. A bounded retry for region writes passed the repeat and the full matrix.
- `tests/live-backup-runtimes.ts` passed **5 of 5** backup and restore cases on Vanilla 26.4, 1.21.1 and 1.12.2, OptiSup [Server] on Fabric 1.21.1 and Folia 26.3. Each source stayed online while a restored copy started separately. Folia used the per-file fallback. Active files can still represent different instants.
- `tests/live-drive-rolling.ts` made five manual copies and a sixth on a real five-minute timer on Vanilla 1.21.1. All **244** status probes succeeded with the same process. The isolated folder held the latest five ZIPs, local retention held one, and the newest ZIP contained the sixth revision and world data. This run did not test remote Google synchronization.
- Regression coverage includes overlapping timers, failed and interrupted transfers, a changed ZIP, temporary locks, archive read/write errors, a full disk and recovery of automatic saves.
- The packaged app passed 53 checks and the portable executable passed 36. The playit.gg setup test verified the official download, browser handoff, reopening and cancellation without approving an account. The NSIS install and uninstall flow remains untested.

## 0.3.0 reusable playit.gg tunnels on Windows x64, December 14, 2026

- TypeScript, renderer build and Electron build passed. All **798 Vitest tests in 45 files** and **8 Playwright Electron tests** passed.
- The 40 playit.gg manager cases include concurrent reservations, quota exhaustion, older profile migration, aborted launches, stale agent replies, switching games, and importing and removing existing tunnels. Local TCP probes confirmed the old relay stays closed after handoff.
- The new Electron flow used a simulated linked account to select an address, reject a bad port, import a compatible tunnel and submit a launch. A separate test exercised the validated copy command and manual fallback with an in-memory clipboard.
- The hosted Windows workflow also runs `tests/clipboard-windows.test.ts` against the real system clipboard on its disposable runner. Local test runs skip this check to preserve the desktop clipboard.
- `node --import tsx tests/live-playit.ts` started two isolated Vanilla 1.21.1 instances across three clean runs. The same address worked after a port change and on the other server. All four relay status checks and four open-connection cutoff checks passed. This used real Minecraft processes with a simulated provider and agent.
- Live playit.gg reservation filled remaining free capacity and preserved existing addresses. The signed agent kept its existing game route. An external player joining a reassigned tunnel was not tested.
- The Windows x64 build passed 53 packaged and 36 portable checks. An isolated setup test verified the agent download, browser handoff, reopening and cancellation. The NSIS install and uninstall flow remains untested.

## 0.2.1 playit.gg setup fix on Windows x64, December 14, 2026

- The real signed playit.gg agent successfully registered using an existing browser-approved link. The packaged app displayed **Agent online** with no Minecraft servers started or shared. It remained online at a second check 65 seconds later.
- Live routing returned a shared endpoint list with an all-zero routing ID. A regression test accepts that response, rejects an unrelated nonzero routing ID and requires a real ID for the authenticated agent record.
- The local Minecraft 1.21.1 integration check used simulated provider and daemon responses. The agent stayed online before the first game launch, after disabling the only share and after stopping the game. All three Minecraft protocol checks, active connection cutoffs, address reuse after a port change, world saving and clean shutdowns passed.
- TypeScript, the production build, 782 Vitest tests, seven Playwright workflows, 53 packaged checks and a separate live browser claim and cancellation check passed. No external player join or new public game allocation was attempted.

## 0.2.0 playit.gg checks on Windows x64, December 14, 2026

- TypeScript, the production build, **776 Vitest tests across 45 files** and **seven Playwright desktop workflows** passed. Tests include opt-in defaults, credential encryption, canceled browser claims, two simultaneous servers, duplicate request recovery, a temporary outage, account limits, untrusted requests, address release and private restoration.
- `node scripts/smoke-playit.mjs` used the packaged Windows executable in an isolated profile. The real setup button downloaded the official [playitd 2.1.0 release](https://github.com/playit-cloud/playit-agent/releases/tag/v2.1.0), verified the pinned SHA-256 hash and requested a self-managed claim from playit.gg. The test intercepted the browser hand-off, checked the claim URL format without recording it, reopened it and canceled. No approval or key was retained.
- A separate Windows check verified the signed agent's Authenticode signature, cache repair after corruption, authenticated local API traffic, named-pipe status and child termination after normal and abrupt parent exit. The provider was simulated for that check.
- `node --import tsx tests/live-playit.ts` used a real, isolated Vanilla 1.21.1 server with a simulated playit.gg service and agent. Three Minecraft status checks succeeded through Ember's TCP relay. Turning sharing off left Minecraft reachable locally. Three open test connections closed on disable or stop. A port change and restart reused the same test address, with one allocation, a saved world and two clean exits. The test requires an existing runtime fixture and explicit test EULA consent.
- The packaged executable passed 53 checks and the actual portable launcher passed 36 checks. The Windows executables are unsigned. The NSIS installation and removal flow was not exercised.

**External verification remains open.** No account was approved, no public tunnel was allocated and no outside player joined during these checks. The provider's account exchange, tunnel allocation and release responses were simulated. The earlier modpack matrix was not rerun for this networking update.

## 0.1.2 live checks on Windows x64, December 14, 2026

The [modpack results](docs/MODPACK_TESTS.md) give the project, exact version, loader, Java version and outcome for each test. Runtime checks used isolated test instances with explicit consent for the Minecraft EULA.

- **101 distinct releases passed** across 156 projects and 188 attempts. There were 73 Modrinth and 28 CurseForge passes across 18 Minecraft versions. The 55 unresolved releases are listed separately. These runs took place during development, with targeted reruns of affected packs after fixes. They were not all repeated against the final portable binary.
- **730 Vitest checks across 42 files** and **six Playwright desktop workflows** passed on the final source. TypeScript and the production build passed. The tested workflows include deletion, failed installations, restoration after a rename, Drive settings, startup preferences, EULA controls and graceful shutdown.
- **53 packaged executable checks** passed, including six Drive copies across a restart, retention of the latest five and preservation of an unrelated file. The actual **portable launcher passed 36 checks**. The NSIS installer was built and hashed. Install and uninstall were not exercised on the host. Both Windows binaries are unsigned.
- `tests/live-verified-mods.ts` cloned a mixed-provider Fabric fixture. Adding CurseForge Waystones and Modrinth Lithium, disabling Lithium, and removing its disabled JAR passed with runtime validation. The harness checked that the source installation stayed unchanged.
- Seven generated ZIPs went through Ember into a dedicated folder on a real Google Drive for desktop account. A separate Drive listing first showed copies 1–5, then exactly 3–7. Each remote size and SHA-256 checksum matched. The test retained one local snapshot, checked the restored revision files and removed its test folder afterward.
- `tests/live-drive-rolling.ts` used an isolated local destination and a real Minecraft 1.21.1 server. Five manual Drive backups and one backup fired by the five-minute scheduler completed under the same Java process. All 262 status probes succeeded. The latest five ZIPs remained, with one local snapshot. The latest ZIP contained the expected revision and a nonempty world save. The server exited normally after the test.
- The remote check used small synthetic archives. The running-server check measured capture and rotation on the local filesystem. Google Drive for desktop controls the subsequent upload and remote availability. Direct API retention uses simulated Google HTTP responses in the tests.

### Repeat the live matrix

On an isolated Windows test machine, install the development dependencies. Review the [Minecraft EULA](https://www.minecraft.net/en-us/eula) before running any server. The harness requires an explicit acceptance record for isolated tests in `.local/consent/minecraft-eula.json`. See `tests/live-server-runtimes.ts` for the consent format. Provide a personal CurseForge key through the process environment for the CurseForge entries. Keep all credentials out of source control.

Run `node --import tsx tests/live-modpack-runs.ts --verified` from the repository root. This runs third-party Java code and can download many gigabytes. Only run packs you trust. The default is two concurrent tests. Set `EMBER_TEST_PACK_JOBS=1` to run serially or `EMBER_TEST_PACK_TARGET` to limit the number of successes. The harness writes private results in `.local/hundred/verified-runs.json` and skips previously attempted projects on resume. Move that file aside for a complete rerun. The release list contains public identifiers and measurements only.

## Earlier 0.1.1 checks

Recorded for v0.1.1 on 2026-12-13 on Windows x64. Test profiles, downloaded artifacts, raw reports and isolated worlds are excluded from version control and release packages. Installation, metadata checks, a running server and a restorable backup are tracked separately. The results below describe completed validation; the release-artifact section distinguishes the initial build from the publication rebuild.

## Source and desktop validation

The 0.1.1 source pass completed **572 tests in 37 files** with no failures (44 seconds). TypeScript, Vite and main/preload production builds passed. The Electron renderer passed **5 E2E workflows** (34.3 seconds), including credential-free Google Drive folder setup, a real ZIP copy through a native-picked isolated folder, adjustable backup preferences, restart persistence, unlinking without deleting copies, live-backup notes, opt-in automation, network address handling and repeated Quit during asynchronous shutdown. Dark/light and 1000px layouts were inspected.

Coverage includes real SQLite reopening; IPC validation; path/symlink/ZIP limits; checksum/download recovery; EULA and protocol readiness gates; independent actual subprocesses; configuration/world/backups; Fabric alternatives and nested metadata; Forge/NeoForge Maven ranges; staged mod transactions; rollback and recovery; shutdown races; native OAuth and credential storage; resumable uploads; and per-server scheduling. Simulated processes and Google HTTP responses are test fixtures, not claims of real Minecraft or authenticated Google execution.

Production dependency audit reports **zero vulnerabilities**. Build-only dependency findings are documented separately; the entire development tree is not claimed clean.

## Real Minecraft runtime matrix

The [runtime harness](tests/live-server-runtimes.ts) uses isolated clones and preserves source installations and worlds. Minecraft launches retain the required EULA gate.

These **20 distinct game-server scenarios, including six modpacks, passed** startup readiness, a real Minecraft status response, console commands, saved state, graceful shutdown, restart persistence and port release:

| Scenario | Minecraft / Java | Result |
| --- | --- | --- |
| Vanilla legacy | 1.12.2 / 8 | Passed |
| Vanilla modern | 1.21.1 / 21 | Passed |
| Vanilla current | 26.4 / 25 | Passed |
| Paper | 1.21.1 / 21 | Passed |
| Purpur | 1.21.1 / 21 | Passed |
| Folia | 26.3 / 25 | Passed; supported difficulty/seed persistence probe |
| Fabric | 1.21.1 / 21 | Passed |
| Forge legacy | 1.12.2 / 8 | Passed |
| Forge modern | 1.20.1 / 17 | Passed |
| NeoForge | 1.21.1 / 21 | Passed |
| Quilt | 1.20.1 / 17 | Passed |
| Mixed CurseForge + Modrinth Fabric | 1.21.1 / 21 | Passed |
| Mixed CurseForge + Modrinth Forge | 1.20.1 / 17 | Passed |
| Mixed CurseForge + Modrinth NeoForge | 1.21.1 / 21 | Passed |
| OptiSup server pack | 1.21.1 / 21 | Passed |
| Adrenaline | 1.21.1 / 25 | Passed; nested mod requirements selected Java 25 |
| Cobblemon Delta | 1.21.1 / 21 | Passed after fresh AppService installation |
| Prominence II: Hasturian Era | 1.20.1 / 17 | Passed; 375 installed mod records |
| FTB StoneBlock 3 | 1.18.2 / 17 | Passed; 227 installed mod records |
| SevTech: Ages 3.2.3 | 1.12.2 / 8 | Passed through normal AppService checks; original 259-JAR pack preserved |

Velocity 4.4.0 / Java 25 separately passed genuine proxy readiness, status, commands, clean stop/restart, application shutdown and port release. It does not prove backend player connectivity and does not use Minecraft EULA acceptance.

The harness records readiness logs, protocol responses, commands, process exits and persistence assertions in local JSON reports. Earlier failures remain in those reports. Legacy Vanilla uses supported `save-all` after its upstream flush failure; legacy Forge waits for protocol metadata to finish loading; Folia uses supported persistence commands. The earlier Cobblemon installation lacked the pack environment flag and is superseded by the freshly installed passing case. Failures are not silently relabeled.

## Real catalog/mod workflows and pack handling

`tests/live-catalog-mods.ts` passed **19 real provider checks** across Fabric, Forge and NeoForge: CurseForge Waystones with recursive Balm/Fabric API dependencies, Modrinth Lithium/FerriteCore, official source URLs/hashes, pre-change backups, blocked required-dependency removal/disable without mutation, toggles/removal/re-add, persistence and a deliberately injected late Store commit failure after file swapping. Rollback restored manifests, files, properties and a world canary. All three resulting mixed-provider servers subsequently passed the runtime matrix.

A real custom Waystones/Balm/Fabric API MRPACK export/import roundtrip preserved hashes and loader version. Full Cobblemon client export remains blocked by four override JARs without authorized export URLs; exact Modrinth hash lookup returned 404, so no replacement URLs were invented.

[The verified-mod transaction harness](tests/live-verified-mods.ts) separately passed **4 real transactions on an already verified Fabric server**: CurseForge Waystones add, Modrinth Lithium add, disable Lithium, and remove disabled Lithium. Each change launched its proposed mod set in a disposable world, reached genuine Minecraft readiness, exited cleanly and removed the validation clone. The original port was held during validation; original world/config hashes, pre-change ZIP bytes and provider hashes were checked. Five actual instance starts preserved a scoreboard marker; SQLite reopening passed. This covers Fabric's successful isolated-validation path, not every Forge/NeoForge validation permutation.

Live pack investigation fixed nested official server ZIP wrappers, exact-manifest API-label mismatches while retaining JAR checks, four incorrect MRPACK sizes verified against exact official metadata and all matching hashes, Fabric permissive descriptor strings/alternative dependency resolution, and Maven range semantics. Maven comparisons matched **37,980 oracle cases** using actual Forge-bundled Apache libraries; their LICENSE/NOTICE files ship with the app.

The tested Create: Astral archive remains blocked by absent Vinery. Better MC requires supplemental content (35 mod JARs among 51 downloads) and a hybrid-loader setup not supported by the current workflow. ATM10 retains duplicate/incompatible declarations. Provider-restricted files remain blocked. None of these is presented as ready or runtime-verified.

Managed Adoptium Java **8, 11, 16, 17, 21 and 25** passed real executable version probes. Actual LuckPerms, Chunky and ViaVersion JARs passed metadata inspection; that is not plugin-execution evidence.

## SevTech 0.1.1 regression

SevTech: Ages 3.2.3 (CurseForge project 268208, release 3569915, official server archive 3570046) exposed a legacy Forge inspection defect. Chisel’s original `mcmod.info` has raw description line breaks accepted by Forge’s Gson parser. The fix preserves its 4,310,011-byte JAR unchanged (SHA-256 `fb99eff1e1389d88054b1d28245e802becb815388c5bb1946fbbdb60a34c297d`).

Legacy inspection now reads bounded class annotations without executing Java, honors actual mod IDs/dependency precedence instead of unused example metadata, selects active legacy descriptors, follows Forge’s Scala/manifest/environment discovery rules and recognizes supported manifest-reachable core containers. Optional dependencies remain checked when present, repeated constraints are combined, and genuine missing requirements/duplicate declarations still block. Dynamic core-container behavior remains unknown; recognized conditional registration carries a runtime warning. The content-hash cache rechecks every JAR’s bytes before reusing parsed metadata.

Two SevTech installations passed read-only scans of **259 JARs / 269 metadata records each**, with zero blocking errors and 12 disclosed warnings. All original file hashes were unchanged. Cold scanning took 11.28 seconds and warm scanning 0.84 seconds on the test machine. Earlier mixed-provider Fabric, Forge and NeoForge installations also retained zero compatibility errors.

The separate upstream-only test passed real startup, protocol status, commands/save, restart persistence, clean exits and port release on Java 8 / 6 GB. Its scoreboard marker and world seed survived restart. This run does **not** claim AppService gate coverage and is recorded separately from the main runtime matrix.

The subsequent **normal AppService lifecycle also passed in an isolated clone** with all product compatibility and EULA gates enabled. First readiness took 188.7 seconds, restart readiness 146.2 seconds, and the full run 367.0 seconds. The saved scoreboard and seed survived; both processes exited with code 0 and released the test port. SQLite reopening retained the verified stopped test server. Both source directories (1,817 files each) and their stored server records matched the pre-test inventories exactly. All test JVMs stopped; this does not claim a player-login or extended gameplay soak test.

Completed installations can now retry metadata validation in place after provenance and launch-file checks. Tests prove that IDs, ports, worlds, configuration and EULA choices remain unchanged, that failures remain blocked, and that incomplete installations retain a separate-instance retry fallback. If that fallback returns a replacement instance, the UI opens it.

The initial packaged 0.1.1 application also repaired two existing failed SevTech entries through normal retry IPC. Both reached zero compatibility errors while retaining the EULA/runtime gates. All **3,634 original installation files**, instance identities, ports, directories and application settings were preserved. The retry created no replacement instance, launched no server and did not mark either installation runtime-verified.

## Google Drive and live backups

Automatic Drive backups include every server while a Google Drive for desktop folder is linked and Ember is open. Google’s official desktop client handles ordinary account sign-in and cloud synchronization; the normal setup requires no Google Cloud project, OAuth client credentials or service account. The interval defaults to 60 minutes and accepts 5–43,200 minutes. Running servers are captured without a backup-triggered stop/restart. Supported servers acknowledge save-off/save-all and have saving restored before ZIP compression/upload. Other server types use explicitly labeled live-file capture. Player/mod/plugin writes can still span different moments; the UI and backup records expose those limits.

Drive folder tests cover official client discovery, path/identity validation, protected server/data roots, symlinks, unavailable mounts, cancellation, changed files, checksum/readback validation, exact-copy deduplication, no-overwrite commits and cleanup. Service integration tests cover credential-free defaults, real ZIP copies, restart persistence, same-archive retry after disk errors, retained destination copies, unlinking, stale selection/configuration races and honest status. The app records **Copied / sync pending** after a verified local handoff; it does not infer a cloud upload or account identity from a folder.

The retained optional API backend has mocked Google protocol tests plus a real loopback OAuth callback. They cover PKCE/state, cancellation/timeout, account changes, expired/revoked refresh tokens, quota/rate limits, resumable recovery, remote size/MD5 verification and credential confidentiality. Scheduler integration covers every-server timing, interval changes, same-archive retries, ongoing transfers, local retention and SQLite recovery. API OAuth authentication itself was not live-tested and is not required by the normal desktop-folder setup.

**Four genuine live-backup/restore scenarios passed** in the [live backup harness](tests/live-backup-runtimes.ts): Vanilla 1.21.1, Vanilla 1.12.2, OptiSup and Folia. Each original server kept the same PID throughout capture, issued no backup-triggered stop/restart, and remained reachable: **145 protocol probes, zero errors**. A separate restored clone started with its saved scoreboard or difficulty/seed intact. Folia is labeled `live-files`; legacy Vanilla warns that its ordinary save-all does not guarantee drained asynchronous writes. Source installations were preserved and all test ports were released. The original legacy race remains recorded; its corrected rerun retried two changing-file captures successfully.

**An actual Google Drive cloud copy was independently verified.** The [Drive folder harness](tests/live-drive-folder.ts) handed a generated 1,499-byte ZIP to the official Google Drive for desktop client, verified SHA-256 readback, preserved an identical existing copy and validated the persisted folder identity. An independent Google Drive metadata read then found that exact cloud file and returned the same size, MD5 and SHA-256. This proves that test file reached Drive; the app continues to report ordinary future copies as sync pending because Google’s client owns cloud completion.

The initial packaged application also connected through its normal `drive.desktop.connect` IPC and automatically produced full backups of **two stopped servers**. Both reached Google Drive: independently fetched cloud metadata matched freshly computed local ZIP MD5/SHA-256, saved copy hashes and exact byte counts. Existing server records and backup settings were preserved. These two stopped-server captures supplement the four live-server backup cases above.

## Convenience controls

Per-server automatic startup and crash recovery are opt-in. Crash recovery uses 10/30/60-second delays, pauses after three attempts in ten minutes, and requires manual intervention after a persistent crash loop. Manual Stop and application shutdown cancel pending automatic starts; EULA/install gates remain enforced. The startup option is staggered across servers and is not Windows system autostart. Automation preferences save separately from RAM/gameplay settings.

The connection panel reflects the actual bind address. Loopback is marked local-only, wildcard binding exposes copyable LAN addresses with the server port, and a specific IPv4/IPv6 bind is displayed accurately. No firewall/router/network settings are changed automatically. Unit/E2E checks exercise the address variants and preference persistence without implicitly accepting an EULA.

Automation includes 13 deterministic scheduling/cancellation regressions and two real protocol-speaking subprocess tests. The latter wait for the actual ten-second retry, verify a different process ID and successful status response after an unexpected exit, then prove that manual Stop and shutdown prevent later starts. These are explicitly simulated servers; they are not added to the Minecraft runtime count.

## Release artifacts

The **public 0.1.1 builds** completed for Windows NSIS and portable distribution. The production executable passed **50 smoke checks**, including real catalog discovery, sandbox/isolation, SQLite, Windows-encrypted dummy optional API configuration, credential-free normal Drive UI, rejection of an unpicked destination, actual native-picker grants, a real ZIP copy with SHA-256 readback, honest sync-pending status, restart persistence, no renderer-secret disclosure, Maven notices, and byte-for-byte agreement with that build's compiled output. Six packaged regression checks also prove legacy raw-control/annotation parsing, in-place retry, unchanged fixture files, retained EULA/runtime gates and persisted recovery. The actual portable bootstrap passed **36 checks** across two clean launches/exits: matching production payload, credential-free default Drive mode, persisted backup preferences, zero remaining test Electron processes, empty extraction directories and unchanged executable bytes.

No test data or API key is bundled. NSIS and portable artifacts are unsigned; the NSIS wizard has not been installed/uninstalled on the test host. The portable application also reopened an existing profile successfully and retained its verified Drive copy records.

The publication rebuild includes the MIT license, repository metadata and public provider contact. Fresh checks passed: **50/50 packaged** and **36/36 portable**, with the same production output verified against the current source build. Source, packaged payloads and executables were checked for credentials; no API key or credential file is included. Both executables are available in the [v0.1.1 release](https://github.com/schekuri4/ember-minecraft-server-manager/releases/tag/v0.1.1), alongside `SHA256SUMS.txt`. The reusable checks are [packaged smoke](scripts/smoke-packaged.mjs), [legacy retry smoke](scripts/smoke-legacy-retry.mjs) and [portable smoke](scripts/smoke-portable.mjs).



| Release asset | Bytes | SHA-256 |
| --- | ---: | --- |
| `Ember-Setup-0.1.1-x64.exe` | 137,428,548 | `c470cabfb0c7f5eda5cc3a7ee8551630d3f53dded6895120d789e6ad21da3d7c` |
| `Ember-Portable-0.1.1-x64.exe` | 118,709,446 | `fdc7600508b657eb2b3b24a22296cf86de2ec054d97e67b9a9b0b6c2c3919d23` |

## Reproduce

Use Node.js 24 on Windows x64:

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run package
node scripts/smoke-packaged.mjs
node scripts/smoke-portable.mjs
```

Long-running gameplay, authenticated player connections and production certification are outside the completed evidence. See [KNOWN_ISSUES.md](KNOWN_ISSUES.md) for the remaining limits.
