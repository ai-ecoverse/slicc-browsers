import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, matchesGlob } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, '.bb-env-setup.sh');
const lock = '{"name":"x","lockfileVersion":3,"packages":{}}\n';
const install = 'npm install --prefer-offline --no-audit --no-fund';
const ci = 'npm ci --no-audit --no-fund';

const stubs = {
  mktemp: '[ -z "${STUB_MKTEMP_FAIL:-}" ] || exit 1\nexec /usr/bin/mktemp "$@"',
  rm: 'echo "rm $*" >>"$STUB_LOG"\nexec /bin/rm "$@"',
  uname: 'echo "${STUB_UNAME:-Darwin}"',
  stat: 'case "$3" in ${STUB_FAR:-//}) echo 2 ;; *) echo 1 ;; esac',
  cmp: 'echo "cmp $*" >>"$STUB_LOG"\nexec /usr/bin/cmp "$@"',
  df: 'echo "Filesystem 512-blocks Used Available Capacity Mounted on"\necho "/dev/disk1s1 1 1 1 1% ${STUB_MP:-/stubmp}"',
  mount: [
    'echo "/dev/disk1 on /other (apfs, local, journaled)"',
    'echo "/dev/disk1s1 on ${STUB_MP:-/stubmp} (${STUB_FS:-apfs}, local, journaled)"',
  ].join('\n'),
  cp: [
    'echo "cp $*" >>"$STUB_LOG"',
    'if [ -n "${STUB_CP_FAIL:-}" ]; then mkdir -p "$4"; touch "$4/partial"; echo "cp: clonefile failed" >&2; exit 1; fi',
    'exec /bin/cp -R "$3" "$4"',
  ].join('\n'),
  npm: [
    'echo "npm $*" >>"$STUB_LOG"',
    'case "$1" in',
    '  install) echo rewritten >>package-lock.json; touch node_modules/.installed ;;',
    '  ci) mkdir -p node_modules; touch node_modules/.from-ci ;;',
    'esac',
    'case " ${STUB_NPM_FAIL:-} " in *" $1 "*) echo "npm error lifecycle script failed"; exit 1 ;; esac',
  ].join('\n'),
};

const cleanEnv = (extra = {}) => {
  const env = {};
  for (const [key, value] of Object.entries(process.env))
    if (!/^(CI|NODE_ENV)$|^(BB|GIT|STUB)_/.test(key)) env[key] = value;
  return { ...env, ...extra };
};

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8', env: cleanEnv() }
  );

const modules = (dir, name, state) => {
  if (state === 'none') return;
  mkdirSync(join(dir, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/dep/index.js'), `${name}\n`);
  if (state === 'finished') writeFileSync(join(dir, 'node_modules/.package-lock.json'), lock);
};

const setup = (
  t,
  { mainModules = 'finished', mainLock = lock, wtLock = lock, others = {} } = {}
) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bb-env-setup-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, 'main');
  const wt = join(dir, 'wt');
  const bin = join(dir, 'bin');
  mkdirSync(main);
  writeFileSync(join(main, 'package-lock.json'), lock);
  writeFileSync(join(main, '.gitignore'), 'node_modules/\n');
  git(main, 'init', '-q');
  git(main, 'add', 'package-lock.json', '.gitignore');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  for (const [name, other] of Object.entries(others)) {
    const path = join(dir, name);
    git(main, 'worktree', 'add', '-q', '--detach', path);
    if (other.lock !== undefined) writeFileSync(join(path, 'package-lock.json'), other.lock);
    modules(path, name, other.modules ?? 'finished');
  }
  modules(main, 'main', mainModules);
  if (mainLock !== lock) writeFileSync(join(main, 'package-lock.json'), mainLock);
  if (wtLock !== lock) writeFileSync(join(wt, 'package-lock.json'), wtLock);
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(dir, 'calls.log');
  const run = (extra = {}, cwd = wt) => {
    writeFileSync(log, '');
    const r = spawnSync('bash', [script], {
      cwd,
      encoding: 'utf8',
      env: cleanEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, STUB_LOG: log, ...extra }),
    });
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return {
      ...r,
      calls: lines.filter((line) => !/^(rm|cmp) /.test(line)),
      rms: lines.filter((line) => line.startsWith('rm ')),
      cmps: lines.filter((line) => line.startsWith('cmp ')),
    };
  };
  return { dir, main, wt, run };
};

const lockRestored = (wt) => {
  assert.equal(readFileSync(join(wt, 'package-lock.json'), 'utf8'), lock);
  assert.equal(git(wt, 'status', '--porcelain'), '');
};

test('.bb-env-setup.sh clones the main checkout node_modules on APFS, reconciles it with npm install and restores the lockfile', (t) => {
  const { main, wt, run } = setup(t);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `.bb-env-setup.sh: cloned node_modules from ${main}\n`);
  assert.deepEqual(r.calls, [`cp -c -R ${main}/node_modules node_modules`, install]);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
  assert.ok(!r.rms.some((line) => line.includes('/dev/null')));
  lockRestored(wt);
});

test('.bb-env-setup.sh clones on an APFS volume whose mount point contains spaces', (t) => {
  const { main, wt, run } = setup(t);
  const r = run({ STUB_MP: '/Volumes/My Disk' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [`cp -c -R ${main}/node_modules node_modules`, install]);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
});

for (const [what, opts, env] of [
  ['off macOS', {}, { STUB_UNAME: 'Linux' }],
  ['on a volume that is not APFS', {}, { STUB_FS: 'hfs' }],
  ['on a spaced mount point that is not APFS', {}, { STUB_FS: 'hfs', STUB_MP: '/Volumes/My Disk' }],
  ['when the main checkout is on another volume', {}, { STUB_FAR: '*/main/node_modules' }],
  ['when the lockfiles differ', { wtLock: `${lock} ` }, {}],
  ['when the main checkout has no node_modules', { mainModules: 'none' }, {}],
  ['when the main checkout install never finished', { mainModules: 'unfinished' }, {}],
]) {
  test(`.bb-env-setup.sh runs npm ci and does not clone ${what}`, (t) => {
    const { wt, run } = setup(t, opts);
    const r = run(env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(r.calls, [ci]);
    assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
  });
}

test('.bb-env-setup.sh does not clone into a worktree that already has node_modules', (t) => {
  const { wt, run } = setup(t);
  mkdirSync(join(wt, 'node_modules'));
  writeFileSync(join(wt, 'node_modules/own'), '');
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [ci]);
  assert.ok(existsSync(join(wt, 'node_modules/own')));
  assert.ok(!existsSync(join(wt, 'node_modules/dep')));
});

const moved = `${lock} `;

test('.bb-env-setup.sh clones from another worktree with a matching lockfile when the main checkout has moved on', (t) => {
  const { dir, wt, run } = setup(t, { mainLock: moved, others: { 'other wt': {} } });
  const src = join(dir, 'other wt');
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `.bb-env-setup.sh: cloned node_modules from ${src}\n`);
  assert.deepEqual(r.calls, [`cp -c -R ${src}/node_modules node_modules`, install]);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'other wt\n');
  lockRestored(wt);
});

test('.bb-env-setup.sh skips a worktree whose install never finished', (t) => {
  const { dir, wt, run } = setup(t, {
    mainLock: moved,
    others: { half: { modules: 'unfinished' }, done: {} },
  });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [`cp -c -R ${join(dir, 'done')}/node_modules node_modules`, install]);
  assert.ok(!r.cmps.some((line) => line.includes(join(dir, 'half'))));
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'done\n');
});

test('.bb-env-setup.sh never uses the checkout it runs in as the source', (t) => {
  const { dir, main, run } = setup(t, { mainModules: 'none', others: { other: {} } });
  const r = run({}, main);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [`cp -c -R ${join(dir, 'other')}/node_modules node_modules`, install]);
  assert.ok(!r.cmps.some((line) => line.includes(`${main}/`)));
});

test('.bb-env-setup.sh runs npm ci when no checkout has a matching lockfile', (t) => {
  const { dir, run } = setup(t, {
    mainLock: moved,
    others: { other: { lock: `${lock}  ` } },
  });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, [ci]);
  assert.deepEqual(
    [...new Set(r.cmps)].sort(),
    ['main', 'other'].map((name) => `cmp -s package-lock.json ${join(dir, name)}/package-lock.json`)
  );
});

test('.bb-env-setup.sh skips a matching worktree on another device', (t) => {
  const { run } = setup(t, { mainLock: moved, others: { 'other wt': {} } });
  const r = run({ STUB_FAR: '*/other wt/node_modules' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, [ci]);
});

test('.bb-env-setup.sh removes a failed clone and falls back to npm ci', (t) => {
  const { main, wt, run } = setup(t);
  const r = run({ STUB_CP_FAIL: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stderr,
    `.bb-env-setup.sh: cloning ${main}/node_modules failed, running npm ci: cp: clonefile failed\n`
  );
  assert.deepEqual(r.calls, [`cp -c -R ${main}/node_modules node_modules`, ci]);
  assert.ok(!existsSync(join(wt, 'node_modules/partial')));
  assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
});

test('.bb-env-setup.sh keeps the clone, restores the lockfile and exits 0 when npm install fails after it', (t) => {
  const { main, wt, run } = setup(t);
  const r = run({ STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stderr,
    `.bb-env-setup.sh: '${install}' failed:\nnpm error lifecycle script failed\n.bb-env-setup.sh: kept node_modules cloned from ${main}; run 'npm install' by hand\n`
  );
  assert.deepEqual(r.calls, [`cp -c -R ${main}/node_modules node_modules`, install]);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  lockRestored(wt);
});

test('.bb-env-setup.sh shows the npm ci output and exits 0 when npm ci fails', (t) => {
  const { run } = setup(t, { mainModules: 'none' });
  const r = run({ STUB_NPM_FAIL: 'ci' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stderr,
    `.bb-env-setup.sh: '${ci}' failed:\nnpm error lifecycle script failed\n.bb-env-setup.sh: npm ci failed; run it by hand\n`
  );
});

test('.bb-env-setup.sh still installs, and removes nothing, when mktemp fails', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_MKTEMP_FAIL: '1', STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stderr,
    new RegExp(`^\\.bb-env-setup\\.sh: '${install}' failed:\\n\\.bb-env-setup`)
  );
  assert.deepEqual(r.rms, []);
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
  lockRestored(wt);
});

test('.bb-env-setup.sh installs nothing under CI', (t) => {
  const { wt, run } = setup(t);
  const r = run({ CI: 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, []);
  assert.ok(!existsSync(join(wt, 'node_modules')));
});

test('.bb-env-setup.sh is neither shipped in the package nor run by npm scripts, hooks or CI', () => {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  assert.ok(
    !pkg.files.some((entry) => entry.includes('bb-env') || matchesGlob('.bb-env-setup.sh', entry))
  );
  for (const [name, body] of Object.entries(pkg.scripts))
    assert.doesNotMatch(body, /\.bb-env-setup\.sh/, name);
  for (const path of ['.github/workflows/ci.yml', 'lefthook.yml', 'biome.json'])
    assert.doesNotMatch(read(path), /\.bb-env-setup\.sh/, path);
});
