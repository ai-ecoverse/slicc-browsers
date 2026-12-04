import { readFileSync, writeFileSync } from 'node:fs';
import catalog from '../catalog.json' with { type: 'json' };

const { sealedEvents, sealedAllowed } = catalog.protectedOrigins;
const rows = (items) =>
  items
    .map((rule) => `  '${JSON.stringify(rule).slice(1, -1).replaceAll("'", "\\'")}',`)
    .join('\n');
const path = new URL('../sealed-event-rules.mjs', import.meta.url);
const source = `export default Object.freeze([\n${rows(sealedEvents)}\n]);\n\nexport const lockEnables = Object.freeze([\n${rows(sealedAllowed.filter((method) => method.endsWith('.enable')))}\n]);\n`;
const refusalPath = new URL('../catalog-refusals.mjs', import.meta.url);
const refusalSource = `export default Object.freeze([\n${rows(Object.values(catalog.refusals))}\n]);\n\nexport const protectedOriginRefusal = ${JSON.stringify(catalog.protectedOrigins.refusal)};\n`;
for (const [file, contents] of [
  [path, source],
  [refusalPath, refusalSource],
]) {
  if (process.argv.includes('--check')) {
    if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== contents)
      throw new Error(file.pathname + ' is stale; run npm run sealed-events');
  } else writeFileSync(file, contents);
}
