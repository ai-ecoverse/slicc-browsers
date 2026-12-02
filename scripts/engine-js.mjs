import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

export async function buildEngineJS(
  wasm,
  { outdir = '.', write = false, runtime = 'scripts/engine-js-runtime.mjs' } = {}
) {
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
    outdir,
    outExtension: { '.js': '.mjs' },
    write,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    minify: true,
    keepNames: true,
    legalComments: 'none',
    inject: ['scripts/engine-utf8.mjs', 'scripts/engine-js-globals.mjs'],
    plugins: [
      {
        name: 'wasm2js-runtime',
        setup(build) {
          build.onResolve({ filter: /^\.\/engine\/runtime\.mjs$/ }, () => ({
            path: join(root, runtime),
          }));
          build.onResolve({ filter: /^wasm2js:engine$/ }, () => ({
            path: 'engine',
            namespace: 'wasm2js',
          }));
          build.onLoad({ filter: /.*/, namespace: 'wasm2js' }, () => ({
            resolveDir: root,
            contents: `import { byteLength, charCodeAt, copyWithin, fill, typedLength, typedSet } from './engine/builtins.mjs';\n${source
              .replaceAll('b64.charCodeAt(', 'charCodeAt(b64, ')
              .replaceAll('bufferView.copyWithin(', 'copyWithin(bufferView, ')
              .replaceAll('bufferView.fill(', 'fill(bufferView, ')
              .replaceAll('bufferView.length', 'typedLength(bufferView)')
              .replaceAll('buffer.byteLength', 'byteLength(buffer)')
              .replaceAll('newHEAP8.set(', 'typedSet(newHEAP8, ')}\nexport { instantiate };`,
          }));
        },
      },
    ],
  });
  return outputFiles;
}

export async function checkEngineJS() {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-engine-js-'));
  try {
    await buildEngineJS(join(root, 'engine/engine.wasm'), { outdir: dir, write: true });
    for (const path of ['engine/engine-js.mjs', 'protected-js.mjs']) {
      if (!readFileSync(join(dir, basename(path))).equals(readFileSync(join(root, path))))
        throw new Error(`${path} is out of date`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== '--check') throw new Error('expected --check');
  await checkEngineJS();
}
