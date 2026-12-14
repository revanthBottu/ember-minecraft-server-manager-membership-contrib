# Changelog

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
