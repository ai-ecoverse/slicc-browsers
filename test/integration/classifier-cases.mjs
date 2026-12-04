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
  'a.b',
  '-bad',
  'bad-',
  'a'.repeat(63),
  'a'.repeat(64),
];
export const classifierCases = [
  ...protectedVectors.urls.map((r) => r.url),
  ...labels.flatMap((l) =>
    ['https://', 'http://', 'blob:https://'].flatMap((s) =>
      ['.sliccy.ai/', '.sliccy.ai./', '.sliccy.ai:8443/'].map((t) => s + l + t)
    )
  ),
];
