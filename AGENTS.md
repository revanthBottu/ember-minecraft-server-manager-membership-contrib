# Ember development conventions

This repository implements Ember, a Windows Minecraft server manager.
Subagents and parallel work are authorized. Coordinate ownership.

- Stack: Electron, React/TypeScript, Vite, Tailwind, SQLite via sql.js, Vitest, Playwright.
- Shared contract: `src/shared/types.ts`, backend contracts: `src/main/contracts.ts`.
- Root owns shared contracts, persistence, IPC, compatibility/transactions, integration and docs.
- Installation agent owns `src/main/catalog/`, `src/main/install/`, related tests.
- Runtime agent owns `src/main/runtime/`, `src/main/files/`, related tests.
- Frontend agent owns `src/renderer/`, assets and renderer tests.
- Do not edit another agent's files without coordination. Add tests for critical behavior.
- No credential literals in source, tests, documentation, logs or packaged resources.
- Only official provider URLs; no bypass of restricted downloads. Never run provider shell scripts.
- Bind servers to 127.0.0.1 by default. Require explicit EULA acceptance before Minecraft/custom server launch; Velocity is a separate proxy and must not receive Minecraft EULA acceptance.
- Treat stopped/unverified installations differently from runtime-verified installations.
- Archive paths, symlinks and IPC inputs must be validated. Protect existing world data.
- Record concrete test results and limitations. No fake data or success claims in production UI.
- Keep all development/test data under `.local/`; never modify system Java or PATH.
