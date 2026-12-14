# Live modpack checks

On December 14, 2026, **101 distinct modpacks** passed on Windows x64 with Ember during development of version 0.1.2. These include 73 from Modrinth and 28 from CurseForge. The run covered 156 distinct projects in 188 attempts. Retrying a project after a fix never increases the project count. The tables show a successful run where available and the last unsuccessful attempt otherwise.

## What a pass means

The passing set covers 18 Minecraft versions, with 77 Fabric, 19 Forge, 4 NeoForge and 1 Quilt releases. Thirty-two packs had at least 50 enabled server or universal mods. The tests ran during development, with affected releases retried after fixes. The final Windows builds received separate [desktop checks](../TEST_RESULTS.md).

Each release went through the actual catalog installation and compatibility checks into a separate test directory. Ember managed the Java runtime. Every passing launch had at least one enabled server or universal mod, an isolated test EULA acceptance, a loopback bind and online authentication enabled. The tests used a fresh world, reduced view and simulation distances of 4, and three active JVM processors.

We required the startup completion message, Ember runtime verification, a second Minecraft status request returning protocol and player count, a response to the `list` command, normal shutdown with exit code zero, a nonempty world save and release of the port. A failed download, metadata-only scan or start without a clean shutdown cannot earn a pass.

This is a selection of server-oriented, performance, gameplay, technology, exploration and other releases. It favors smaller, downloadable packs and includes larger packs and regression cases. It cannot estimate success rates for the full catalogs. Versions, download permissions and loader behavior can change. No authenticated player joined, and these checks do not establish long-term stability.

The [machine-readable release list](verified-modpacks.json) records exact project and version IDs, release labels, loader versions, enabled mod counts, protocol numbers and install/start durations in milliseconds. Timings include machine load, cache effects and concurrent tests. The enabled count comes from Ember metadata and excludes declared client-only mods.

## CurseForge passes (28)

| Project | Release ID | Minecraft | Loader | Java | Mods | Startup |
| --- | --- | --- | --- | ---: | ---: | ---: |
| [\[Fabric\] Simple Origins](https://www.curseforge.com/minecraft/modpacks/fabric-simple-origins/files/3752291) | 3752291 | 1.18.2 | fabric 0.13.3 | 17 | 12 | 81.4 s |
| [All the Mods 10 Lite](https://www.curseforge.com/minecraft/modpacks/all-the-mods-10-lite/files/8632969) | 8632969 | 1.21.1 | neoforge 21.1.247 | 21 | 198 | 88.7 s |
| [Auto-TerraFirmaCraft Classic](https://www.curseforge.com/minecraft/modpacks/auto-terrafirmacraft-tfc-create/files/6115143) | 6115143 | 1.18.2 | forge 40.2.9 | 17 | 21 | 87.1 s |
| [Boosted FPS (Performance Optimized) (FB)](https://www.curseforge.com/minecraft/modpacks/boosted-fps/files/4133669) | 4133669 | 1.19.2 | fabric 0.14.10 | 17 | 16 | 69.7 s |
| [CraftZ - Zombie Survival](https://www.curseforge.com/minecraft/modpacks/craftz/files/9425477) | 9425477 | 1.20.1 | forge 47.4.28 | 17 | 80 | 159.6 s |
| [Crazy Craft Updated Lite](https://www.curseforge.com/minecraft/modpacks/crazy-craft-updated-lite/files/5526926) | 5526926 | 1.16.5 | forge 36.2.34 | 8 | 213 | 144.2 s |
| [Create on a Potato PC: Ultimate](https://www.curseforge.com/minecraft/modpacks/create-on-a-potato/files/7410717) | 7410717 | 1.21.1 | neoforge 21.1.217 | 21 | 113 | 53.2 s |
| [Create: Gearworks](https://www.curseforge.com/minecraft/modpacks/create-gearworks/files/6112882) | 6112882 | 1.20.1 | fabric 0.16.9 | 17 | 112 | 108.6 s |
| [Create: Mekanized](https://www.curseforge.com/minecraft/modpacks/create-mekanized/files/6124867) | 6124867 | 1.19.2 | forge 43.4.0 | 17 | 98 | 145.8 s |
| [Create: Perfect World](https://www.curseforge.com/minecraft/modpacks/create-perfect-world/files/5181367) | 5181367 | 1.20.1 | forge 47.2.0 | 17 | 116 | 88.4 s |
| [Create: Perfect World 2](https://www.curseforge.com/minecraft/modpacks/create-perfect-world-2/files/5853392) | 5853392 | 1.20.1 | forge 47.3.11 | 17 | 124 | 99.4 s |
| [Create: Sky Factory](https://www.curseforge.com/minecraft/modpacks/create-sky-factory/files/4923628) | 4923628 | 1.19.2 | forge 43.3.0 | 17 | 177 | 134.1 s |
| [Desertopolis](https://www.curseforge.com/minecraft/modpacks/desertopolis/files/5209963) | 5209963 | 1.20.1 | forge 47.2.0 | 17 | 125 | 100.8 s |
| [Feather \| Lightweight Vanilla+ Modpack](https://www.curseforge.com/minecraft/modpacks/feather-client/files/5083354) | 5083354 | 1.20.4 | fabric 0.15.6 | 17 | 21 | 88.8 s |
| [Izakji's New Beginnings](https://www.curseforge.com/minecraft/modpacks/izakjis-vanilla-experience/files/5439366) | 5439366 | 1.20.1 | forge 47.2.20 | 17 | 87 | 219.9 s |
| [Legends Infinite Origins SMP Modpack](https://www.curseforge.com/minecraft/modpacks/origin-legends-infinite-origins-smp-modpack/files/6156400) | 6156400 | 1.21.1 | fabric 0.16.10 | 21 | 21 | 55.2 s |
| [Mechanical Mastery](https://www.curseforge.com/minecraft/modpacks/mechanical-mastery/files/4684133) | 4684133 | 1.18.2 | forge 40.2.10 | 17 | 153 | 226.0 s |
| [Mushoku Tensei (Jobless Reincarnation)](https://www.curseforge.com/minecraft/modpacks/mushokutensei/files/9423930) | 9423930 | 1.20.1 | forge 47.4.28 | 17 | 78 | 206.2 s |
| [RogueLite Adventures and Dungeons](https://www.curseforge.com/minecraft/modpacks/rad-pack-lite/files/3385173) | 3385173 | 1.12.2 | forge 14.23.5.2847 | 8 | 148 | 121.3 s |
| [Seaopolis](https://www.curseforge.com/minecraft/modpacks/seaopolis/files/8855768) | 8855768 | 1.16.5 | forge 36.2.42 | 8 | 176 | 78.7 s |
| [SevTech: Ages](https://www.curseforge.com/minecraft/modpacks/sevtech-ages/files/3569915) | 3569915 | 1.12.2 | forge 14.23.5.2860 | 8 | 244 | 292.2 s |
| [Simply Lord of the Rings \[LOTR\]](https://www.curseforge.com/minecraft/modpacks/simply-lord-of-the-rings/files/7497887) | 7497887 | 1.16.5 | forge 36.2.34 | 8 | 25 | 91.7 s |
| [Techopolis 2](https://www.curseforge.com/minecraft/modpacks/techopolis-2/files/6182414) | 6182414 | 1.19.2 | forge 43.4.13 | 17 | 122 | 173.5 s |
| [The Best of Twilight Forest](https://www.curseforge.com/minecraft/modpacks/the-best-of-twilight-forest/files/8650426) | 8650426 | 1.21.1 | neoforge 21.1.248 | 21 | 34 | 48.1 s |
| [The Vanilla Experience \| TVE](https://www.curseforge.com/minecraft/modpacks/the-vanilla-experience/files/5620580) | 5620580 | 1.21.1 | fabric 0.15.11 | 21 | 141 | 73.8 s |
| [Triforge \[Legacy\]](https://www.curseforge.com/minecraft/modpacks/triforge/files/4414255) | 4414255 | 1.18.2 | forge 40.2.0 | 17 | 116 | 110.7 s |
| [Volcano Block](https://www.curseforge.com/minecraft/modpacks/volcano-block/files/5867968) | 5867968 | 1.12.2 | forge 14.23.5.2860 | 8 | 143 | 122.3 s |
| [WebDisplays Plus](https://www.curseforge.com/minecraft/modpacks/webdisplays-plus/files/10018286) | 10018286 | 1.20.1 | forge 47.4.28 | 17 | 60 | 113.5 s |

## Modrinth passes (73)

| Project | Release ID | Minecraft | Loader | Java | Mods | Startup |
| --- | --- | --- | --- | ---: | ---: | ---: |
| [1.21.1 Create Extremely Optimised](https://modrinth.com/modpack/XLLsF0FH/version/x0JuWtCE) | x0JuWtCE | 1.21.1 | neoforge 21.1.162 | 21 | 81 | 35.5 s |
| [Alathra+](https://modrinth.com/modpack/CMWDmQ0e/version/5xXyo3WN) | 5xXyo3WN | 1.21.5 | fabric 0.16.14 | 25 | 24 | 58.4 s |
| [AsguhoServer](https://modrinth.com/modpack/1Cc3HUFs/version/DT73bV61) | DT73bV61 | 1.21.4 | fabric 0.16.10 | 21 | 12 | 57.8 s |
| [BACAPtimized](https://modrinth.com/modpack/DX1XzyqW/version/SxisAdzs) | SxisAdzs | 1.21.11 | fabric 0.18.4 | 25 | 13 | 71.1 s |
| [Backrooms Found Footage: Lightweighted](https://modrinth.com/modpack/Rul9hlIR/version/ynzFeq1O) | ynzFeq1O | 1.20.1 | fabric 0.17.3 | 17 | 31 | 60.5 s |
| [Best look](https://modrinth.com/modpack/tkTejRVE/version/HUbM7Ga7) | HUbM7Ga7 | 1.21.11 | fabric 0.18.4 | 21 | 7 | 37.9 s |
| [CDC Vanilla+](https://modrinth.com/modpack/Fg5nM7ZA/version/GMFxXAtT) | GMFxXAtT | 1.21.1 | fabric 0.16.12 | 21 | 180 | 86.3 s |
| [ChainSMP](https://modrinth.com/modpack/cIeNdll9/version/2P9QFtQD) | 2P9QFtQD | 1.20.2 | fabric 0.14.24 | 17 | 21 | 67.7 s |
| [Coperium Enhanced](https://modrinth.com/modpack/38gTvmFx/version/7AEsw3eB) | 7AEsw3eB | 1.21.10 | fabric 0.17.3 | 21 | 7 | 44.8 s |
| [Cows Are Aliens Server](https://modrinth.com/modpack/ANbRmDH5/version/B8u38HSP) | B8u38HSP | 1.21.10 | fabric 0.17.3 | 25 | 87 | 65.8 s |
| [Create Lite](https://modrinth.com/modpack/WZwys3LN/version/BJSvLVwK) | BJSvLVwK | 1.19.2 | quilt 0.19.0-beta.18 | 17 | 25 | 60.8 s |
| [Create Vanilla+](https://modrinth.com/modpack/hliUVUOm/version/nxinke6D) | nxinke6D | 1.20.1 | fabric 0.16.10 | 17 | 83 | 81.5 s |
| [Create: Farming &amp; Delights!](https://modrinth.com/modpack/cAh2fjKY/version/yxoFGRoF) | yxoFGRoF | 1.20.1 | fabric 0.15.7 | 17 | 35 | 97.0 s |
| [EnhancedVanillaFps](https://modrinth.com/modpack/Xql5QWFQ/version/flMaFico) | flMaFico | 1.19.3 | fabric 0.14.14 | 17 | 11 | 62.2 s |
| [Essentially Optimized (Server)](https://modrinth.com/modpack/sTicmJba/version/D2dYG22N) | D2dYG22N | 1.21.11 | fabric 0.18.4 | 25 | 16 | 32.7 s |
| [Fabric Server Optimization](https://modrinth.com/modpack/YkG1DyHE/version/vtGmZsbn) | vtGmZsbn | 1.19.3 | fabric 0.14.12 | 17 | 11 | 54.3 s |
| [Farming And Friends](https://modrinth.com/modpack/78yoajSh/version/jnNxmSLM) | jnNxmSLM | 1.20.1 | fabric 0.16.14 | 17 | 52 | 90.2 s |
| [FPS PACK](https://modrinth.com/modpack/edsFxcHF/version/oXV2PqEG) | oXV2PqEG | 1.21.11 | fabric 0.19.2 | 25 | 5 | 35.9 s |
| [FPS Unlock - Perfect World](https://modrinth.com/modpack/tAOeAZ9j/version/oVEqnbdV) | oVEqnbdV | 1.21.4 | fabric 0.16.9 | 21 | 24 | 56.9 s |
| [Hermitcraft Server Pack](https://modrinth.com/modpack/yqI9DldQ/version/ykKA4FsG) | ykKA4FsG | 1.21.11 | fabric 0.18.4 | 21 | 18 | 45.4 s |
| [Hermitcraft Setup Guide](https://modrinth.com/modpack/fl6n6cRF/version/TFLI1utm) | TFLI1utm | 1.20.1 | fabric 0.15.3 | 17 | 6 | 63.7 s |
| [Immersing Pack](https://modrinth.com/modpack/seep97KI/version/2raZdxUS) | 2raZdxUS | 1.20.4 | fabric 0.15.11 | 17 | 30 | 120.3 s |
| [Just Vanilla Server](https://modrinth.com/modpack/pnM6CnOw/version/UllHMjly) | UllHMjly | 1.21.1 | fabric 0.16.9 | 21 | 28 | 55.7 s |
| [Lilypad](https://modrinth.com/modpack/8l2y2Hpa/version/Z4IllhMy) | Z4IllhMy | 1.21.11 | fabric 0.18.4 | 21 | 10 | 35.3 s |
| [Linarium](https://modrinth.com/modpack/yVvj8Rpf/version/3sJNe5Xv) | 3sJNe5Xv | 1.21.1 | fabric 0.16.14 | 25 | 18 | 67.8 s |
| [linuxServerOptimization](https://modrinth.com/modpack/LQ89p6bN/version/s6cEYZFH) | s6cEYZFH | 1.21.11 | fabric 0.18.3 | 25 | 9 | 41.8 s |
| [Manic+Sodium](https://modrinth.com/modpack/o1flwous/version/LBRuVSAb) | LBRuVSAb | 1.20.4 | fabric 0.15.10 | 17 | 7 | 68.3 s |
| [Maxemi](https://modrinth.com/modpack/ve7hiUnQ/version/y4bs5Xms) | y4bs5Xms | 1.19.3 | fabric 0.14.12 | 17 | 12 | 65.3 s |
| [Modnilla 3](https://modrinth.com/modpack/va118DTO/version/T6UbaPha) | T6UbaPha | 1.19.3 | fabric 0.14.12 | 17 | 19 | 100.3 s |
| [modskie](https://modrinth.com/modpack/98AoDEKM/version/LgPzH3Ce) | LgPzH3Ce | 1.21.8 | fabric 0.16.14 | 25 | 18 | 92.0 s |
| [Mostly Vanilla Server](https://modrinth.com/modpack/B4BdWliS/version/cxVE1k3o) | cxVE1k3o | 1.20.4 | fabric 0.15.6 | 17 | 20 | 121.4 s |
| [Multi-Threading](https://modrinth.com/modpack/rUVAa6qU/version/eXRM0w7l) | eXRM0w7l | 1.21.10 | fabric 0.17.3 | 25 | 12 | 50.1 s |
| [Nick's Almost Vanilla Pack](https://modrinth.com/modpack/E4l3AFMm/version/uCQ2Ubmy) | uCQ2Ubmy | 1.20.4 | fabric 0.15.11 | 17 | 29 | 113.6 s |
| [NMI - server side mods only](https://modrinth.com/modpack/lezk3Nxv/version/NA9LoQI3) | NA9LoQI3 | 1.21.1 | fabric 0.16.7 | 21 | 180 | 113.6 s |
| [Odyssey Resewn Lite](https://modrinth.com/modpack/YfXznbnM/version/BsMAQ8cA) | BsMAQ8cA | 1.20.1 | fabric 0.15.7 | 17 | 140 | 133.8 s |
| [One Island](https://modrinth.com/modpack/OM1TkQFE/version/yharQdTf) | yharQdTf | 1.21.9 | fabric 0.18.0 | 21 | 7 | 71.2 s |
| [OptiFlow](https://modrinth.com/modpack/g04SWtUW/version/eWQqjLQT) | eWQqjLQT | 1.21.11 | fabric 0.18.4 | 25 | 22 | 37.9 s |
| [Origins SMP](https://modrinth.com/modpack/fPaa752e/version/5Je29woE) | 5Je29woE | 1.21.1 | fabric 0.19.3 | 21 | 88 | 95.6 s |
| [Pi Craft](https://modrinth.com/modpack/etDtUlDc/version/INVgP0KL) | INVgP0KL | 1.21.11 | fabric 0.18.4 | 25 | 22 | 68.0 s |
| [Pure Vanilla Server](https://modrinth.com/modpack/cm9Ke4UE/version/G2xrUEZf) | G2xrUEZf | 1.21.1 | fabric 0.16.5 | 21 | 7 | 48.6 s |
| [QuestCraft Essentials](https://modrinth.com/modpack/hDbh6w6K/version/IjJ26sQ2) | IjJ26sQ2 | 1.21.5 | fabric 0.18.5 | 25 | 16 | 39.1 s |
| [Raspi's Modpack Server Edition](https://modrinth.com/modpack/ZxfpkMSX/version/gWKm77p9) | gWKm77p9 | 1.21.4 | fabric 0.16.9 | 21 | 10 | 42.0 s |
| [Relentleserver](https://modrinth.com/modpack/BphVh7LU/version/JUGrUQtx) | JUGrUQtx | 1.21 | fabric 0.15.11 | 21 | 30 | 100.6 s |
| [Remarkably Scalable](https://modrinth.com/modpack/Y7ynFmRp/version/tMXnsdYB) | tMXnsdYB | 1.21.11 | fabric 0.19.3 | 25 | 12 | 42.2 s |
| [Retro Dead Modpack](https://modrinth.com/modpack/mKcskBl3/version/Ytug2DnE) | Ytug2DnE | 1.21.4 | fabric 0.18.2 | 21 | 2 | 44.0 s |
| [RPG Origins - Rise of Power](https://modrinth.com/modpack/FN5n6uAI/version/69KSYqrq) | 69KSYqrq | 1.21.1 | fabric 0.19.3 | 21 | 226 | 113.8 s |
| [Sanguine+Sodium](https://modrinth.com/modpack/3bNVVEQK/version/cf7yDmiB) | cf7yDmiB | 1.20.4 | fabric 0.15.10 | 17 | 9 | 103.0 s |
| [SemiVanilla+](https://modrinth.com/modpack/dbNnZrui/version/f1UlSY1R) | f1UlSY1R | 1.21.1 | fabric 0.16.2 | 21 | 22 | 93.8 s |
| [Server Archon](https://modrinth.com/modpack/P99sKEl9/version/uuxRkKt7) | uuxRkKt7 | 1.21.1 | fabric 0.16.9 | 21 | 8 | 79.7 s |
| [Server FPS Enhancer](https://modrinth.com/modpack/Bd8gxVOy/version/ervBqbcj) | ervBqbcj | 1.21.4 | fabric 0.16.10 | 21 | 11 | 54.4 s |
| [Server Optimization](https://modrinth.com/modpack/2wkV8mHp/version/mFGJP1Ye) | mFGJP1Ye | 1.21.11 | fabric 0.18.4 | 25 | 11 | 27.7 s |
| [Server Optimized](https://modrinth.com/modpack/ca0m6gMz/version/MEznmVQB) | MEznmVQB | 1.21.1 | fabric 0.16.9 | 21 | 18 | 50.5 s |
| [Server-side modpack](https://modrinth.com/modpack/wqNID6xZ/version/jIu0YC1u) | jIu0YC1u | 1.21.1 | fabric 0.16.7 | 21 | 20 | 45.6 s |
| [Serverly Optimized](https://modrinth.com/modpack/C8o4nA92/version/aNb0OdNG) | aNb0OdNG | 1.21.4 | fabric 0.16.9 | 21 | 12 | 55.5 s |
| [ServerOptimisationPack](https://modrinth.com/modpack/kDViFL8V/version/PPTsTRa9) | PPTsTRa9 | 1.21.11 | fabric 0.18.4 | 25 | 20 | 43.0 s |
| [Simply Skyblock](https://modrinth.com/modpack/Bj1v3s2G/version/X5bsMAUF) | X5bsMAUF | 1.19.2 | fabric 0.14.11 | 17 | 9 | 129.9 s |
| [Skyblock Evolved](https://modrinth.com/modpack/q9r4r4e1/version/1cj6edB1) | 1cj6edB1 | 1.21.4 | fabric 0.16.14 | 21 | 14 | 68.0 s |
| [SkyBlock Plus](https://modrinth.com/modpack/cJJdkNYP/version/d3vJ5Z1r) | d3vJ5Z1r | 1.21.11 | fabric 0.18.2 | 21 | 5 | 48.5 s |
| [Smart Performance](https://modrinth.com/modpack/8bMXHQL8/version/QweDYwWs) | QweDYwWs | 1.21.8 | fabric 0.16.14 | 25 | 18 | 31.5 s |
| [Smooth Server](https://modrinth.com/modpack/NnAGuoCJ/version/MHFFRxTR) | MHFFRxTR | 1.21.11 | fabric 0.20.1 | 25 | 18 | 35.4 s |
| [SMP Server by Snod](https://modrinth.com/modpack/VIuPmxvw/version/kl4ReCLv) | kl4ReCLv | 1.21.11 | fabric 0.18.3 | 21 | 13 | 50.4 s |
| [Standard Fabric Server](https://modrinth.com/modpack/r5ygbOIe/version/AM2dPoQC) | AM2dPoQC | 1.20 | fabric 0.20.1 | 17 | 16 | 42.7 s |
| [SwiftOptiC](https://modrinth.com/modpack/khnWP7Vk/version/Yykk5cSa) | Yykk5cSa | 1.21.11 | fabric 0.18.2 | 25 | 11 | 51.5 s |
| [TerraLand](https://modrinth.com/modpack/M5vQmX7T/version/HGRGj2bA) | HGRGj2bA | 1.20.4 | fabric 0.15.11 | 17 | 14 | 96.0 s |
| [The Farm](https://modrinth.com/modpack/TDM3I9Mu/version/2OFE711L) | 2OFE711L | 1.21.1 | fabric 0.19.3 | 21 | 40 | 109.3 s |
| [Transformed Storage](https://modrinth.com/modpack/EXLm9zpc/version/YDm7MqVI) | YDm7MqVI | 1.21.8 | fabric 0.16.14 | 25 | 59 | 73.0 s |
| [Ultra Hardcore UHC](https://modrinth.com/modpack/49VqDBQz/version/GKyij0HC) | GKyij0HC | 1.21.4 | fabric 0.18.1 | 21 | 10 | 56.9 s |
| [Vanilla +](https://modrinth.com/modpack/xcgAe7H1/version/wJUpSdAN) | wJUpSdAN | 1.20.1 | fabric 0.15.6 | 17 | 71 | 95.3 s |
| [Vanilla Fabric](https://modrinth.com/modpack/ZUNS1MDz/version/s1KJ0Efs) | s1KJ0Efs | 1.21.8 | fabric 0.17.2 | 21 | 14 | 45.4 s |
| [Vanilla Sky: Everything From Nothing](https://modrinth.com/modpack/CI2MbheN/version/FT7Q5Cx6) | FT7Q5Cx6 | 1.20.1 | fabric 0.14.22 | 17 | 4 | 52.9 s |
| [Vanilla+ (Server)](https://modrinth.com/modpack/Iq7FmTc8/version/AeqrQEYq) | AeqrQEYq | 1.21.1 | fabric 0.20.1 | 25 | 18 | 56.0 s |
| [WhitelistSMP](https://modrinth.com/modpack/w64hGfg4/version/d6U1UVhP) | d6U1UVhP | 1.21.3 | fabric 0.16.9 | 21 | 9 | 63.4 s |
| [云游轻量生存整合包【YunGames Lite Survival Optimization】](https://modrinth.com/modpack/MqP9FkC4/version/wkmCYnRd) | wkmCYnRd | 1.21.11 | fabric 0.18.2 | 21 | 11 | 40.9 s |

## Unresolved releases (55)

One failed test process for Mojang Flight Simulator hung after a missing client-class error and was terminated before world creation. Other test servers that needed forced cleanup are also excluded from the passing set.

These releases did not complete the full check. A failure can reflect an author restriction, a pack issue, a temporary outage or an Ember issue. A shutdown failure may occur after the server has already started serving requests.

| Project | Provider | Release ID | Last check |
| --- | --- | --- | --- |
| [All in one: Create](https://www.curseforge.com/minecraft/modpacks/all-in-one-create/files/5081240) | CurseForge | 5081240 | Dependency or loader mismatch |
| [All the Mods - Slice of Pi2 - ATM SLOP2 - ATM6 Lite](https://www.curseforge.com/minecraft/modpacks/all-the-mods-slice-of-pi2-atm-slop2/files/3567803) | CurseForge | 3567803 | Startup failed or timed out |
| [Ben 10 Survival](https://www.curseforge.com/minecraft/modpacks/ben-10-survival/files/3621513) | CurseForge | 3621513 | Author download restriction |
| [Craft For Life Edition (enhanced RLCraft experience)](https://www.curseforge.com/minecraft/modpacks/craft-for-life-edition-craftforlife/files/3902092) | CurseForge | 3902092 | Invalid mod metadata |
| [Create Aeronautica](https://www.curseforge.com/minecraft/modpacks/create-aeronautica/files/8178796) | CurseForge | 8178796 | Author download restriction |
| [Create Live 2](https://www.curseforge.com/minecraft/modpacks/create-live-2/files/3426012) | CurseForge | 3426012 | Dependency or loader mismatch |
| [Create: Above and Beyond](https://www.curseforge.com/minecraft/modpacks/create-above-and-beyond/files/3567550) | CurseForge | 3567550 | Startup failed or timed out |
| [DarkRPG - RPG with Magic, Origins, Quests, Adventure](https://www.curseforge.com/minecraft/modpacks/darkrpg/files/10203345) | CurseForge | 10203345 | Author download restriction |
| [Extra Origins SMP](https://www.curseforge.com/minecraft/modpacks/origins-mod-smp/files/3812207) | CurseForge | 3812207 | Status check failed |
| [Fabulously Optimized](https://www.curseforge.com/minecraft/modpacks/fabulously-optimized/files/8210792) | CurseForge | 8210792 | Author download restriction |
| [Hearths of Middle Earth - HoME](https://www.curseforge.com/minecraft/modpacks/hearths-of-middle-earth-home/files/8392855) | CurseForge | 8392855 | Author download restriction |
| [Immersive Experience - Inspired by Actions &amp; Stuff and Other Immersive Mods](https://www.curseforge.com/minecraft/modpacks/immersive-experience-reborn/files/7039025) | CurseForge | 7039025 | Dependency or loader mismatch |
| [Just Create SMP](https://www.curseforge.com/minecraft/modpacks/just-create-smp/files/6728718) | CurseForge | 6728718 | Duplicate mod ID |
| [KEO RPG optimized](https://www.curseforge.com/minecraft/modpacks/keo-rpg-optimized/files/7898166) | CurseForge | 7898166 | Author download restriction |
| [Steller: The Rise of the Kingdom](https://www.curseforge.com/minecraft/modpacks/steller/files/5846387) | CurseForge | 5846387 | Author download restriction |
| [Tekkit The Resurrection](https://www.curseforge.com/minecraft/modpacks/tekkit-resurrection/files/5339751) | CurseForge | 5339751 | Dependency or loader mismatch |
| [TNP Limitless 5 - LL5](https://www.curseforge.com/minecraft/modpacks/tnp-limitless-5/files/8649398) | CurseForge | 8649398 | Author download restriction |
| [TNP Limitless 6 - LL6](https://www.curseforge.com/minecraft/modpacks/tnp-limitless-6/files/8649401) | CurseForge | 8649401 | Author download restriction |
| [TNP Limitless 7 - LL7](https://www.curseforge.com/minecraft/modpacks/tnp-limitless-7/files/8649127) | CurseForge | 8649127 | Author download restriction |
| [Axopupel Beauty Optimization](https://modrinth.com/modpack/8SAk9ym2/version/R36JxyH9) | Modrinth | R36JxyH9 | Startup failed or timed out |
| [Better Servers](https://modrinth.com/modpack/FmYAgBs5/version/sn4pgGbT) | Modrinth | sn4pgGbT | Dependency or loader mismatch |
| [Christmas Pack 2025](https://modrinth.com/modpack/jB05H8qO/version/oJ1cCvE0) | Modrinth | oJ1cCvE0 | Startup failed or timed out |
| [Farming Experience](https://modrinth.com/modpack/pbF84hgG/version/tpx01rnE) | Modrinth | tpx01rnE | Startup failed or timed out |
| [Gierem Vanilla Plus: Client &amp; Server Edition](https://modrinth.com/modpack/fBLSVOCX/version/K9gdsMNS) | Modrinth | K9gdsMNS | Clean shutdown unconfirmed |
| [Gish(Pack)](https://modrinth.com/modpack/WF1mTobj/version/zGjtoGFn) | Modrinth | zGjtoGFn | Dependency or loader mismatch |
| [lestx's Barely Vanilla](https://modrinth.com/modpack/4X3Bub2Y/version/Gh78YRj1) | Modrinth | Gh78YRj1 | Startup failed or timed out |
| [Link's Vanilla+](https://modrinth.com/modpack/NwioD7RT/version/5MAiKsfy) | Modrinth | 5MAiKsfy | Clean shutdown unconfirmed |
| [Mojang Flight Simulator](https://modrinth.com/modpack/VAycpOtP/version/h9IFFhBi) | Modrinth | h9IFFhBi | Startup failed or timed out |
| [Multiplay](https://modrinth.com/modpack/8cdaGFkO/version/naXEoit0) | Modrinth | naXEoit0 | Installation incomplete |
| [Nitroserver](https://modrinth.com/modpack/jCZSEYJ6/version/PHEXHCSI) | Modrinth | PHEXHCSI | Dependency or loader mismatch |
| [OnlyFast](https://modrinth.com/modpack/zzbVJTBL/version/TzZ9vE4t) | Modrinth | TzZ9vE4t | Declared client-only |
| [oolong-flavoured](https://modrinth.com/modpack/bW9GkryS/version/aSz4gKPP) | Modrinth | aSz4gKPP | Startup failed or timed out |
| [Optimize My Server!](https://modrinth.com/modpack/pus1bmbX/version/8OARKUvV) | Modrinth | 8OARKUvV | Startup failed or timed out |
| [origins+machines](https://modrinth.com/modpack/5RDBcj0K/version/pcsCQLDF) | Modrinth | pcsCQLDF | Startup failed or timed out |
| [Playmate for Fabric (Modpack)](https://modrinth.com/modpack/6aNEwDoE/version/DlqGTcjy) | Modrinth | DlqGTcjy | Dependency or loader mismatch |
| [Randomize Optimized](https://modrinth.com/modpack/QXY9esbV/version/39A4HeLp) | Modrinth | 39A4HeLp | Clean shutdown unconfirmed |
| [Saturn](https://modrinth.com/modpack/qZL1XrpS/version/g7zEm7SR) | Modrinth | g7zEm7SR | Dependency or loader mismatch |
| [Server Essentials 🚀](https://modrinth.com/modpack/uT606F9V/version/kVzkWWIb) | Modrinth | kVzkWWIb | Startup failed or timed out |
| [Server-Side Optimized \[SSO\]](https://modrinth.com/modpack/Rr4taGCe/version/Smihg4MN) | Modrinth | Smihg4MN | Startup failed or timed out |
| [Server+](https://modrinth.com/modpack/jn0qGQCT/version/ek1gw1LV) | Modrinth | ek1gw1LV | Dependency or loader mismatch |
| [Skyblock+ II](https://modrinth.com/modpack/Vax3aWKS/version/7ft1rDlc) | Modrinth | 7ft1rDlc | Dependency or loader mismatch |
| [Steam 'n' Rails Server Modpack](https://modrinth.com/modpack/9a0qj1oH/version/WObJVSba) | Modrinth | WObJVSba | Dependency or loader mismatch |
| [The Server Pack](https://modrinth.com/modpack/u8wnyIau/version/LKtHHIxz) | Modrinth | LKtHHIxz | Dependency or loader mismatch |
| [Thematic Superheroes Official Server](https://modrinth.com/modpack/H2FuEoJM/version/3Pvh2U1j) | Modrinth | 3Pvh2U1j | Startup failed or timed out |
| [Ultimate Origins Modpack](https://modrinth.com/modpack/o7JAmVOk/version/89NsokRq) | Modrinth | 89NsokRq | Dependency or loader mismatch |
| [UltraBoost](https://modrinth.com/modpack/PYHTZJiA/version/2fZTcrIc) | Modrinth | 2fZTcrIc | Startup failed or timed out |
| [Unstable SMP Recreation (Server)](https://modrinth.com/modpack/WETLHf0q/version/7KcV6Edm) | Modrinth | 7KcV6Edm | Startup failed or timed out |
| [Vanilla Perfected](https://modrinth.com/modpack/1ocGzRHv/version/oUYGqRIh) | Modrinth | oUYGqRIh | Startup failed or timed out |
| [Vanilla Remastered](https://modrinth.com/modpack/JU2XHIrf/version/qeZP06ZK) | Modrinth | qeZP06ZK | Clean shutdown unconfirmed |
| [VanillaSquad](https://modrinth.com/modpack/5hl1btyZ/version/16km6rN6) | Modrinth | 16km6rN6 | Startup failed or timed out |
| [Vis Viva - Server Optimization](https://modrinth.com/modpack/ELAmzHXR/version/ISDsXOY5) | Modrinth | ISDsXOY5 | Dependency or loader mismatch |
| [VR Pack](https://modrinth.com/modpack/yCrYMAFJ/version/HO5KpaQY) | Modrinth | HO5KpaQY | Dependency or loader mismatch |
| [Yet Another Bingo: Ultimate](https://modrinth.com/modpack/oMMOxJjh/version/5Th4NGrW) | Modrinth | 5Th4NGrW | Declared client-only |
| [Zwad's Simple Bingo](https://modrinth.com/modpack/HvS912sQ/version/th2lS5oI) | Modrinth | th2lS5oI | Clean shutdown unconfirmed |
| [红石生电优化【Redstone Survival Optimization】](https://modrinth.com/modpack/1Fv3GHYS/version/bP1bQdrL) | Modrinth | bP1bQdrL | Startup failed or timed out |
