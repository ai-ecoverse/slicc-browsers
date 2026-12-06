import { isDeepStrictEqual } from 'node:util';

export const artifacts = [
  'engine/engine.wasm',
  'engine/engine-wasm.mjs',
  'engine/engine-js.mjs',
  'protected.mjs',
  'protected-js.mjs',
  'startup-bundle.json',
];

const inputs = new Set([
  'Cargo.toml',
  'Cargo.lock',
  'rust-toolchain.toml',
  'engine-wasm/Cargo.toml',
  'engine-wasm/src/lib.rs',
  'origin-wasm/Cargo.toml',
  'origin-wasm/src/lib.rs',
  'src/lib.rs',
  'src/catalog.rs',
  'src/startup.rs',
  'src/origin_policy.rs',
  'src/engine/mod.rs',
  'src/engine/command.table',
  'src/engine/event.table',
  'catalog.json',
  'engine-vectors.json',
  ...[
    'catalog',
    'browsers',
    'corpus',
    'engine-vectors',
    'protected',
    'guard-vectors',
    'debugger-stage1',
  ].map((s) => `schema/${s}.schema.json`),
  'engine.mjs',
  'engine/builtins.mjs',
  'engine/protected.mjs',
  'engine/runtime.mjs',
  'classifier-rules.mjs',
  'seven.mjs',
  ...[
    'engine',
    'engine-js',
    'engine-js-globals',
    'engine-js-runtime',
    'engine-utf8',
    'protected-bundle',
    'startup-bundle',
    'origin-classifier',
    'origin-idna',
  ].map((s) => `scripts/${s}.mjs`),
  'scripts/startup-gate.txt',
]);

function buildPackages(json) {
  const { packages } = JSON.parse(json);
  return Object.fromEntries(
    Object.entries(packages)
      .filter(([path]) =>
        /^node_modules\/(?:binaryen|esbuild|punycode|tr46|(?:esbuild\/node_modules\/)?@esbuild\/linux-[^/]+|tr46\/node_modules\/punycode)$/.test(
          path
        )
      )
      .map(([path, pkg]) => [
        path,
        [
          pkg.version,
          pkg.resolved,
          pkg.integrity,
          pkg.link,
          pkg.dependencies,
          pkg.optionalDependencies,
        ],
      ])
  );
}

function buildManifest(json) {
  const { scripts, devDependencies, dependencies, browser, sideEffects } = JSON.parse(json);
  return [
    scripts?.engine,
    scripts?.preengine,
    scripts?.postengine,
    browser,
    sideEffects,
    ...['binaryen', 'esbuild', 'punycode', 'tr46'].map(
      (key) => dependencies?.[key] ?? devDependencies?.[key]
    ),
  ];
}

function engineChange(files, read, parentRead) {
  if (files.some((f) => inputs.has(f))) return true;
  if (files.some((f) => /^src\/engine\/\w+\.rs$/.test(f))) {
    const modules = [...read('src/engine/mod.rs').matchAll(/^mod (\w+);$/gm)].map(
      (m) => `src/engine/${m[1]}.rs`
    );
    if (files.some((f) => modules.includes(f))) return true;
  }
  return [
    ['package-lock.json', buildPackages],
    ['package.json', buildManifest],
  ].some(
    ([file, build]) =>
      files.includes(file) && !isDeepStrictEqual(build(read(file)), build(parentRead(file)))
  );
}

function changedFiles(run, parent) {
  const fields = run(
    'diff',
    '--cached',
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '-z',
    parent,
    '--'
  ).split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw Error('incomplete staged engine diff');
  const files = [];
  for (let i = 0; i < fields.length; i += 2) {
    const entry = /^:\d{6} \d{6} ([a-f0-9]{40}) ([a-f0-9]{40}) [ADMT]$/.exec(fields[i]);
    const file = fields[i + 1];
    if (!entry || !file) throw Error('invalid staged engine diff');
    if (entry[1] !== entry[2] || artifacts.includes(file)) files.push(file);
  }
  return files;
}

export function parkedEngine(run, parents) {
  const entries = run('ls-files', '--stage', '-z', '--', ...artifacts)
    .split('\0')
    .filter(Boolean);
  const blobs = new Set(entries.map((s) => /^100(?:644|755) [a-f0-9]{40} 0\t(.+)$/.exec(s)?.[1]));
  if (entries.length !== artifacts.length || !artifacts.every((file) => blobs.has(file)))
    return false;
  let stale = false;
  for (const parent of parents) {
    const files = changedFiles(run, parent);
    if (artifacts.some((file) => files.includes(file))) continue;
    if (
      !engineChange(
        files,
        (file) => run('show', ':' + file),
        (file) => run('show', parent + ':' + file)
      )
    )
      return false;
    stale = true;
  }
  return stale;
}
