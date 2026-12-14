import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('dist-electron',{recursive:true});
await build({entryPoints:['src/main/main.ts'],bundle:true,platform:'node',format:'cjs',target:'node22',outfile:'dist-electron/main.cjs',packages:'external',sourcemap:true});
await build({entryPoints:['src/main/preload.ts'],bundle:true,platform:'node',format:'cjs',target:'node22',outfile:'dist-electron/preload.cjs',external:['electron']});
await copyFile('node_modules/sql.js/dist/sql-wasm.wasm','dist-electron/sql-wasm.wasm');
