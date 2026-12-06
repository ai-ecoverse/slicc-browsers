import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const suite = 'TestStockLinkContract';
const pkg = 'github.com/ai-ecoverse/slicc-cli/test/integration';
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

function verifyNamedBrowser(row, decision) {
  assert.ok(['allow', 'refuse'].includes(decision));
  const allow = decision === 'allow';
  assert.ok(Number.isSafeInteger(row?.publications));
  assert.ok(allow ? row.publications > 0 : row.publications === 0);
  assert.deepEqual(row, {
    decision,
    publications: row.publications,
    browserBound: allow,
    method: allow ? 'Browser.getVersion' : null,
    detached: allow ? true : null,
  });
}

export async function verifyStockResults(lines, report) {
  const passed = new Set(),
    expected = new Set(cases.map((n) => `${suite}/${n}/${n}`));
  let suitePassed = false,
    packagePassed = false,
    namedBrowser;
  for await (const line of lines) {
    const { Package, Test, Action, Output } = JSON.parse(line);
    if ((Action === 'output' || Action === 'build-output') && Output) report?.(Output.trimEnd());
    if (Package !== pkg) continue;
    if (Action === 'output' && Test === suite + '/named-browser-session') {
      const m = Output?.match(/^\s*\S+:[0-9]+: stock-named-observed: (\{.*\})\s*$/);
      if (m) {
        assert.equal(namedBrowser, undefined, 'duplicate named session result');
        namedBrowser = JSON.parse(m[1]);
        verifyNamedBrowser(namedBrowser, namedBrowser.decision);
      }
    }
    if (Action === 'fail' || Action === 'skip') throw Error(`${Test ?? Package}: ${Action}`);
    if (Action !== 'pass') continue;
    if (expected.has(Test)) {
      assert.ok(!passed.has(Test), 'duplicate ' + Test);
      passed.add(Test);
    }
    if (Test === suite) suitePassed = true;
    if (!Test) packagePassed = true;
  }
  assert.deepEqual(passed, expected);
  assert.ok(suitePassed && packagePassed, 'missing suite or package result');
  assert.ok(namedBrowser, 'missing named session evidence');
  return { cases: [...passed].map((t) => t.split('/')[1]).sort(), namedBrowser };
}

export function verifyStockGate(env, baselineSchema) {
  assert.equal(env.STOCK_RESULT, 'success');
  assert.match(env.GITHUB_RUN_ID, /^[1-9]\d*$/);
  assert.match(env.GITHUB_RUN_ATTEMPT, /^[1-9]\d*$/);
  for (const leg of ['baseline', 'candidate']) {
    const r = JSON.parse(env[leg.toUpperCase() + '_RECEIPT']);
    assert.equal(r.leg, leg);
    assert.match(r.source, /^[0-9a-f]{40}$/);
    assert.equal(r.source, env.SOURCE);
    assert.match(r.binding, /^[0-9a-f]{40}$/);
    assert.equal(r.binding, leg === 'baseline' ? env.BASE : env.SOURCE);
    assert.equal(r.run, env.GITHUB_RUN_ID);
    assert.equal(r.attempt, env.GITHUB_RUN_ATTEMPT);
    assert.match(r.digest, /^[0-9a-f]{64}$/);
    assert.ok(
      leg === 'baseline'
        ? r.bytes === 'checked-in'
        : ['checked-in', 'linux-rebuild'].includes(r.bytes)
    );
    assert.deepEqual(r.cases, [...cases].sort());
    verifyNamedBrowser(
      r.namedBrowser,
      leg === 'candidate' || Object.hasOwn(baselineSchema.$defs.proof.properties, 'browserTarget')
        ? 'allow'
        : 'refuse'
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (process.argv[2] === 'gate') {
    assert.match(env.BASE, /^[0-9a-f]{40}$/);
    const schema = JSON.parse(
      execFileSync('git', ['show', env.BASE + ':schema/engine-vectors.schema.json'], {
        encoding: 'utf8',
      })
    );
    verifyStockGate(env, schema);
  } else {
    const completed = await verifyStockResults(createInterface({ input: process.stdin }), (line) =>
      console.log(line)
    );
    const receipt = {
      leg: env.BINDING,
      source: env.SOURCE,
      binding: env.BINDING_SHA,
      run: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      digest: env.DIGEST,
      bytes: env.BYTES,
      cases: completed.cases,
      namedBrowser: completed.namedBrowser,
    };
    const entry = JSON.stringify(receipt);
    console.log('Stock-client receipt:', entry);
    appendFileSync(env.GITHUB_OUTPUT, `${receipt.leg}=${entry}\n`);
  }
}
