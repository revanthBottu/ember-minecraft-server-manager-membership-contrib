# Third-party notices

Ember's original code and artwork are licensed under the [MIT License](LICENSE).
Dependencies and adapted third-party code retain their respective licenses.

- `src/main/compatibility/maven-version.ts` adapts Apache Maven's version comparison and range implementation under Apache License 2.0. The original licenses, notices, source URLs and checksums are preserved in [docs/third-party/maven](docs/third-party/maven/README.txt) and included in the application.
- Electron and Chromium notices accompany the Windows application. Other npm dependencies retain their license files in the distributed packages; `package-lock.json` records the dependency versions and license metadata.
- Optional internet sharing downloads the signed Windows x64 [playit.gg agent](https://github.com/playit-cloud/playit-agent/releases/tag/v2.1.0) from its official release when you choose setup. The agent is distributed by its publisher separately from Ember. The [playit.gg service](https://playit.gg/) and its account terms are independent of Ember.
- Minecraft, server software, Java runtimes, mods and modpacks are downloaded separately from their official providers. They are not included in the repository or installer and remain subject to their own licenses and terms. Ember's MIT License does not grant redistribution rights to those downloads.

Ember is not an official Minecraft product and is not approved by or associated with Mojang or Microsoft. Other product names and trademarks belong to their respective owners.
