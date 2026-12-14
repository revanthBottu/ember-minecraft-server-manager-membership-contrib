# Ember — Minecraft Server Manager

A Windows desktop app for creating and managing **Minecraft Java Edition servers, modpacks, mods and plugins**. Browse Modrinth and CurseForge, manage Java, run your servers, and schedule local or Google Drive backups from one place.

**[Download for Windows](https://github.com/schekuri4/ember-minecraft-server-manager/releases/latest)** · [Release notes](CHANGELOG.md) · [Report an issue](https://github.com/schekuri4/ember-minecraft-server-manager/issues)

![Ember Minecraft Server Manager home screen with server controls and Modrinth modpack discovery](docs/screenshots/home.png)

## Download and get started

Download **0.1.2** for **Windows x64**. The [live test matrix](docs/MODPACK_TESTS.md) lists the exact Modrinth and CurseForge releases that passed installation, startup, a console check, world saving and shutdown.

| Download | Use |
| --- | --- |
| [Ember Setup 0.1.2](https://github.com/schekuri4/ember-minecraft-server-manager/releases/download/v0.1.2/Ember-Setup-0.1.2-x64.exe) | Install Ember for your Windows user |
| [Ember Portable 0.1.2](https://github.com/schekuri4/ember-minecraft-server-manager/releases/download/v0.1.2/Ember-Portable-0.1.2-x64.exe) | Run directly and keep your settings between launches |

This is an early, unsigned release. Windows may show an unknown-publisher warning. The production executable and portable launcher have smoke-test evidence; the NSIS install/uninstall workflow has not yet been verified in an isolated Windows environment. See [test results](TEST_RESULTS.md).

1. Open Ember and choose **Create server** or **Discover Modpacks**.
2. Select the software or pack, Minecraft version and release. Ember downloads the required files and manages Java without changing your system Java or PATH.
3. Review any installation or compatibility messages. Read and explicitly accept the Minecraft EULA for that instance, then start the server. Velocity is a separate proxy and does not require Minecraft EULA acceptance.

Servers bind to `127.0.0.1` by default. LAN access requires deliberately changing the bind setting and configuring your firewall. Ember does not open router ports or change firewall rules.

## Features

- **Server software:** Vanilla, Paper, Purpur, Folia, Fabric, Forge, NeoForge, Quilt and Velocity, plus supported custom JAR and local imports.
- **Modpack and mod discovery:** Modrinth and CurseForge search, artwork, version/loader filters, releases, bookmarks and official server packs. Provider download restrictions remain enforced.
- **Server management:** start/stop/restart, console and logs, measured CPU/memory/status, files, settings, worlds, duplication, opt-in start-on-open and bounded crash recovery.
- **Mod and plugin changes:** actual JAR metadata/dependency checks, staged changes, pre-change backups and rollback. Supported Modrinth references can be exported as MRPACK files.
- **Backups while playing:** local snapshots and Google Drive for desktop integration, automatic schedules, restore and retained-backup recovery.
- **Desktop workspace:** dark/light themes, progress and diagnostics, persistent local data and encrypted catalog credentials.

## Delete or recover a server

1. Open **My Servers** and click **Delete** at the bottom left of a [server card](docs/screenshots/delete-server.png). You can also open the server and click **Delete server** in its header.
2. If prompted, stop the server or cancel its pending restart. Wait for saving to finish.
3. Type the exact server name in the [confirmation dialog](docs/screenshots/delete-confirmation.png) and choose **Delete server**. Ember makes and verifies a final local backup when server files are present. If that backup fails, deletion stops.

Earlier backups and Drive copies remain available. To recover a deleted server, open **Backups**, select the removed server in the filter, and restore a local snapshot. Ember reserves a free port and turns off automatic startup. Minecraft servers require EULA acceptance again before launch.

## Connect CurseForge

Modrinth works without an API key. To use CurseForge, enter **your own CurseForge API key** in **Settings > Connected catalogs**. Ember encrypts the saved key locally. **No CurseForge key is bundled with the source or downloads.**

Some provider files prohibit automated downloads or lack an authorized server release. Ember reports those restrictions instead of bypassing them.

## Google Drive backups

1. Install and sign in to the official [Google Drive for desktop app](https://support.google.com/drive/answer/10838124?hl=en).
2. In **Settings > Google Drive**, use **Connect Drive folder** for a single detected location, or **Choose folder** for an already-synchronized mirrored or account folder.
3. Set the automatic backup interval and save. It defaults to **60 minutes**, accepts **5–43,200 minutes**, and includes every server while Ember is open.

Ember keeps the **latest five verified Drive copies per server** in `Ember Backups/<server ID>/`. A new copy has to pass verification before an older one can be removed. Ember leaves unrelated files, modified ZIPs and older copies without a verifiable Ember record alone. If cleanup fails, the app shows a warning and retries after the next copy. Local backup retention is independent.

Google Drive for desktop handles synchronization. **Copied / sync pending** confirms the local handoff. Check Google's app for upload status. Choose a folder that Google Drive already syncs. No Google Cloud project, API key or OAuth JSON is needed.

**Disconnect** only unlinks Ember's destination; it does not sign you out of Google or delete backup files. An actual Drive sync has been independently verified with matching remote checksums; see [test evidence](TEST_RESULTS.md) for its scope.

## Backup and compatibility limits

Live backups keep players connected. Where supported, Ember coordinates world saving, copies files into staging and restores automatic saving before compression or transfer. Folia, custom servers and proxies use a per-file fallback with consistency notes. Active mod/plugin databases and player files may continue changing, so a live backup is not a guarantee that every file represents the same instant. Restoring or changing installed mods/configuration requires a stopped server.

Software and pack runtime checks cover specific recorded releases, not every mod combination. A successful installation is separate from runtime verification. Known pack conflicts, unsupported metadata and restricted downloads can prevent installation or launch; see [known issues](KNOWN_ISSUES.md). Mods, plugins and Java installers execute third-party code: use sources you trust. Other operating systems and architectures are unverified.

## Build from source

Use **Node.js 24+** on Windows. Packaged releases do not require Node.js.

```sh
git clone https://github.com/schekuri4/ember-minecraft-server-manager.git
cd ember-minecraft-server-manager
npm ci
npm run dev
```

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run test:e2e` for validation. Use `npm run package` to build Windows setup and portable artifacts. Development test profiles stay under `.local/`; `EMBER_DATA_DIR` selects a separate application profile.

See the [architecture](ARCHITECTURE.md), [roadmap](ROADMAP.md) and [test results](TEST_RESULTS.md). Report bugs through [GitHub Issues](https://github.com/schekuri4/ember-minecraft-server-manager/issues) with the Ember version, server software/pack release and relevant error text. Remove credentials and personal information from attached logs.

## License

Original Ember code is licensed under [MIT](LICENSE). Maven-derived compatibility code retains its [Apache 2.0 license and notices](docs/third-party/maven/README.txt). Downloaded server software, mods, plugins and artwork retain their respective licenses.

Ember is not an official Minecraft product and is not associated with Mojang or Microsoft.
