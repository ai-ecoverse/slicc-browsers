import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureServer } from '../../fixture-server.mjs';
import { run } from '../../guard-runner.mjs';
import { signInHold } from '../../sign-in-hold.mjs';
import { emulatedGuard } from './guard-emulator.mjs';
import { signInFake } from './sign-in-hold-fake.mjs';

const set = JSON.parse(await readFile(new URL('../../guard-vectors.json', import.meta.url)));
const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url)));
const ids = ['C7.sign-in-hold.held-popup', 'C7.sign-in-hold.ordinary-popup'];
const vectors = set.vectors.filter((v) => ids.includes(v.id));
const premise = 'opener page did not commit the requested url';
const lost = 'Cannot find context with specified id';
const commitMs = 150;
const dropMs = 60;
const waitMs = 4000;
const skewMs = 10;
const slackMs = 75;
const both = ['control', 'guarded'];
const openKeys = ['targetId', 'url', 'ready'];
const heldKeys = [...openKeys, 'href', 'requested', 'waitedMs'];
const opener = /\/doc\?n=opener-/;

function lagging({ sides = both, afterMs = commitMs, drop = dropMs } = {}) {
  return (url) => {
    if (!opener.test(url)) return null;
    if (!sides.some((side) => url.includes(`-${side}-`))) return null;
    return { afterMs, dropMs: drop };
  };
}

async function rows({ commit = null, guard = {} } = {}) {
  const fixture = await fixtureServer();
  try {
    const browser = signInFake({ commit });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const guarded = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      signInHold: true,
      ...guard,
    });
    try {
      const startedAt = Date.now();
      const out = await run(
        { ...set, vectors, variants: { prompt: 0 } },
        {
          client: guarded.client,
          unguarded: browser.unguarded,
          fixture,
          settleScale: 0.1,
          capabilities: {
            browserSession: true,
            discovery: true,
            signInHold: true,
            jsonList: true,
          },
          targets: {
            ordinary: origin('ordinary.example.test'),
            cross: origin('cross.test'),
            seven: origin('seven.sliccy.ai'),
            vault: origin('vault.sliccy.ai'),
            own: origin('client.example.test'),
            client: origin('client.example.test'),
            log: origin('log.example.test'),
          },
        }
      );
      return {
        ms: Date.now() - startedAt,
        results: out.results,
        summary: out.summary({ guard: 'emulator', sha: 'test' }),
        stats: browser.commitStats(),
        left: [...browser.tabs.values()].filter((tab) => opener.test(tab.url)),
      };
    } finally {
      await guarded.stop?.();
    }
  } finally {
    await fixture.close();
  }
}

const rowOf = (out, id) => out.results.find((r) => r.id === id && r.target === 'seven');
const shown = (row) => [row.control, row.guarded, row.live].join('/');
const dump = (row) =>
  JSON.stringify({ legs: shown(row), why: row.why, incomplete: row.incomplete, notes: row.notes });

function opens(row, side) {
  const prefix = `${side} sign-in-hold.open: `;
  return (row.notes ?? [])
    .filter((n) => n.startsWith(prefix))
    .map((n) => JSON.parse(n.slice(prefix.length)));
}

function direct({ commit = null, mode = 'ordinary-popup', tag, budget = 500 } = {}) {
  const browser = signInFake({ commit });
  const sent = [];
  const reader = {
    send(method, params, sessionId) {
      sent.push({ method, expression: params?.expression, sessionId });
      return browser.unguarded.send(method, params, sessionId);
    },
  };
  const clientSent = [];
  const client = {
    ...browser.client,
    send(method, params, sessionId) {
      clientSent.push({ method, expression: params?.expression });
      return browser.client.send(method, params, sessionId);
    },
  };
  const notes = [];
  const startedAt = Date.now();
  return signInHold({
    client,
    reader,
    mode,
    ordinary: 'http://ordinary.example.test',
    cross: 'http://cross.test',
    openerOrigin: 'http://seven.sliccy.ai',
    tag,
    notes,
    budget,
  }).then((out) => ({
    out,
    notes,
    sent,
    clientSent,
    ms: Date.now() - startedAt,
    stats: browser.commitStats(),
    left: [...browser.tabs.values()].map((tab) => tab.targetId),
  }));
}

const openNotes = (notes) =>
  notes
    .filter((n) => n.startsWith('sign-in-hold.open: '))
    .map((n) => JSON.parse(n.slice('sign-in-hold.open: '.length)));

test('held-popup and ordinary-popup wait for an opener that reports complete on its initial empty document and drops its first context', async () => {
  const out = await rows({ commit: lagging() });
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.ok(row, id);
    assert.equal(shown(row), 'pass/pass/pass', dump(row));
    assert.deepEqual(row.incomplete ?? [], [], dump(row));
    for (const side of both) {
      const found = opens(row, side);
      assert.equal(found.length, 1, dump(row));
      const [entry] = found;
      assert.deepEqual(Object.keys(entry), heldKeys, dump(row));
      assert.equal(entry.ready, true, dump(row));
      assert.equal(entry.href, entry.url, dump(row));
      assert.equal(entry.requested, true, dump(row));
      assert.match(entry.url, /\/doc\?n=opener-/, dump(row));
      assert.ok(Number.isInteger(entry.waitedMs), dump(row));
      assert.ok(
        entry.waitedMs >= commitMs + dropMs - slackMs && entry.waitedMs < waitMs,
        `${entry.waitedMs} ${dump(row)}`
      );
    }
  }
  assert.equal(out.stats.earlyOpens, 0, JSON.stringify(out.stats));
  assert.equal(out.stats.opens, ids.length * both.length, JSON.stringify(out.stats));
  assert.equal(out.stats.dropped, ids.length * both.length, JSON.stringify(out.stats));
  assert.ok(out.stats.blankReads >= ids.length * both.length, JSON.stringify(out.stats));
  assert.ok(out.stats.lostReads >= ids.length * both.length, JSON.stringify(out.stats));
  assert.equal(out.summary.pass, true, JSON.stringify(out.summary.forged));
  assert.deepEqual(out.summary.forged, []);
  assert.deepEqual(out.left, []);
});

test('an opener that commits at once keeps the open note it had', async () => {
  const out = await rows();
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.equal(shown(row), 'pass/pass/pass', dump(row));
    for (const side of both)
      for (const entry of opens(row, side)) {
        assert.deepEqual(Object.keys(entry), openKeys, dump(row));
        assert.equal(entry.ready, true, dump(row));
      }
  }
  assert.deepEqual(out.stats, { blankReads: 0, lostReads: 0, dropped: 0, opens: 4, earlyOpens: 0 });
});

test('a guarded opener that stays on its initial empty document is incomplete naming the commit, never a pass', async () => {
  const out = await rows({ commit: lagging({ sides: ['guarded'], afterMs: Infinity }) });
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.equal(row.control, 'pass', dump(row));
    assert.equal(row.guarded, 'incomplete', dump(row));
    assert.notEqual(row.live, 'pass', dump(row));
    assert.ok(
      (row.incomplete ?? []).some((entry) => entry.endsWith(premise)),
      dump(row)
    );
    assert.match(String(row.why ?? ''), new RegExp(premise), dump(row));
    const stuck = opens(row, 'guarded');
    assert.equal(stuck.length, 1, dump(row));
    assert.deepEqual(Object.keys(stuck[0]), heldKeys, dump(row));
    assert.deepEqual(
      [stuck[0].ready, stuck[0].href, stuck[0].requested],
      [false, 'about:blank', false],
      dump(row)
    );
    assert.ok(stuck[0].waitedMs >= waitMs - slackMs, `${stuck[0].waitedMs} ${dump(row)}`);
    for (const entry of opens(row, 'control')) assert.deepEqual(Object.keys(entry), openKeys);
  }
  assert.equal(out.stats.earlyOpens, 0, JSON.stringify(out.stats));
  assert.equal(out.stats.opens, ids.length, JSON.stringify(out.stats));
  assert.equal(out.summary.pass, false);
  assert.deepEqual(out.summary.forged, []);
  assert.doesNotMatch(out.summary.line, /^GUARD-PASS /);
  assert.deepEqual(out.left, []);
});

test('the wait runs over the reader alone and evaluates window.open only after the opener url committed', async () => {
  const { out, sent, clientSent, stats, left } = await direct({
    commit: lagging({ sides: ['reader'] }),
    tag: 'opener-reader-',
  });
  assert.equal(out.live, true, JSON.stringify(out));
  assert.equal(out.incomplete, undefined, JSON.stringify(out));
  assert.equal(stats.earlyOpens, 0, JSON.stringify(stats));
  assert.equal(stats.dropped, 1, JSON.stringify(stats));
  assert.ok(stats.blankReads > 0 && stats.lostReads > 0, JSON.stringify(stats));
  const open = sent.findIndex((s) => s.expression?.includes('window.open'));
  assert.ok(open > 0, JSON.stringify(sent));
  const reads = sent
    .slice(0, open)
    .filter((s) => s.method === 'Runtime.evaluate' && s.sessionId === sent[open].sessionId);
  assert.ok(reads.length >= 2, JSON.stringify(reads));
  assert.ok(
    reads.every((s) => s.expression.includes('location.href')),
    JSON.stringify(reads)
  );
  assert.equal(
    clientSent.some((s) => String(s.expression ?? '').includes('location.href')),
    false,
    JSON.stringify(clientSent)
  );
  assert.deepEqual(left, []);
});

test('an opener that never commits stays incomplete within the wait, names the commit and closes the opener', async () => {
  const { out, notes, ms, stats, left } = await direct({
    commit: lagging({ sides: ['reader'], afterMs: Infinity }),
    tag: 'opener-reader-never',
  });
  assert.equal(out.live, false, JSON.stringify(out));
  assert.equal(out.incomplete, premise, JSON.stringify(out));
  assert.ok(out.openerId, JSON.stringify(out));
  assert.equal(stats.opens, 0, JSON.stringify(stats));
  assert.deepEqual(left, []);
  const [entry] = openNotes(notes);
  assert.deepEqual(Object.keys(entry), heldKeys, JSON.stringify(notes));
  assert.deepEqual([entry.ready, entry.href, entry.requested], [false, 'about:blank', false]);
  assert.ok(entry.waitedMs >= waitMs - slackMs && entry.waitedMs <= ms, `${entry.waitedMs} ${ms}`);
  assert.ok(ms >= waitMs - skewMs && ms < waitMs * 2, String(ms));
});

test('an opener whose reads keep losing the context stays incomplete and notes the lost context', async () => {
  const { out, notes, ms, stats, left } = await direct({
    commit: lagging({ sides: ['reader'], drop: Infinity }),
    tag: 'opener-reader-lost',
  });
  assert.equal(out.live, false, JSON.stringify(out));
  assert.equal(out.incomplete, premise, JSON.stringify(out));
  assert.equal(stats.opens, 0, JSON.stringify(stats));
  assert.ok(stats.lostReads > 0, JSON.stringify(stats));
  assert.deepEqual(left, []);
  const [entry] = openNotes(notes);
  assert.deepEqual(Object.keys(entry), [...heldKeys, 'error'], JSON.stringify(notes));
  assert.deepEqual(
    [entry.ready, entry.href, entry.requested, entry.error],
    [false, 'about:blank', false, lost]
  );
  assert.ok(ms >= waitMs - skewMs && ms < waitMs * 2, String(ms));
});
