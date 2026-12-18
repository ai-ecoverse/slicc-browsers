import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function shipped(files) {
  const all = files.flatMap((entry) =>
    statSync(join(root, entry)).isDirectory()
      ? readdirSync(join(root, entry), { recursive: true })
          .map((name) => join(entry, name))
          .filter((name) => statSync(join(root, name)).isFile())
      : [entry]
  );
  return new Map(all.map((file) => [file, readFileSync(join(root, file), 'utf8')]));
}

async function bareImports(sources) {
  const found = new Map();
  await build({
    entryPoints: [...sources.keys()].filter((file) => /\.[cm]?js$/.test(file)),
    absWorkingDir: root,
    outdir: 'out',
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    plugins: [
      {
        name: 'bare-imports',
        setup(context) {
          context.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === 'entry-point')
              return { path: args.path.replace(/^\.\//, ''), namespace: 'shipped' };
            if (!/^(?:\.|\/|node:)/.test(args.path))
              found.set(args.importer, [...(found.get(args.importer) ?? []), args.path]);
            return { path: args.path, external: true };
          });
          context.onLoad({ filter: /.*/, namespace: 'shipped' }, (args) => ({
            contents: sources.get(args.path),
            loader: 'js',
          }));
        },
      },
    ],
  });
  return found;
}

const packageName = (specifier) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

function problems(manifest, imports) {
  const out = [];
  for (const field of ['dependencies', 'optionalDependencies'])
    for (const name of Object.keys(manifest[field] ?? {})) out.push(`${field}: ${name}`);
  for (const [file, specifiers] of imports)
    for (const specifier of specifiers) {
      const name = packageName(specifier);
      if (manifest.peerDependencies?.[name] === undefined)
        out.push(`${file}: ${specifier} is not a peer dependency`);
      else if (manifest.peerDependenciesMeta?.[name]?.optional !== true)
        out.push(`${file}: ${specifier} is not an optional peer`);
      else if (!/^\d+\.\d+\.\d+$/.test(manifest.devDependencies?.[name] ?? ''))
        out.push(`${file}: ${specifier} is not a pinned devDependency`);
    }
  return out;
}

const sources = shipped(pkg.files);
const imports = await bareImports(sources);

test('the npm package has no runtime dependencies and imports only optional peers', () => {
  assert.ok(sources.has('fixture-server.mjs') && sources.has('guard-runner.mjs'));
  assert.ok(imports.get('fixture-server.mjs')?.includes('ws'));
  assert.deepEqual(problems(pkg, imports), []);
});

test('a runtime dependency or an undeclared bare import fails the check', async () => {
  const manifests = [
    [(m) => Object.assign(m, { dependencies: { ws: m.devDependencies.ws } }), 'dependencies: ws'],
    [
      (m) => Object.assign(m, { optionalDependencies: { ws: '8.0.0' } }),
      'optionalDependencies: ws',
    ],
    [(m) => delete m.peerDependencies?.ws, 'fixture-server.mjs: ws is not a peer dependency'],
    [(m) => delete m.peerDependenciesMeta?.ws, 'fixture-server.mjs: ws is not an optional peer'],
    [(m) => delete m.devDependencies?.ws, 'fixture-server.mjs: ws is not a pinned devDependency'],
  ];
  for (const [mutate, expected] of manifests) {
    const manifest = structuredClone(pkg);
    mutate(manifest);
    assert.ok(problems(manifest, imports).includes(expected), expected);
  }
  const added = [
    "import 'left-pad';\n",
    "export * from '@scope/pad/sub';\n",
    "import('right-pad');\n",
    "import 'fs';\n",
    "import 'node:path';\n",
    "import './guard-driver.mjs';\n",
  ];
  const mutated = new Map(sources);
  mutated.set('guard-runner.mjs', `${added.join('')}${sources.get('guard-runner.mjs')}`);
  assert.deepEqual(
    problems(pkg, await bareImports(mutated)).sort(),
    ['@scope/pad/sub', 'fs', 'left-pad', 'right-pad'].map(
      (specifier) => `guard-runner.mjs: ${specifier} is not a peer dependency`
    )
  );
});

test('a clean npm install adds only this package, the runner loads, and the fixture needs only ws', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-browsers-consumer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const npm = (cwd, ...args) => {
    const out = spawnSync(
      'npm',
      [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'],
      { cwd, encoding: 'utf8', timeout: 60000 }
    );
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  const tarball = join(dir, npm(root, 'pack', '--pack-destination', dir));
  const consumer = join(dir, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"name":"consumer","private":true}\n');
  npm(consumer, 'install', tarball);
  const modules = join(consumer, 'node_modules');
  assert.deepEqual(
    readdirSync(modules).filter((name) => !name.startsWith('.')),
    ['@ai-ecoverse']
  );
  assert.deepEqual(readdirSync(join(modules, '@ai-ecoverse')), ['slicc-browsers']);
  const probe = () =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "await import('@ai-ecoverse/slicc-browsers/guard-runner');",
          "console.log('runner');",
          "const { fixtureServer } = await import('@ai-ecoverse/slicc-browsers/fixture');",
          'const fixture = await fixtureServer();',
          'await fixture.close();',
          "console.log('fixture');",
        ].join('\n'),
      ],
      { cwd: consumer, encoding: 'utf8', timeout: 60000 }
    );
  const bare = probe();
  assert.notEqual(bare.status, 0);
  assert.equal(bare.stdout, 'runner\n');
  assert.match(
    bare.stderr,
    /\[ERR_MODULE_NOT_FOUND\]: Cannot find package 'ws' imported from \S+fixture-server\.mjs/
  );
  cpSync(join(root, 'node_modules/ws'), join(modules, 'ws'), { recursive: true });
  const peer = probe();
  assert.equal(peer.status, 0, peer.stderr);
  assert.equal(peer.stdout, 'runner\nfixture\n');
});
