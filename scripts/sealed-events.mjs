import { readFileSync, writeFileSync } from 'node:fs';
import catalog from '../catalog.json' with { type: 'json' };

const rows = catalog.protectedOrigins.sealedEvents.map((rule) => `  '${rule}',`);
const path = new URL('../sealed-event-rules.mjs', import.meta.url);
const source = `export default Object.freeze([\n${rows.join('\n')}\n]);\n`;
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8').replaceAll('\r\n', '\n') !== source)
    throw new Error('sealed-event-rules.mjs is stale; run npm run sealed-events');
} else writeFileSync(path, source);
