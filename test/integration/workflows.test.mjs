import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, matchesGlob } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyStockGate, verifyStockResults } from './testdata/stock-link/results.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFile(join(root, path), 'utf8');
const ci = await read('.github/workflows/ci.yml');
const pkg = JSON.parse(await read('package.json'));
const release = JSON.parse(await read('.releaserc.json'));
const pipeline = ci.split('\n  stock-clients:\n')[0];
const input = (name) => pipeline.match(new RegExp(`\\n {6}${name}: (.+)\\n`))?.[1];
const block = (name) =>
  pipeline.match(new RegExp(`\\n {6}${name}: \\|\\n((?: {8}.*\\n|\\n)+)`))?.[1] ?? '';
const job = (name) => ci.match(new RegExp(`\\n {2}${name}:\\n((?: {4}.*\\n|\\n)+)`))?.[1] ?? '';

test('CI is one caller of slicc-shared-web pipeline.yml, at the version of the devDependency', async () => {
  assert.deepEqual(await readdir(join(root, '.github')), ['workflows']);
  assert.deepEqual(await readdir(join(root, '.github/workflows')), ['ci.yml']);
  const version = pkg.devDependencies['@ai-ecoverse/slicc-shared-web'];
  assert.match(version, /^3\.\d+\.\d+$/);
  assert.match(
    ci,
    new RegExp(
      `\\njobs:\\n {2}ci:\\n {4}needs: stock-gate\\n {4}if: \\$\\{\\{ !cancelled\\(\\) \\}\\}\\n {4}uses: ai-ecoverse/slicc-shared-web/\\.github/workflows/pipeline\\.yml@v${version.replaceAll('.', '\\.')}\\n {4}secrets: inherit\\n {4}with:\\n`
    )
  );
  assert.equal(ci.match(/uses: ai-ecoverse\/slicc-shared-web\//g).length, 1);
  assert.deepEqual(ci.split('\njobs:\n')[1].match(/^ {2}[a-z-]+:$/gm), [
    '  ci:',
    '  stock-clients:',
    '  stock-gate:',
    '  released:',
    '  crates:',
    '  go:',
    '  engine-artifact:',
  ]);
});

test('the hosted stock clients exercise both engine builds on the pinned link guard', () => {
  const stock = job('stock-clients');
  assert.match(stock, /runs-on: ubuntu-latest/);
  assert.match(stock, /permissions:\n {6}contents: read/);
  assert.match(stock, /binding: \[baseline, candidate\]/);
  assert.match(stock, /repository: ai-ecoverse\/slicc-cli\n {10}ref: [a-f0-9]{40}\n/);
  assert.match(stock, /go mod edit -replace/);
  assert.match(stock, /TestStockLinkContract/);
  assert.match(stock, /shell: bash/);
  assert.match(stock, /go test -count=1 -json[^\n]*\| node [^\n]*results\.mjs/);
  const gate = job('stock-gate');
  assert.match(gate, /if: always\(\)\n {4}needs: stock-clients/);
  assert.match(gate, /timeout-minutes: 2/);
  const early =
    "if: cancelled() || needs.stock-clients.result != 'success' || !needs.stock-clients.outputs.baseline || !needs.stock-clients.outputs.candidate\n        run: exit 1";
  assert.ok(gate.includes(early) && gate.indexOf(early) < gate.indexOf('uses: actions/checkout@'));
  for (const leg of ['baseline', 'candidate']) {
    assert.ok(stock.includes(leg + ': ${{ steps.stock.outputs.' + leg + ' }}'));
    assert.ok(
      job('stock-gate').includes(
        leg.toUpperCase() + '_RECEIPT: ${{ needs.stock-clients.outputs.' + leg + ' }}'
      )
    );
  }
  const lint = block('lint').split('# renovate:')[0];
  const condition = "${{ needs.stock-gate.result == 'success' }}";
  assert.ok(lint.includes(condition));
  for (const status of ['success', 'failure', 'cancelled', 'skipped', ''])
    assert.equal(
      spawnSync('bash', ['-se'], { input: lint.replace(condition, String(status === 'success')) })
        .status,
      status === 'success' ? 0 : 1
    );
});

test('stock receipts require both complete case sets from this run and these engines', async () => {
  const cases = [
    'default-connect',
    'accept-downloads',
    'deny-downloads',
    'cancel-download',
    'playwright-permissions',
    'puppeteer-permissions',
    'page-geometry',
    'playwright-context-cookies',
    'puppeteer-context-cookies',
    'named-browser-session',
  ];
  const suite = 'TestStockLinkContract',
    Package = 'github.com/ai-ecoverse/slicc-cli/test/integration';
  const leaf = cases.map((n) => ({ Test: [suite, n, n].join('/'), Action: 'pass', Package }));
  const allowed = {
    decision: 'allow',
    publications: 2,
    browserBound: true,
    method: 'Browser.getVersion',
    detached: true,
  };
  const refused = {
    decision: 'refuse',
    publications: 0,
    browserBound: false,
    method: null,
    detached: null,
  };
  const oldSchema = { $defs: { proof: { properties: {} } } },
    newSchema = { $defs: { proof: { properties: { browserTarget: {} } } } };
  const evidence = {
    Package,
    Test: suite + '/named-browser-session',
    Action: 'output',
    Output:
      '    stock_contract_test.go:42: stock-named-observed: ' + JSON.stringify(allowed) + '\n',
  };
  const lines = (arr, extra = [evidence]) =>
    [...arr, ...extra, { Package, Test: suite, Action: 'pass' }, { Package, Action: 'pass' }].map(
      (v) => JSON.stringify(v)
    );
  const ok = await verifyStockResults(lines(leaf));
  assert.deepEqual(ok.namedBrowser, allowed);
  for (const supplied of [
    [],
    [evidence, evidence],
    [{ ...evidence, Test: suite }],
    [{ ...evidence, Output: evidence.Output.replace('Browser.getVersion', 'other') }],
  ])
    await assert.rejects(verifyStockResults(lines(leaf, supplied)));
  for (const arr of [
    [],
    ...leaf.map((_, i) => leaf.filter((__, j) => j !== i)),
    [...leaf, leaf[0]],
    ...['fail', 'skip'].map((Action) => [{ ...leaf[0], Action }, ...leaf.slice(1)]),
  ])
    await assert.rejects(verifyStockResults(lines(arr)));
  await assert.rejects(verifyStockResults(lines(leaf).slice(0, -1)));
  const env = {
    STOCK_RESULT: 'success',
    SOURCE: '1'.repeat(40),
    BASE: '2'.repeat(40),
    GITHUB_RUN_ID: '360',
    GITHUB_RUN_ATTEMPT: '2',
  };
  const make = (leg) => ({
    leg,
    source: env.SOURCE,
    binding: leg === 'baseline' ? env.BASE : env.SOURCE,
    run: '360',
    attempt: '2',
    digest: (leg === 'baseline' ? 'a' : 'b').repeat(64),
    bytes: leg === 'baseline' ? 'checked-in' : 'linux-rebuild',
    cases: ok.cases,
    namedBrowser: leg === 'baseline' ? refused : allowed,
  });
  for (const leg of ['baseline', 'candidate'])
    env[leg.toUpperCase() + '_RECEIPT'] = JSON.stringify(make(leg));
  const gate = (values) => verifyStockGate(values, oldSchema);
  assert.doesNotThrow(() => gate(env));
  assert.throws(() => verifyStockGate(env, newSchema));
  assert.doesNotThrow(() =>
    verifyStockGate(
      { ...env, BASELINE_RECEIPT: JSON.stringify({ ...make('baseline'), namedBrowser: allowed }) },
      newSchema
    )
  );
  for (const status of ['failure', 'skipped', 'cancelled', ''])
    assert.throws(() => gate({ ...env, STOCK_RESULT: status }));
  for (const leg of ['baseline', 'candidate']) {
    const k = leg.toUpperCase() + '_RECEIPT';
    assert.throws(() => gate({ ...env, [k]: '' }));
    for (const change of [
      { run: '359' },
      { attempt: '1' },
      { source: env.BASE },
      { binding: '3'.repeat(40) },
      { digest: 'absent' },
      { cases: ok.cases.slice(1) },
      { cases: [...ok.cases.slice(1), ok.cases[1]] },
      { namedBrowser: undefined },
      { namedBrowser: leg === 'baseline' ? allowed : refused },
      { namedBrowser: { ...make(leg).namedBrowser, publications: leg === 'baseline' ? 1 : 0 } },
      { namedBrowser: { ...make(leg).namedBrowser, browserBound: leg === 'baseline' } },
      { namedBrowser: { ...make(leg).namedBrowser, method: 'unverified' } },
      { namedBrowser: { ...make(leg).namedBrowser, detached: false } },
    ])
      assert.throws(() => gate({ ...env, [k]: JSON.stringify({ ...make(leg), ...change }) }));
  }
});

test('CI runs on pull requests, merge groups and pushes to main with the pipeline permissions, and cancels only a superseded pull request run', () => {
  const head = ci.split('\njobs:\n')[0];
  assert.match(
    head,
    /\non:\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n {2}merge_group:\n {2}push:\n {4}branches: \[main\]\n\n/
  );
  assert.match(
    head,
    /\nconcurrency:\n {2}group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/
  );
  assert.deepEqual(
    head
      .match(/\npermissions:\n((?: {2}.*\n)+)/)[1]
      .trim()
      .split(/\n\s*/)
      .sort(),
    [
      'actions: read',
      'attestations: write',
      'contents: write',
      'id-token: write',
      'issues: write',
      'pull-requests: write',
      'statuses: write',
    ]
  );
  assert.doesNotMatch(
    ci,
    /workflow_dispatch|schedule:|workflow_run|inputs\.|vars\.|CERT_|\bcert[-:]/
  );
});

test('the pipeline runs on its own runners with the repo lint, keeps every job but its release on its default Node 24, and nothing after its release', () => {
  for (const name of [
    'runs-on',
    'node-version',
    'release-node-version',
    'test',
    'after-release',
    'release-secrets',
    'deploy',
    'deploy-secrets',
    'node-options',
    'require-tests',
  ])
    assert.equal(input(name), undefined, name);
  assert.doesNotMatch(pipeline, /runs-on/);
  assert.equal(input('shards'), '5');
  assert.equal(input('timeout-minutes'), '45');
  assert.equal(pkg.engines.node, '>=24.20');
  assert.deepEqual(ci.split('\n  released:\n')[1].match(/node-version: .*/g), [
    'node-version: 24',
    'node-version: 24',
  ]);
  const lint = block('lint');
  assert.match(
    lint,
    /# renovate: datasource=github-releases depName=golangci\/golangci-lint\n {8}GOLANGCI_LINT=v\d+\.\d+\.\d+\n/
  );
  assert.match(lint, /rustup show active-toolchain/);
  const guardCoverage =
    "timeout -k 10s 15m node scripts/guard-coverage-ci.mjs '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}'";
  assert.ok(lint.split('\n').some((line) => line.trim() === guardCoverage));
  assert.ok(lint.indexOf(guardCoverage) < lint.lastIndexOf('npm run lint'));
  assert.match(pkg.scripts.lint, /npm run engine && git diff --exit-code -- \$artifacts/);
  assert.ok(
    pkg.scripts.lint.includes(
      "artifacts='engine/engine.wasm engine/engine-wasm.mjs protected.mjs engine/engine-js.mjs protected-js.mjs'"
    )
  );
  assert.match(lint, /npm run lint\n$/);
  assert.match(pkg.scripts.lint, /GOOS=darwin go vet \.\/\.\.\. && GOOS=windows go vet \.\/\.\.\./);
  for (const features of ['--no-default-features', '--features serde', '--all-features'])
    assert.ok(
      pkg.scripts.lint.includes(`cargo check --target wasm32-wasip1 ${features}`),
      features
    );
  assert.match(block('review-prompt'), /^ {8}SLICC-BROWSERS\n/);
});

test('npm test runs every test-glob file in exactly one node --test call, so the shards split them all', () => {
  assert.equal(input('test-glob'), 'test/integration/*.test.mjs');
  assert.doesNotMatch(pkg.scripts.test, /NODE_OPTIONS|npm run/);
  const calls = pkg.scripts.test.split('; ').filter((part) => part.startsWith('node --test '));
  assert.equal(calls.length, 2);
  const named = calls.flatMap((call) =>
    call.split(' ').filter((word) => word.endsWith('.test.mjs'))
  );
  assert.equal(new Set(named).size, named.length, 'a file is named twice');
  const files = globSync(input('test-glob'), { cwd: root }).sort();
  assert.deepEqual([...named].sort(), files);
  assert.ok(files.includes('test/integration/go.test.mjs'));
  assert.ok(files.includes('test/integration/cargo.test.mjs'));
  assert.ok(files.includes('test/integration/validate.test.mjs'));
  for (const name of ['playwright', 'puppeteer'])
    assert.equal(pkg.devDependencies[name], undefined, name);
  assert.match(pkg.devDependencies['playwright-core'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['puppeteer-core'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['@ai-ecoverse/slicc-cdp'], /^\d+\.\d+\.\d+$/);
  for (const name of Object.keys(pkg.scripts)) assert.doesNotMatch(name, /^test:(guard|gates)/);
});

test('a failed test batch still runs the other batch and exits nonzero', () => {
  for (const [first, second] of [
    [0, 0],
    [3, 0],
    [0, 4],
    [3, 4],
  ]) {
    const stub =
      'node() { echo "$2"; case "$2" in --test-concurrency=1) return ' +
      first +
      ';; --test-concurrency=2) return ' +
      second +
      ';; *) return 99;; esac; }; ';
    const out = spawnSync('sh', ['-c', stub + pkg.scripts.test], { encoding: 'utf8' });
    assert.deepEqual(out.stdout.trim().split('\n'), [
      '--test-concurrency=1',
      '--test-concurrency=2',
    ]);
    assert.equal(out.status, second || first);
  }
});

test('every integration test file but chromium-launch, gates and workflows is a strict row for the flaky hunter, which keeps the default globs and its default retry', () => {
  assert.equal(input('flaky-retry'), undefined);
  const strict = block('strict-tests')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(strict.includes('**/*guard*.test.*'));
  assert.ok(strict.includes('**/*security*.test.*'));
  const files = globSync(input('test-glob'), { cwd: root }).sort();
  assert.ok(files.includes('test/integration/guard-runner.test.mjs'));
  assert.deepEqual(
    files.filter((file) => !strict.some((glob) => matchesGlob(file, glob))),
    [
      'test/integration/chromium-launch.test.mjs',
      'test/integration/gates.test.mjs',
      'test/integration/workflows.test.mjs',
    ]
  );
});

test('semantic-release cuts versions from main alone and publishes npm from ci.yml with provenance', () => {
  assert.deepEqual(release.branches, ['main']);
  assert.equal(release.tagFormat, 'v${version}');
  assert.deepEqual(release.plugins, [
    '@semantic-release/commit-analyzer',
    './scripts/major-guard.mjs',
    '@semantic-release/release-notes-generator',
    '@semantic-release/npm',
    '@semantic-release/github',
  ]);
  assert.equal(pkg.fledgling.workflow, 'ci.yml');
  assert.equal(pkg.fledgling.repo, 'ai-ecoverse/slicc-browsers');
  assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
  assert.equal(pkg.version, '0.0.0');
});

test('npm publish stamps the release version into Cargo.toml and guard-vectors.json, and never publishes 0.0.0', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slicc-browsers-stamp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  for (const file of ['Cargo.toml', 'guard-vectors.json', 'scripts/set-crate-version.mjs'])
    cpSync(join(root, file), join(dir, file));
  const stamp = (version) => {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'stamp',
        version,
        scripts: { prepublishOnly: pkg.scripts.prepublishOnly },
      })
    );
    return spawnSync('npm', ['run', '--silent', 'prepublishOnly'], { cwd: dir, encoding: 'utf8' });
  };
  const refused = stamp('0.0.0');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing to stamp crate version "0\.0\.0"/);
  const stamped = stamp('1.42.7');
  assert.equal(stamped.status, 0, stamped.stderr);
  assert.match(readFileSync(join(dir, 'Cargo.toml'), 'utf8'), /^version = "1\.42\.7"$/m);
  assert.equal(
    JSON.parse(readFileSync(join(dir, 'guard-vectors.json'), 'utf8')).setVersion,
    '1.42.7'
  );
});

test('the crate and the Go module follow only a new release tag on main', () => {
  assert.match(job('released'), /needs: ci\n/);
  assert.match(
    job('released'),
    /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n/
  );
  assert.match(job('released'), /git tag --points-at HEAD --list 'v\*'/);
  for (const name of ['crates', 'go']) {
    assert.match(job(name), /needs: released\n/, name);
    assert.match(job(name), /if: needs\.released\.outputs\.version != ''\n/, name);
  }
  for (const name of ['released', 'crates', 'go'])
    assert.match(job(name), /\n {4}permissions:\n/, name);
  assert.match(job('crates'), /id-token: write/);
  assert.match(job('crates'), /uses: rust-lang\/crates-io-auth-action@/);
  assert.match(
    job('crates'),
    /node scripts\/set-crate-version\.mjs "\$VERSION"\n(?: {10}.*\n)* {10}if cargo publish --allow-dirty /
  );
  assert.match(
    job('go'),
    /GOPROXY=https:\/\/proxy\.golang\.org GOFLAGS=-mod=mod go list -m "\$MODULE@\$TAG"/
  );
  assert.match(job('go'), /https:\/\/pkg\.go\.dev\/fetch\/\$MODULE@\$TAG/);
  assert.doesNotMatch(job('go'), /id-token|contents: write/);
});

test('the crates job takes only the crates.io 429 for too many versions of the crate in 24 hours as a warning, and fails on every other publish error', (t) => {
  const step = job('crates')
    .split(/\n {6}- /)
    .find((part) => part.includes('cargo publish'));
  assert.doesNotMatch(step, /\n {8}shell:/);
  const script = step.match(/\n {8}run: \|\n((?: {10}.*\n|\n)+)/)[1].replace(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'slicc-browsers-crates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'bin'));
  cpSync(join(root, 'scripts/set-crate-version.mjs'), join(dir, 'scripts/set-crate-version.mjs'));
  writeFileSync(join(dir, 'step.sh'), script);
  writeFileSync(
    join(dir, 'bin', 'cargo'),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$CARGO_ARGS"\nprintf \'%s\\n\' "$CARGO_OUT" >&2\nexit "$CARGO_STATUS"\n',
    { mode: 0o755 }
  );
  const publish = (status, out, version = '1.42.7') => {
    for (const file of ['Cargo.toml', 'guard-vectors.json'])
      cpSync(join(root, file), join(dir, file));
    const run = spawnSync('bash', ['-e', 'step.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
        VERSION: version,
        CARGO_ARGS: join(dir, 'cargo-args'),
        CARGO_STATUS: String(status),
        CARGO_OUT: out,
      },
    });
    return { ...run, output: run.stdout + run.stderr };
  };
  const failed = (status, cause) =>
    `    Uploading slicc-browsers v1.42.7 (${dir})\nerror: failed to publish slicc-browsers v1.42.7 to registry at https://crates.io\n\nCaused by:\n  the remote server responded with an error (status ${status}): ${cause}`;
  const daily = 'You have published too many versions of this crate in the last 24 hours';
  const warning =
    '::warning::slicc-browsers 1.42.7 is skipped on crates.io: 429, too many versions of this crate in the last 24 hours; the next release publishes the newest crate';

  const published = publish(0, '    Published slicc-browsers v1.42.7 at registry `crates-io`');
  assert.equal(published.status, 0, published.stderr);
  assert.match(published.output, /Published slicc-browsers v1\.42\.7/);
  assert.doesNotMatch(published.output, /::warning::/);
  assert.match(readFileSync(join(dir, 'Cargo.toml'), 'utf8'), /^version = "1\.42\.7"$/m);
  assert.equal(readFileSync(join(dir, 'cargo-args'), 'utf8'), 'publish --allow-dirty\n');

  const limited = publish(101, failed('429 Too Many Requests', daily));
  assert.equal(limited.status, 0, limited.stderr);
  assert.ok(limited.output.includes(failed('429 Too Many Requests', daily)));
  assert.equal(limited.stdout.trimEnd().split('\n').at(-1), warning);

  for (const out of [
    failed(
      '429 Too Many Requests',
      'You have published too many updates to existing crates in a short period of time'
    ),
    failed(
      '429 Too Many Requests',
      'You have published too many new crates in a short period of time'
    ),
    failed('500 Internal Server Error', daily),
    failed('403 Forbidden', "this crate exists but you don't seem to be an owner"),
    `error: failed to verify package tarball\n${daily}`,
  ]) {
    const refused = publish(101, out);
    assert.notEqual(refused.status, 0, out);
    assert.ok(refused.output.includes(out), out);
    assert.doesNotMatch(refused.output, /::warning::/, out);
  }

  const stamped = publish(0, '', '0.0.0');
  assert.notEqual(stamped.status, 0);
  assert.match(stamped.stderr, /refusing to stamp crate version "0\.0\.0"/);
  assert.equal(readFileSync(join(dir, 'cargo-args'), 'utf8').trimEnd().split('\n').length, 7);
});

test('a failed Linux byte comparison publishes all canonical artifacts for recovery', () => {
  const recovery = job('engine-artifact');
  assert.match(recovery, /needs: ci/);
  assert.ok(recovery.includes('ref: ${{ github.event.pull_request.head.sha || github.sha }}'));
  assert.ok(recovery.includes('git rev-parse HEAD HEAD^{tree}'));
  assert.match(recovery, /npm ci && npm run engine/);
  assert.match(
    recovery,
    /git diff --quiet -- engine\/engine\.wasm engine\/engine-wasm\.mjs protected\.mjs engine\/engine-js\.mjs protected-js\.mjs/
  );
  assert.match(
    recovery,
    /engine\/engine-wasm\.mjs\n +protected\.mjs\n +engine\/engine-js\.mjs\n +protected-js\.mjs/
  );
  assert.match(recovery, /failure\(\) && steps\.compare\.outcome == 'failure'/);
  assert.match(recovery, /uses: actions\/upload-artifact@[a-f0-9]{40}/);
  assert.match(recovery, /if-no-files-found: error/);
});

test('the workflow has no comments but renovate annotations', () => {
  for (const line of ci.split('\n')) if (/^\s*#/.test(line)) assert.match(line, /^\s*# renovate: /);
});

test('README.md stays within 20,000 characters', async () => {
  assert.ok([...(await read('README.md'))].length <= 20000);
});
