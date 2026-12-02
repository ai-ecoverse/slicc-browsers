import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
export const features = [
  '--mvp-features',
  '--enable-bulk-memory',
  '--enable-sign-ext',
  '--enable-nontrapping-float-to-int',
  '--enable-mutable-globals',
  '--enable-multivalue',
  '--enable-reference-types',
];

export async function buildEngineJS(wasm) {
  const source = execFileSync(
    process.execPath,
    [
      join(root, 'node_modules/binaryen/bin/wasm2js'),
      wasm,
      ...features,
      '-Oz',
      '--pedantic',
      '--emscripten',
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
  );
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: { 'engine-js': 'engine.mjs', 'protected-js': 'engine/protected.mjs' },
    outdir: '.',
    outExtension: { '.js': '.mjs' },
    write: false,
    bundle: true,
    platform: 'neutral',
    format: 'esm',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    inject: ['scripts/engine-utf8.mjs'],
    define: { 'globalThis.TextEncoder': 'undefined', 'globalThis.TextDecoder': 'undefined' },
    plugins: [
      {
        name: 'wasm2js-runtime',
        setup(build) {
          build.onResolve({ filter: /^\.\/engine\/runtime\.mjs$/ }, () => ({
            path: join(root, 'scripts/engine-js-runtime.mjs'),
          }));
          build.onResolve({ filter: /^wasm2js:engine$/ }, () => ({
            path: 'engine',
            namespace: 'wasm2js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'wasm2js' }, () => ({
            contents: source + '\nexport { instantiate };',
          }));
        },
      },
    ],
  });
  return outputFiles;
}
