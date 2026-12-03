import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function factory(name) {
  const { outputFiles } = await build({
    stdin: {
      contents: `export {engine} from './${name}'`,
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    },
    bundle: true,
    format: 'iife',
    globalName: 'bundle',
    write: false,
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
  });
  return `(()=>{${outputFiles[0].text}return bundle.engine(config)})()`;
}

const [wasm, js] = await Promise.all(['protected.mjs', 'protected-js.mjs'].map(factory));
const gate = await readFile(new URL('./startup-gate.txt', import.meta.url), 'utf8');
const source = gate.replace('ENGINE_WASM()', () => wasm).replace('ENGINE_JS()', () => js);
if (Buffer.byteLength(source) > 2 * 1024 * 1024) throw new Error('startup prefix exceeds 2 MiB');
const content = JSON.stringify(source) + '\n';
const output = new URL('../startup-bundle.json', import.meta.url);
if (process.argv[2] === '--write') await writeFile(output, content);
else if (process.argv[2] !== '--check' || (await readFile(output, 'utf8')) !== content)
  throw new Error('startup bundle out of date');
