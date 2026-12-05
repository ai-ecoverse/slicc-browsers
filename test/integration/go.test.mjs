import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('released positional observation and measured frame compile in an external Go consumer', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'released-layout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'consumer.go');
  copyFileSync(join(root, 'test/integration/testdata/released-layout/consumer.go.in'), file);
  const run = spawnSync('go', ['run', file], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('the Go module builds without cgo and its tests pass under the race detector', () => {
  const build = spawnSync('go', ['build', './...'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CGO_ENABLED: '0' },
  });
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  const layouts = spawnSync('go', ['run', './test/integration/testdata/released-engine'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(layouts.status, 0, layouts.stderr);
  const run = spawnSync('go', ['test', '-race', '-count=1', '-json', './test/integration/...'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const events = run.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((event) => event.Test && !event.Test.includes('/'));
  const failed = events.filter((event) => event.Action === 'fail').map((event) => event.Test);
  const passed = events.filter((event) => event.Action === 'pass').length;
  assert.equal(run.status, 0, `${run.stderr}${run.stdout.slice(-20000)}`);
  assert.deepEqual(failed, []);
  assert.ok(passed > 0, 'no Go test ran');
});
