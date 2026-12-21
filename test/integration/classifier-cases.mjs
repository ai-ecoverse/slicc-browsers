import { encode } from 'punycode/punycode.es6.js';
import protectedVectors from '../../protected.json' with { type: 'json' };

const labels = [
  'customer',
  'seven',
  'SEVEN',
  'vault',
  'vault-preview',
  'vault-room',
  'get',
  'mcpcat',
  'echo',
  'lease-pilot',
  'ntfy',
  'ntfy2',
  'a.b',
  '-bad',
  'bad-',
  'a'.repeat(63),
  'a'.repeat(64),
];
const unicode18 = [
  [0x558, 0x558],
  [0x58b, 0x58c],
  [0x5c8, 0x5c9],
  [0xb53, 0xb54],
  [0x1ade, 0x1adf],
  [0x1aec, 0x1af0],
  [0x208f, 0x208f],
  [0x209d, 0x209f],
  [0x20c2, 0x20c4],
  [0x2e60, 0x2e63],
  [0xa7dd, 0xa7dd],
  [0xa7e2, 0xa7e2],
  [0xab6c, 0xab6d],
  [0x107bb, 0x107bf],
  [0x10ec9, 0x10ecf],
  [0x10ed9, 0x10eee],
  [0x10ef0, 0x10ef9],
  [0x11b0a, 0x11b0a],
  [0x11df0, 0x11df1],
  [0x1246f, 0x1246f],
  [0x12475, 0x1247f],
  [0x12550, 0x12686],
  [0x18cd6, 0x18cda],
  [0x18d1f, 0x18d20],
  [0x18e00, 0x19191],
  [0x191a0, 0x191d2],
  [0x1b123, 0x1b128],
  [0x1b168, 0x1b168],
  [0x1ced2, 0x1ced4],
  [0x1cedd, 0x1cedf],
  [0x1cef1, 0x1cefd],
  [0x1d127, 0x1d128],
  [0x1d1eb, 0x1d1ff],
  [0x1d250, 0x1d281],
  [0x1d6a6, 0x1d6a6],
  [0x1db00, 0x1db1c],
  [0x1df1f, 0x1df24],
  [0x1df2b, 0x1df81],
  [0x1df90, 0x1df96],
  [0x1dfcd, 0x1dfff],
  [0x1f1ae, 0x1f1ae],
  [0x1f6d9, 0x1f6d9],
  [0x1f7da, 0x1f7db],
  [0x1f7f1, 0x1f7ff],
  [0x1fa8b, 0x1fa8d],
  [0x1facc, 0x1facc],
  [0x1fadd, 0x1fadd],
  [0x1faeb, 0x1faeb],
  [0x1faf9, 0x1fafa],
  [0x2b81e, 0x2b81e],
  [0x3d000, 0x3fc3f],
];
const balinese = ['\u1b3a', '\u1b3c', '\u1b42'];
const ace = (label) => `https://xn--${encode(label)}.example/`;
const zoneForms = [
  (l) => `https://${l}.sliccy.ai/`,
  (l) => `https://${l}.sliccy.ai:8443/p?q#f`,
  (l) => `http://${l.toUpperCase()}.SLICCY.AI./`,
  (l) => `wss://${l}.sliccy.ai/`,
  (l) => `blob:https://${l}.sliccy.ai/uuid`,
  (l) => `view-source:https://${l}.sliccy.ai/`,
  (l) => `filesystem:https://${l}.sliccy.ai/temporary/x`,
  (l) => `https://${l}.b.sliccy.ai/`,
];
export const classifierCases = [
  ...protectedVectors.urls.map((r) => r.url),
  ...labels.flatMap((l) =>
    ['https://', 'http://', 'blob:https://'].flatMap((s) =>
      ['.sliccy.ai/', '.sliccy.ai./', '.sliccy.ai:8443/'].map((t) => s + l + t)
    )
  ),
  ...unicode18.flatMap(([first, last]) =>
    Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i)).flatMap(
      (c) => [ace(c), ace('a' + c)]
    )
  ),
  ...balinese.flatMap((c) => [ace('a' + c), ace('\u05d0' + c), ace('\u0628' + c)]),
  ...balinese.flatMap((c) =>
    ['\u05d0', '\u0628'].flatMap((r) =>
      [`xn--${encode(r + c)}`, r + c, encodeURIComponent(r + c)].flatMap((l) =>
        zoneForms.map((form) => form(l))
      )
    )
  ),
  ...['\u3002', '\uff0e', '\uff61'].map((dot) => `https://\u05d0\u1b3a${dot}sliccy${dot}ai/`),
  'https://\u05d0\u1b3a.\uff53\uff4c\uff49\uff43\uff43\uff59.\uff41\uff49/',
  'https://\u05d0\u1b3a.\u017fliccy.ai/',
  'https://\u05d0\u1b3a.slic\u00adcy.ai/',
  'https://ge\u200dt.sliccy.ai/',
  'https://xn--_-zhc165n.sliccy.ai/',
];
