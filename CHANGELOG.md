# Changelog

## 0.3.1 - 2026-12-14

- Recognize Minecraft 26.4 save confirmations and retry brief file locks or changing region files on older worlds. Restore automatic saving before compressing or copying a live backup.
- Stream verification of ZIP contents to reduce disk use. Discard incomplete output after read errors or a full disk.
- Share one snapshot when local and Drive schedules coincide. Recheck interrupted transfers and keep local copies available for retry.
- Simplify backup controls, refresh the local restore list when Drive finishes and show when a copy still needs to sync.

## 0.3.0 - 2026-12-14

- Choose a specific available playit.gg address, automatic selection or private play at startup. Edit the local game port in the same dialog.
- Reserve up to four free ports across the account. See which server is using each tunnel. Stop or unshare a game to reuse its address, including after deleting the server.
- Keep existing Ember addresses during upgrades. Add compatible tunnels from the same agent with **Use in Ember** and remove those imported addresses locally.
- Copy Minecraft addresses from server cards, Overview, tunnel lists and connection settings. Ember verifies each clipboard write and offers manual copying when Windows cannot complete it.

## 0.2.1 - 2026-12-14

- Fixed playit.gg setup getting stuck on **Agent is offline**. Ember connects the agent immediately after browser approval and on subsequent launches, even without a running game.
- Accepted shared routing endpoints with an unspecified ID while keeping agent identity and game routing checks in place.
- Added live agent connection status to Settings. Stopping the last shared server shuts off its public traffic and leaves the agent available for the next start.

## 0.2.0 - 2026-12-14

- Set up the official playit.gg agent in Settings, approve it in your browser and choose which Minecraft servers to make public. New servers can opt in automatically.
- Copy the join address from Overview. Stop sharing immediately, reuse a reserved address after a port change or release it to free an allocation.
- Keep other services private. Ember limits the agent to selected Minecraft Java TCP connections, verifies the signed binary against its pinned hash and protects the agent key with Windows encryption.
- Added local tests for connection cutoff, concurrent servers, startup and shutdown, account errors, duplicate requests and reserved addresses. See [test results](TEST_RESULTS.md) for the limits of live testing.

## 0.1.2 - 2026-12-14

- Added **Delete** to server cards and **Delete server** to the server header. The dialog can stop a running server, checks the exact name and protects the last local backup. Archived servers can be restored from Backups.
- Google Drive keeps five verified Ember copies for each server. Cleanup runs after a successful copy, checks ownership and integrity, and leaves other files and local recovery snapshots alone.
- Improved Forge and NeoForge version checks, legacy metadata parsing, Fabric loader libraries and Java selection, and Quilt dependency selection. Added safe handling for Windows ZIP paths in modpacks.
- Added diagnostics for early startup exits and incompatible Java or client code. Graceful Minecraft shutdown allows two minutes for world saves and reports progress after 45 seconds.
- Added [live modpack results](docs/MODPACK_TESTS.md) and repeatable tests for the release matrix and online backup rotation.

## 0.1.1 - 2026-12-13

- Published Ember as an MIT-licensed Minecraft server manager with Windows installer and portable downloads, setup documentation, Windows CI, and a public provider contact. No catalog credentials or game files are bundled.
- Corrected legacy Forge metadata parsing implicated in SevTech installation failures. Mod identities and compatibility requirements now follow actual class annotations and Forge metadata precedence instead of stale display fields; malformed or genuinely incompatible content remains blocked.
- Retry now rechecks completed installations in place, preserving server identity, files, world data, configuration and EULA state without reinstalling or starting the server. Incomplete installations retain the separate-instance reinstall fallback.
- When a fallback retry creates a replacement server, the desktop view opens that returned instance. Same-instance revalidation keeps the current selection.

## 0.1.0 - 2026-12-13

- Created the Windows desktop app, original visual identity, installer and portable packaging, with eight navigation sections and dark/light themes.
- Added real Modrinth/CurseForge catalogs, software/modpack installation, managed Java, encrypted credentials and durable local persistence.
- Added actual JAR metadata inspection, Fabric candidate/alias/environment handling, Maven-compatible Forge/NeoForge version checks and mod-aware Java selection.
- Added transactional mod/plugin changes, recovery journals, pre-change backups and disposable validation worlds.
- Added opt-in start-on-open and crash restart with bounded retries, pending-attempt cancellation and preserved EULA/manual-stop rules. Connection addresses now reflect actual loopback, wildcard or specific IPv6 binds.
- Added console/process controls, measured status, configuration, files/worlds, archived-server recovery and authorized MRPACK export.
- Added backups while servers remain running: coordinated world saving where supported, staged capture, saving restored before compression/upload, and visible per-file fallback consistency notes.
- Added Google Drive for desktop folder integration without Cloud credentials: open Google's app, connect a detected or selected sync location, schedule per-server backups and show copied/sync-pending status. Disconnect only unlinks Ember. The direct API transport remains available for compatibility and developer protocol tests.
- Verified actual Drive for desktop synchronization with a 1,499-byte test ZIP and independent remote MD5/SHA-256 matches. Ordinary backups retain copied/sync-pending status because the app does not independently confirm their cloud arrival.
- Expanded real software and modpack runtime testing, including Prominence and separate Velocity proxy validation. Minecraft instances retain an explicit EULA gate. Confirmed provider restrictions and pack defects remain blocked.
- Hardened shutdown, concurrent lifecycle/port operations, archive handling, download verification and encrypted-credential boundaries.
- Added Electron/packaged/portable smoke tests and reviewed responsive screenshots. Artifacts remain unsigned; actual NSIS installation is not claimed.

See [TEST_RESULTS.md](TEST_RESULTS.md) for exact validation results and [KNOWN_ISSUES.md](KNOWN_ISSUES.md) for remaining limits.
