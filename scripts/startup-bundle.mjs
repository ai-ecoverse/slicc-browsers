import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import catalog from '../catalog.json' with { type: 'json' };
import { features } from './engine-js.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [wasm, output] = process.argv.slice(2);
const js = execFileSync(
  process.execPath,
  [
    join(root, 'node_modules/binaryen/bin/wasm2js'),
    wasm,
    ...features,
    '-Oz',
    '--pedantic',
    '--emscripten',
  ],
  { encoding: 'utf8' }
);
const names = [
  'anySchemes',
  'protectedSchemes',
  'schemeExceptions',
  'schemes',
  'hosts',
  'domains',
  'zones',
  'inheriting',
  'innerSchemes',
  'aboutScheme',
];
const rules = Object.fromEntries(names.map((name) => [name, catalog.protectedOrigins[name]]));
const sources = {
  js: { contents: js + '\nexport {instantiate};', loader: 'js' },
  wasm: { contents: await readFile(wasm), loader: 'binary' },
  rules: { contents: JSON.stringify(rules), loader: 'json' },
};
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ['scripts/origin-classifier.mjs'],
  bundle: true,
  format: 'iife',
  globalName: 'predicate',
  write: false,
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  plugins: [
    {
      name: 'origin-policy',
      setup(b) {
        b.onResolve({ filter: /^origin:/ }, ({ path }) => ({
          path: path.slice(7),
          namespace: 'origin',
        }));
        b.onLoad({ filter: /.*/, namespace: 'origin' }, ({ path }) => sources[path]);
      },
    },
  ],
});
const factory = `(()=>{${outputFiles[0].text}return predicate.classifier(config,wasm)})()`;
const gate = await readFile(new URL('./startup-gate.txt', import.meta.url), 'utf8');
const source = gate.replace('CLASSIFIER()', () => factory);
if (Buffer.byteLength(source) > 300_000)
  throw new Error(`startup prefix exceeds 300 KB: ${Buffer.byteLength(source)}`);
await writeFile(output, JSON.stringify(source) + '\n');
console.log(`startup prefix: ${Buffer.byteLength(source)} bytes`);
