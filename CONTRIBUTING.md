# Contributing to Ember

Ember is a Windows x64 Minecraft server manager. Use Node.js 24 or later.

```sh
npm ci
npm run dev
```

Before submitting a pull request, run `npm run build` and `npm test`. Renderer changes should also pass `npm run test:e2e` on Windows after building. Live Minecraft tests require your own explicit EULA acceptance and isolated test instances; ordinary automated tests do not require provider credentials or accept the Minecraft EULA for you.

Use [GitHub issues](https://github.com/schekuri4/ember-minecraft-server-manager/issues) for reproducible bugs and feature requests. Include the Ember version, Windows version, Minecraft/loader versions, provider and exact modpack release, steps to reproduce, and relevant redacted log lines. Never upload API keys, OAuth credentials, private addresses, player information, worlds or full application profiles. Avoid attaching third-party mod JARs.

Preserve existing worlds and settings, explicit EULA gates, official provider download restrictions, archive/path validation, and the distinction between installed and runtime-verified servers. Test failure and rollback paths for changes that can modify server data. Keep development data in the ignored `.local/` directory.

The project license is [MIT](LICENSE). Contributions must be compatible with it, and third-party notices must remain intact. See [architecture](ARCHITECTURE.md) and [known issues](KNOWN_ISSUES.md) for implementation details and current scope.
