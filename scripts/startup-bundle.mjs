import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import idnaTable from 'tr46/lib/mappingTable.json' with { type: 'json' };
import statuses from 'tr46/lib/statusMapping.js';
import catalog from '../catalog.json' with { type: 'json' };
import { classifierDefaults } from '../classifier-rules.mjs';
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
const rules = classifierDefaults(catalog);
function idnaValidity() {
  const ranges = [];
  for (const [span, status] of idnaTable) {
    if (status !== statuses.STATUS_MAPPING.valid && status !== statuses.STATUS_MAPPING.deviation)
      continue;
    const [first, last] = Array.isArray(span) ? span : [span, span];
    const prior = ranges.at(-1);
    if (prior && prior[1] + 1 === first) prior[1] = last;
    else ranges.push([first, last]);
  }
  const escape = (n) => '\\u{' + n.toString(16) + '}';
  return (
    'export default /^[' +
    ranges.map(([a, b]) => (a === b ? escape(a) : escape(a) + '-' + escape(b))).join('') +
    ']+$/u'
  );
}

const sources = {
  idna: { contents: idnaValidity(), loader: 'js' },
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
const factory = `(config=>{${outputFiles[0].text}return predicate.classifier(config)})`;
const gate = await readFile(new URL('./startup-gate.txt', import.meta.url), 'utf8');
const source = gate.replace('CLASSIFIER(config)', () => factory + '(config)');
if (Buffer.byteLength(source) > 300_000)
  throw new Error(`startup prefix exceeds 300 KB: ${Buffer.byteLength(source)}`);
await writeFile(output, JSON.stringify({ classifier: factory, gate }) + '\n');
console.log(`startup prefix: ${Buffer.byteLength(source)} bytes`);
