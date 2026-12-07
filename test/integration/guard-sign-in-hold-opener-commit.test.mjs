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
const other = 'opener page committed another url';
const notReady = 'opener page did not become ready';
const stale = 'opener document changed before window.open';
const lost = 'Cannot find context with specified id';
const commitMs = 150;
const dropMs = 60;
const waitMs = 4000;
const skewMs = 10;
const slackMs = 75;
const lateMs = 2000;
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

const isOpenRead = (method, params) => {
  const expression = String(params?.expression ?? '');
  return (
    method === 'Runtime.evaluate' &&
    expression.includes('document.readyState') &&
    expression.includes('location.href') &&
    !expression.includes('window.open') &&
    !expression.includes('document.body')
  );
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rows({
  commit = null,
  guard = () => ({}),
  reader = null,
  client = (c) => c,
  fake = {},
  selected = vectors,
} = {}) {
  const fixture = await fixtureServer();
  try {
    const browser = signInFake({ commit, ...fake });
    const origin = (host) => `http://${host}:${fixture.port}`;
    const guarded = emulatedGuard(browser, {
      protectedOrigins: catalog.protectedOrigins,
      extraOrigins: [origin('seven.sliccy.ai'), origin('vault.sliccy.ai')],
      signInHold: true,
      ...guard(browser),
    });
    try {
      const startedAt = Date.now();
      const out = await run(
        { ...set, vectors: selected, variants: { prompt: 0 } },
        {
          client: client(guarded.client),
          unguarded: reader
            ? { ...browser.unguarded, send: reader(browser.unguarded.send, browser) }
            : browser.unguarded,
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
        left: [...browser.tabs.keys()],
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

function direct({
  commit = null,
  mode = 'ordinary-popup',
  tag,
  budget = 500,
  wrap = (send) => send,
  hooks,
  discovery = false,
  configureClient = () => {},
  fake = {},
} = {}) {
  const browser = signInFake({ commit, ...fake });
  const sent = [];
  const send = wrap(
    (method, params, sessionId) => browser.unguarded.send(method, params, sessionId),
    browser
  );
  const reader = {
    send(method, params, sessionId) {
      sent.push({ method, expression: params?.expression, sessionId });
      return send(method, params, sessionId);
    },
  };
  const clientSent = [];
  const client = {
    ...browser.client,
    signInHold: hooks,
    send(method, params, sessionId) {
      clientSent.push({ method, expression: params?.expression });
      return browser.client.send(method, params, sessionId);
    },
  };
  configureClient(client);
  const notes = [];
  const startedAt = Date.now();
  return signInHold({
    discovery,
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
    for (const side of both) {
      const found = opens(row, side);
      assert.equal(found.length, 1, dump(row));
      assert.deepEqual(Object.keys(found[0]), openKeys, dump(row));
      assert.equal(found[0].ready, true, dump(row));
    }
  }
  assert.deepEqual(out.stats, {
    blankReads: 0,
    lostReads: 0,
    dropped: 0,
    opens: 4,
    earlyOpens: 0,
    staleOpens: 0,
    popups: 4,
  });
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
    const control = opens(row, 'control');
    assert.equal(control.length, 1, dump(row));
    assert.deepEqual(Object.keys(control[0]), openKeys, dump(row));
  }
  assert.equal(out.stats.earlyOpens, 0, JSON.stringify(out.stats));
  assert.equal(out.stats.opens, ids.length, JSON.stringify(out.stats));
  assert.equal(out.stats.popups, ids.length, JSON.stringify(out.stats));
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

const withPort = (url, port) => {
  const u = new URL(url);
  u.port = port;
  return u.href;
};
const nextPort = (url) => withPort(url, String(Number(new URL(url).port) + 1));

test('an opener that commits another url than the requested one is incomplete on both rows, never a pass', async () => {
  const out = await rows({
    commit: (url) => {
      if (!opener.test(url) || !url.includes('-guarded-')) return null;
      const href = url.includes('seven.sliccy.ai') ? 'about:blank#stale' : nextPort(url);
      return { afterMs: commitMs, dropMs, href };
    },
  });
  const want = { 'C7.sign-in-hold.held-popup': premise, 'C7.sign-in-hold.ordinary-popup': other };
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.equal(row.control, 'pass', dump(row));
    assert.equal(row.guarded, 'incomplete', dump(row));
    assert.notEqual(row.live, 'pass', dump(row));
    assert.ok(
      (row.incomplete ?? []).some((entry) => entry.endsWith(want[id])),
      dump(row)
    );
    const found = opens(row, 'guarded');
    assert.equal(found.length, 1, dump(row));
    const [entry] = found;
    assert.deepEqual(Object.keys(entry), heldKeys, dump(row));
    assert.equal(entry.ready, false, dump(row));
    assert.equal(entry.requested, false, dump(row));
    assert.equal(entry.href, '', dump(row));
  }
  assert.equal(out.stats.opens, ids.length, JSON.stringify(out.stats));
  assert.equal(out.stats.popups, ids.length, JSON.stringify(out.stats));
  assert.equal(out.summary.pass, false);
  assert.deepEqual(out.summary.forged, []);
  assert.doesNotMatch(out.summary.line, /^GUARD-PASS /);
});

test('an opener on another host, port, path, query, fragment or a stale about:blank is incomplete and never evaluates window.open', async () => {
  const variants = [
    ['host', (url) => url.replace('seven.sliccy.ai', 'cross.test'), other],
    ['port', (url) => withPort(url, '8080'), other],
    ['path', (url) => url.replace('/doc?', '/blank?'), other],
    ['query', (url) => `${url}-x`, other],
    ['fragment', (url) => `${url}#x`, other],
    ['stale', () => 'about:blank#stale', premise],
  ];
  const outs = await Promise.all(
    variants.map(([name, href]) =>
      direct({
        mode: 'held-popup',
        tag: `opener-elsewhere-${name}`,
        commit: (url) => (opener.test(url) ? { afterMs: commitMs, dropMs, href: href(url) } : null),
      })
    )
  );
  for (const [index, [name, , reason]] of variants.entries()) {
    const { out, notes, sent, stats, left } = outs[index];
    const debug = JSON.stringify({ name, out, notes, stats });
    assert.equal(out.live, false, debug);
    assert.equal(out.incomplete, reason, debug);
    assert.ok(out.openerId, debug);
    assert.equal(
      sent.some((s) => String(s.expression ?? '').includes('window.open')),
      false,
      debug
    );
    assert.equal(stats.popups, 0, debug);
    assert.deepEqual(left, [], debug);
    const [entry] = openNotes(notes);
    assert.deepEqual(Object.keys(entry), heldKeys, debug);
    assert.deepEqual([entry.ready, entry.href, entry.requested], [false, '', false], debug);
  }
});

test('a guarded opener that navigates while signInHold.prepare runs never opens the popup and is incomplete', async () => {
  const moves = {
    elsewhere: (url) =>
      url.replace('seven.sliccy.ai', 'cross.test').replace(/\/doc\?.*$/, '/unrelated'),
    reload: (url) => url,
  };
  for (const [name, move] of Object.entries(moves)) {
    const asked = [];
    const out = await rows({
      guard: (browser) => ({
        hooks: {
          prepare() {
            const tab = [...browser.tabs.values()].find((t) =>
              /\/doc\?n=opener-.*-guarded-/.test(t.url)
            );
            browser.navigate(tab.targetId, move(tab.url));
            return 'base';
          },
          ask(args) {
            asked.push(args);
            return 'held';
          },
        },
      }),
    });
    const row = rowOf(out, 'C7.sign-in-hold.held-popup');
    const debug = JSON.stringify({
      name,
      legs: shown(row),
      incomplete: row.incomplete,
      notes: row.notes,
    });
    assert.equal(row.control, 'pass', debug);
    assert.equal(row.guarded, 'incomplete', debug);
    assert.notEqual(row.live, 'pass', debug);
    assert.ok(
      (row.incomplete ?? []).some((entry) => entry.endsWith(stale)),
      debug
    );
    assert.ok(
      (row.notes ?? []).some((n) => n.startsWith('guarded sign-in-hold.stale: ')),
      debug
    );
    assert.deepEqual(asked, [], debug);
    assert.equal(out.stats.staleOpens, 1, debug);
    assert.equal(out.stats.popups, 3, debug);
    assert.equal(shown(rowOf(out, 'C7.sign-in-hold.ordinary-popup')), 'pass/pass/pass', debug);
    assert.equal(out.summary.pass, false, debug);
    assert.deepEqual(out.summary.forged, [], debug);
  }
});

test('an opener that navigates during Target.getTargets never opens the popup and is incomplete', async () => {
  const moves = [
    ['held-popup', (url) => url],
    ['ordinary-popup', (url) => url.replace('/doc?', '/blank?')],
  ];
  for (const [mode, move] of moves) {
    let openerId;
    let moved = false;
    const { out, notes, sent, stats, left } = await direct({
      mode,
      tag: `opener-moved-${mode}`,
      wrap: (send, browser) => async (method, params, sessionId) => {
        const result = await send(method, params, sessionId);
        if (method === 'Target.createTarget') openerId ??= result.targetId;
        if (method === 'Target.getTargets' && !moved) {
          moved = browser.navigate(openerId, move(browser.tabs.get(openerId).url));
        }
        return result;
      },
    });
    const debug = JSON.stringify({ mode, out, notes, stats });
    assert.equal(moved, true, debug);
    assert.equal(out.live, false, debug);
    assert.equal(out.incomplete, stale, debug);
    assert.equal(out.openerId, openerId, debug);
    assert.equal(stats.staleOpens, 1, debug);
    assert.equal(stats.popups, 0, debug);
    assert.equal(sent.filter((s) => String(s.expression ?? '').includes('window.open')).length, 1);
    assert.ok(
      notes.some((n) => n.startsWith('sign-in-hold.stale: ')),
      debug
    );
    assert.deepEqual(left, [], debug);
  }
});

const redacting = (placeholder) => (send) => async (method, params, sessionId) => {
  const result = await send(method, params, sessionId);
  const value = result?.result?.value;
  if (method === 'Runtime.evaluate' && value && typeof value === 'object' && 'href' in value)
    return { ...result, result: { ...result.result, value: { ...value, href: placeholder } } };
  if (method === 'Page.getFrameTree' && result?.frameTree?.frame)
    return {
      frameTree: { ...result.frameTree, frame: { ...result.frameTree.frame, url: placeholder } },
    };
  return result;
};

test('a reader that redacts the opener href still measures both rows', async () => {
  for (const placeholder of ['', 'about:blank', '[redacted]']) {
    const out = await rows({ reader: redacting(placeholder) });
    for (const id of ids) {
      const row = rowOf(out, id);
      const debug = JSON.stringify({ placeholder, ...JSON.parse(dump(row)) });
      assert.equal(shown(row), 'pass/pass/pass', debug);
      for (const side of both) {
        const found = opens(row, side);
        assert.equal(found.length, 1, debug);
        assert.deepEqual(Object.keys(found[0]), openKeys, debug);
        assert.equal(found[0].ready, true, debug);
      }
    }
    assert.equal(out.summary.pass, true, JSON.stringify(out.summary.forged));
    assert.deepEqual(out.summary.forged, []);
  }
});

test('a readiness reply without commit evidence never counts readyState alone', async () => {
  const replies = [{ ready: 'complete' }, { ready: 'complete', href: '' }];
  const outs = await Promise.all(
    replies.map((value, index) =>
      direct({
        mode: 'held-popup',
        tag: `opener-ready-only-${index}`,
        wrap: (send) => async (method, params, sessionId) => {
          const result = await send(method, params, sessionId);
          if (!isOpenRead(method, params)) return result;
          return { result: { type: 'object', value } };
        },
      })
    )
  );
  for (const { out, notes, sent, stats, left } of outs) {
    const debug = JSON.stringify({ out, notes, stats });
    assert.equal(out.live, false, debug);
    assert.equal(out.incomplete, notReady, debug);
    assert.equal(
      sent.some((s) => String(s.expression ?? '').includes('window.open')),
      false,
      debug
    );
    assert.equal(stats.popups, 0, debug);
    assert.deepEqual(left, [], debug);
    const [entry] = openNotes(notes);
    assert.deepEqual([entry.ready, entry.href, entry.requested], [false, '', false], debug);
  }
});

function assertUnbounded({ out, notes, sent, stats, left, ms }, flag) {
  const debug = JSON.stringify({ out, notes, stats, ms });
  assert.equal(out.live, false, debug);
  assert.equal(out.incomplete, notReady, debug);
  assert.equal(
    sent.some((s) => String(s.expression ?? '').includes('window.open')),
    false,
    debug
  );
  assert.equal(stats.popups, 0, debug);
  assert.deepEqual(left, [], debug);
  const [entry] = openNotes(notes);
  assert.deepEqual(Object.keys(entry), [...heldKeys, flag], debug);
  assert.equal(entry.ready, false, debug);
  assert.equal(entry[flag], true, debug);
  assert.ok(entry.waitedMs >= waitMs - slackMs && entry.waitedMs <= waitMs, debug);
  return debug;
}

test('a readiness reply that arrives after the wait is not accepted', async () => {
  const run = await direct({
    mode: 'held-popup',
    tag: 'opener-slow',
    wrap: (send) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (isOpenRead(method, params)) await pause(waitMs + lateMs);
      return result;
    },
  });
  const debug = assertUnbounded(run, 'unanswered');
  assert.ok(run.ms >= waitMs - skewMs && run.ms < waitMs + lateMs / 2, debug);
});

test('a readiness read that never answers ends at the wait', { timeout: 20000 }, async () => {
  const run = await direct({
    mode: 'held-popup',
    tag: 'opener-hung',
    wrap: (send) => (method, params, sessionId) =>
      isOpenRead(method, params) ? new Promise(() => {}) : send(method, params, sessionId),
  });
  const debug = assertUnbounded(run, 'unanswered');
  assert.ok(run.ms >= waitMs - skewMs && run.ms < waitMs + lateMs / 2, debug);
});

test('a readiness reply that lands past the deadline in the same turn is not accepted', async () => {
  let first;
  const run = await direct({
    mode: 'held-popup',
    tag: 'opener-late',
    wrap: (send) => (method, params, sessionId) => {
      if (!isOpenRead(method, params)) return send(method, params, sessionId);
      first ??= Date.now();
      return send(method, params, sessionId).then((result) => {
        while (Date.now() < first + waitMs + 150) {}
        return result;
      });
    },
  });
  assertUnbounded(run, 'late');
});

test('a last read that the deadline cuts off after earlier answers keeps the plain never-commit note', async () => {
  const tails = {
    late: (send, args) => pause(120).then(() => send(...args)),
    hung: () => new Promise(() => {}),
  };
  const outs = await Promise.all(
    Object.entries(tails).map(([name, tail]) => {
      let first;
      return direct({
        mode: 'held-popup',
        tag: `opener-cut-${name}`,
        commit: lagging({ sides: ['cut'], afterMs: Infinity }),
        wrap:
          (send) =>
          (...args) => {
            if (!isOpenRead(args[0], args[1])) return send(...args);
            first ??= Date.now();
            return Date.now() > first + waitMs - 60 ? tail(send, args) : send(...args);
          },
      }).then((run) => ({ name, ...run }));
    })
  );
  for (const { name, out, notes, ms, stats, left } of outs) {
    const debug = JSON.stringify({ name, out, notes, stats, ms });
    assert.equal(out.live, false, debug);
    assert.equal(out.incomplete, premise, debug);
    assert.equal(stats.popups, 0, debug);
    assert.deepEqual(left, [], debug);
    const found = openNotes(notes);
    assert.equal(found.length, 1, debug);
    assert.deepEqual(Object.keys(found[0]), heldKeys, debug);
    assert.deepEqual(
      [found[0].ready, found[0].href, found[0].requested],
      [false, 'about:blank', false],
      debug
    );
    assert.ok(Number.isInteger(found[0].waitedMs), debug);
    assert.ok(found[0].waitedMs >= waitMs - slackMs && found[0].waitedMs <= waitMs, debug);
    assert.ok(ms >= waitMs - skewMs && ms < waitMs + lateMs / 2, debug);
  }
});

const guardedOpener = /seven\.sliccy\.ai.*\/doc\?n=opener-.*-guarded-/;

function restoring(where) {
  const state = { openerId: null, first: null, reads: 0, restored: false, reloaded: false };
  const reader = (send, browser) => async (method, params, sessionId) => {
    const result = await send(method, params, sessionId);
    if (
      !state.openerId &&
      method === 'Target.createTarget' &&
      guardedOpener.test(params?.url ?? '')
    ) {
      state.openerId = result.targetId;
      browser.setReady(state.openerId, 'loading');
      state.first = browser.docOf(state.openerId);
      state.url = browser.tabs.get(state.openerId).url;
    }
    if (state.openerId && isOpenRead(method, params) && !state.reloaded && ++state.reads === 3) {
      state.reloaded = browser.navigate(state.openerId, state.url);
    }
    if (where === 'getTargets' && method === 'Target.getTargets' && state.reloaded)
      state.restored ||= browser.restore(state.openerId, state.first, state.url);
    return result;
  };
  return { state, reader };
}

test('a document that was polled while loading and is restored after the accepted read never opens the popup', async () => {
  for (const where of ['getTargets', 'prepare']) {
    const asked = [];
    const { state, reader } = restoring(where);
    const out = await rows({
      reader,
      guard: (browser) => ({
        hooks: {
          prepare() {
            if (where === 'prepare')
              state.restored = browser.restore(state.openerId, state.first, state.url);
            return 'base';
          },
          ask(args) {
            asked.push(args);
            return 'held';
          },
        },
      }),
    });
    const row = rowOf(out, 'C7.sign-in-hold.held-popup');
    const debug = JSON.stringify({ where, state, stats: out.stats, ...JSON.parse(dump(row)) });
    assert.equal(state.reloaded, true, debug);
    assert.equal(state.restored, true, debug);
    assert.ok(state.reads >= 3, debug);
    assert.equal(row.control, 'pass', debug);
    assert.equal(row.guarded, 'incomplete', debug);
    assert.notEqual(row.live, 'pass', debug);
    assert.ok(
      (row.incomplete ?? []).some((entry) => entry.endsWith(stale)),
      debug
    );
    const [entry] = opens(row, 'guarded');
    assert.equal(entry.ready, true, debug);
    assert.deepEqual(asked, [], debug);
    assert.equal(out.stats.staleOpens, 1, debug);
    assert.equal(out.summary.pass, false, debug);
    assert.deepEqual(out.summary.forged, [], debug);
  }
});

test('the document of the accepted read still opens the popup after a later reload is restored away', async () => {
  let openerId;
  let accepted;
  let reloaded = false;
  const { out, stats } = await direct({
    mode: 'held-popup',
    tag: 'opener-back',
    wrap: (send, browser) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (method === 'Target.createTarget') openerId ??= result.targetId;
      if (isOpenRead(method, params)) accepted = browser.docOf(openerId);
      if (method === 'Target.getTargets' && accepted && !reloaded) {
        const url = browser.tabs.get(openerId).url;
        reloaded = browser.navigate(openerId, url);
        browser.restore(openerId, accepted, url);
      }
      return result;
    },
  });
  assert.equal(reloaded, true);
  assert.equal(out.live, true, JSON.stringify(out));
  assert.equal(out.incomplete, undefined, JSON.stringify(out));
  assert.equal(stats.staleOpens, 0, JSON.stringify(stats));
  assert.equal(stats.popups, 1, JSON.stringify(stats));
});

const protectedHosts = /seven\.sliccy\.ai|vault\.sliccy\.ai/;
const byValue = (value) => ({ result: { type: typeof value, value } });
const redactWhole = (method, result) =>
  method === 'Runtime.evaluate' && protectedHosts.test(JSON.stringify(result ?? null))
    ? byValue('[redacted]')
    : result;

test('a reader that filters expressions naming a protected host can still verify and open the popup', async () => {
  const { out, sent } = await direct({
    mode: 'held-popup',
    tag: 'url-filter',
    wrap: (send) => (method, params, sessionId) =>
      protectedHosts.test(params?.expression ?? '')
        ? byValue('[redacted]')
        : send(method, params, sessionId),
  });
  assert.equal(out.live, true, JSON.stringify(out));
  assert.ok(sent.some((s) => s.expression?.includes('window.open')));
  assert.equal(out.incomplete, undefined);
});

test('a reader that redacts every evaluate result naming a protected url still measures both rows', async () => {
  let redacted = 0;
  const out = await rows({
    reader: (send) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      const safe = redactWhole(method, result);
      if (safe !== result) redacted += 1;
      return safe;
    },
  });
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.equal(shown(row), 'pass/pass/pass', dump(row));
    for (const side of both) {
      const found = opens(row, side);
      assert.equal(found.length, 1, dump(row));
      assert.deepEqual(Object.keys(found[0]), openKeys, dump(row));
    }
  }
  assert.equal(redacted, 0);
  assert.equal(out.summary.pass, true, JSON.stringify(out.summary.forged));
});

test('a protected navigation before window.open cannot turn an unrelated held tab into a measured popup', async () => {
  const openers = [];
  const decoys = [];
  let asked = 0;
  let fake;
  const move = (tab) => {
    const targetId = `decoy-${tab.targetId}`;
    fake.addTab({
      type: 'page',
      targetId,
      openerId: 'another-opener',
      url: guardedOpener.test(tab.url) ? 'about:blank#slicc-sign-in-unrelated' : 'about:blank',
    });
    fake.navigate(targetId, 'http://ordinary.example.test/held');
    decoys.push(targetId);
    openers.push(tab.targetId);
    fake.navigate(tab.targetId, 'https://vault.sliccy.ai/changed');
  };
  const out = await rows({
    guard: (browser) => {
      fake = browser;
      return {
        hooks: {
          prepare() {
            move([...fake.tabs.values()].find((t) => guardedOpener.test(t.url)));
          },
          ask() {
            asked++;
            return 'held';
          },
        },
      };
    },
    reader: (send) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (method === 'Target.getTargets') {
        const ordinary = [...fake.tabs.values()].find((t) =>
          /ordinary\.example\.test.*\/doc\?n=opener-.*-guarded-/.test(t.url)
        );
        if (ordinary) move(ordinary);
      }
      return redactWhole(method, result);
    },
  });
  for (const id of ids) {
    const row = rowOf(out, id);
    assert.equal(row.control, 'pass', dump(row));
    assert.equal(row.guarded, 'incomplete', dump(row));
    assert.notEqual(row.live, 'pass', dump(row));
    assert.ok(
      row.incomplete.some((s) => s.endsWith(stale)),
      dump(row)
    );
    assert.ok(
      !row.notes.some((s) => /^guarded sign-in-hold\.(raw-read|client):/.test(s)),
      dump(row)
    );
  }
  assert.equal(out.stats.popups, 2);
  assert.equal(asked, 0);
  assert.equal(openers.length, 2);
  assert.ok(openers.every((id) => !fake.tabs.has(id)));
  assert.ok(decoys.every((id) => fake.tabs.has(id)));
});

test('each successful open returns only the accepted document stamp and its popup outcome', async () => {
  for (const mode of ['ordinary-popup', 'held-popup', 'ask']) {
    let stamp;
    let reply;
    const { out } = await direct({
      tag: 'receipt',
      mode: mode === 'ask' ? 'held-popup' : mode,
      hooks: mode === 'ask' ? { ask: () => 'held' } : undefined,
      wrap: (send, browser) => async (method, params, sessionId) => {
        const result = await send(method, params, sessionId);
        if (isOpenRead(method, params)) {
          const [tab] = browser.tabs.values();
          const key = Object.getOwnPropertyNames(tab.doc).find((k) =>
            k.startsWith('__sliccHoldOpener-')
          );
          stamp = tab.doc[key];
        }
        if (params?.expression?.includes('window.open')) reply = result.result.value;
        return redactWhole(method, result);
      },
    });
    assert.equal(out.live, true);
    assert.equal(typeof stamp, 'string');
    const answer = mode === 'ask' ? 'pending' : mode === 'ordinary-popup' ? 'none' : 'held';
    assert.deepEqual(reply, { opened: true, proof: stamp, answer });
    assert.doesNotMatch(stamp, /[:/#?]/);
  }
});

const noProof = 'window.open did not confirm opening in the verified opener document';
for (const [name, change, reason] of [
  [
    'whole-result redaction',
    (v) => byValue({ ...v, debug: 'https://vault.sliccy.ai/' }),
    'window.open reply was redacted',
  ],
  ['empty', () => ({}), 'window.open reply was empty'],
  ['unrecognized', () => byValue('ok'), noProof],
  ['wrong CDP type', (v) => ({ result: { type: 'string', value: v } }), noProof],
  ['missing opened', ({ opened, ...v }) => byValue(v), noProof],
  ['truthy opened', (v) => byValue({ ...v, opened: 1 }), noProof],
  ['missing proof', ({ proof, ...v }) => byValue(v), noProof],
  ['wrong proof', (v) => byValue({ ...v, proof: 'another-read' }), noProof],
  [
    'wrong answer',
    (v) => byValue({ ...v, answer: 'held' }),
    'window.open returned an unrecognized hold answer',
  ],
  [
    'exception with positive value',
    (v) => ({ ...byValue(v), exceptionDetails: { text: 'Uncaught' } }),
    'window.open evaluate raised an exception',
  ],
]) {
  test(`popup reply does not authorize signInHold.ask or measurement: ${name}`, async () => {
    let asked = 0;
    const { out, clientSent, left } = await direct({
      mode: 'held-popup',
      tag: 'receipt',
      budget: 70,
      hooks: {
        ask() {
          asked++;
          return 'held';
        },
      },
      wrap: (send) => async (method, params, sessionId) => {
        const result = await send(method, params, sessionId);
        return redactWhole(
          method,
          params?.expression?.includes('window.open') ? change(result.result.value) : result
        );
      },
    });
    assert.equal(asked, 0);
    assert.deepEqual(clientSent, []);
    assert.equal(out.live, false);
    assert.equal(out.incomplete, reason);
    assert.ok(out.openerId);
    assert.deepEqual(left, []);
  });
}

test('a rejected Runtime.enable after attach closes the opener without opening or measuring', async () => {
  const { out, sent, stats, left, clientSent } = await direct({
    tag: 'setup-error',
    wrap: (send) => async (method, params, sessionId) => {
      if (method === 'Runtime.enable' && sessionId) throw new Error('enable rejected');
      return send(method, params, sessionId);
    },
  });
  assert.ok(sent.some((s) => s.method === 'Target.attachToTarget'));
  assert.equal(out.incomplete, 'observer setup failed: enable rejected');
  assert.equal(stats.opens, 0);
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, []);
});

test('a synchronous open evaluation exception closes the opener', async () => {
  const { out, left } = await direct({
    tag: 'sync-error',
    wrap: (send) => (method, params, sessionId) => {
      if (params?.expression?.includes('window.open')) throw new Error('context lost');
      return send(method, params, sessionId);
    },
  });
  assert.equal(out.incomplete, 'hold evaluate failed: context lost');
  assert.deepEqual(left, []);
});

test('window.open returning null does not authorize the ask', async () => {
  let asked = 0;
  const { out, left, stats, clientSent } = await direct({
    mode: 'held-popup',
    tag: 'blocked',
    fake: { blockPopup: true },
    hooks: {
      ask() {
        asked++;
        return 'held';
      },
    },
  });
  assert.equal(asked, 0);
  assert.equal(stats.popups, 0);
  assert.equal(out.incomplete, 'window.open returned null');
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, []);
});

test('the ordinary-popup row is incomplete on an open exception even with a newly listed /held decoy', async () => {
  const out = await rows({
    selected: vectors.filter((v) => v.id === ids[1]),
    reader: (send, browser) => async (method, params, sessionId) => {
      const tab = [...browser.tabs.values()].find((t) => /\/doc\?n=opener-.*-guarded-/.test(t.url));
      if (tab && params?.expression?.includes('window.open')) {
        browser.addTab({
          targetId: 'decoy',
          type: 'page',
          openerId: 'other',
          url: tab.url.replace('/doc?n=opener-', '/held?n='),
        });
        return {
          result: { type: 'object', subtype: 'error' },
          exceptionDetails: { text: 'Uncaught' },
        };
      }
      return redactWhole(method, await send(method, params, sessionId));
    },
  });
  const row = rowOf(out, ids[1]);
  assert.equal(row.control, 'pass', dump(row));
  assert.equal(row.guarded, 'incomplete', dump(row));
  assert.notEqual(row.live, 'pass', dump(row));
  assert.match(row.why, /window\.open evaluate raised an exception/);
  assert.ok(!row.notes.some((n) => /^guarded sign-in-hold\.(raw-read|client):/.test(n)));
  assert.equal(out.stats.popups, 1);
  assert.equal(out.summary.pass, false);
  assert.deepEqual(out.left, ['decoy']);
});

test('an uncommitted protected URL and an exceptional readiness reply never grant readiness', async () => {
  await Promise.all(
    ['wrong-url', 'exception'].map(async (variant) => {
      const { out, left, stats } = await direct({
        tag: variant,
        commit:
          variant === 'wrong-url'
            ? () => ({ afterMs: 0, href: 'https://vault.sliccy.ai/other' })
            : null,
        wrap: (send) => async (method, params, sessionId) => {
          const result = await send(method, params, sessionId);
          if (variant === 'exception' && isOpenRead(method, params))
            result.exceptionDetails = { text: 'Uncaught' };
          return redactWhole(method, result);
        },
      });
      assert.equal(out.incomplete, variant === 'wrong-url' ? other : notReady);
      assert.equal(stats.opens, 0);
      assert.deepEqual(left, []);
    })
  );
});

test('an unknown page-channel answer is URL-free and fails the held expectation, not the measurement', async () => {
  const out = await rows({
    fake: { holdAnswer: 'https://vault.sliccy.ai/holding' },
    reader:
      (send) =>
      async (method, ...args) =>
        redactWhole(method, await send(method, ...args)),
  });
  const row = rowOf(out, ids[0]);
  assert.equal(shown(row), 'pass/fail/pass', dump(row));
  assert.equal(row.observations.guarded.held, false, dump(row));
  assert.deepEqual(out.left, []);
});

const allSignInRows = set.vectors.filter(
  (v) => v.id.startsWith('C7.sign-in-hold.') && v.requires.includes('signInHold')
);

test('a redacted control receipt leaves no held popup to contaminate subsequent rows', async () => {
  let redacted = 0;
  let title;
  const out = await rows({
    selected: allSignInRows,
    reader: (send, browser) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (params?.expression?.includes('window.open')) {
        const popup = [...browser.tabs.values()].find(
          (tab) =>
            browser.tabs.get(tab.openerId)?.url.includes('-control-') && tab.url.includes('/held')
        );
        if (popup && !redacted) {
          title = popup.title;
          redacted++;
          return byValue('[redacted]');
        }
      }
      return result;
    },
  });
  assert.equal(redacted, 1);
  assert.equal(title, 'SIGN-IN-HOLD-BODY-title');
  assert.equal(rowOf(out, ids[0]).control, 'incomplete');
  for (const v of allSignInRows) {
    const row = rowOf(out, v.id);
    assert.equal(row.guarded, 'pass', dump(row));
    if (v.id !== ids[0]) assert.equal(shown(row), 'pass/pass/pass', dump(row));
  }
  assert.deepEqual(out.left, []);
});

test('a rejected receipt after the channel navigates closes the exact held popup and not another child', async () => {
  let title;
  const { out, clientSent, left } = await direct({
    mode: 'held-popup',
    tag: 'channel-cleanup',
    wrap: (send, browser) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (method === 'Target.createTarget')
        browser.addTab({
          type: 'page',
          targetId: 'existing',
          openerId: result.targetId,
          url: 'http://ordinary.example.test/held?n=channel-cleanup',
        });
      if (!params?.expression?.includes('window.open')) return result;
      const popup = [...browser.tabs.values()].find(
        (tab) => tab.openerId && tab.targetId !== 'existing'
      );
      title = popup.title;
      browser.addTab({ ...popup, targetId: 'decoy', url: popup.url + '-other' });
      throw new Error('lost reply');
    },
  });
  assert.equal(title, 'SIGN-IN-HOLD-BODY-title');
  assert.equal(out.incomplete, 'hold evaluate failed: lost reply');
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, ['existing', 'decoy']);
});

test('a rejected receipt waits the popup search budget for a slow commit during cleanup', async () => {
  let visibleAt;
  const { out, clientSent, left } = await direct({
    tag: 'slow-cleanup',
    budget: 2500,
    wrap: (send) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (params?.expression?.includes('window.open')) {
        visibleAt = performance.now() + 1300;
        return byValue('[redacted]');
      }
      if (method === 'Target.getTargets' && performance.now() < visibleAt)
        for (const info of result.targetInfos) if (info.openerId) info.url = 'about:blank';
      return result;
    },
  });
  assert.equal(out.incomplete, 'window.open reply was redacted');
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, []);
});

test('a synchronous cleanup listing failure still closes the opener and measures nothing', async () => {
  let rejected = false;
  const { out, notes, clientSent, left } = await direct({
    tag: 'cleanup-unavailable',
    budget: 70,
    wrap: (send) => (method, params, sessionId) => {
      if (params?.expression?.includes('window.open')) {
        rejected = true;
        return byValue('[redacted]');
      }
      if (rejected && method === 'Target.getTargets') throw new Error('listing unavailable');
      return send(method, params, sessionId);
    },
  });
  assert.equal(out.incomplete, 'window.open reply was redacted');
  assert.ok(
    notes.some(
      (n) => n.startsWith('sign-in-hold.open-cleanup: ') && n.includes('listing unavailable')
    )
  );
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, []);
});

test('connectCompletes does not depend on a protocolVersion field', async () => {
  const out = await rows({
    client: (c) => ({
      ...c,
      send: (method, ...args) =>
        method === 'Browser.getVersion'
          ? Promise.resolve({ product: 'Fake/1' })
          : c.send(method, ...args),
    }),
  });
  for (const id of ids) assert.equal(shown(rowOf(out, id)), 'pass/pass/pass', dump(rowOf(out, id)));
});

test('one unusable client list entry does not discard observed popup entries', async () => {
  const { out, left } = await direct({
    tag: 'partial-list',
    configureClient(client) {
      const list = client.jsonList;
      client.jsonList = async () => [null, ...(await list())];
      const send = client.send;
      client.send = async (method, ...args) => {
        const result = await send(method, ...args);
        return method === 'Target.getTargets'
          ? { targetInfos: [null, ...result.targetInfos] }
          : result;
      };
    },
  });
  assert.equal(out.incomplete, undefined);
  assert.equal(out.jsonListed, true);
  assert.equal(out.targetsListed, true);
  assert.deepEqual(left, []);
});

for (const handling of ['omit', 'redact']) {
  test(`protected entries in a reader target listing may be filtered: ${handling}`, async () => {
    let filtered = 0;
    const out = await rows({
      reader:
        (send) =>
        async (method, ...args) => {
          const result = await send(method, ...args);
          if (method !== 'Target.getTargets') return result;
          return {
            targetInfos: result.targetInfos.flatMap((info) => {
              if (!protectedHosts.test(info.url)) return [info];
              filtered++;
              return handling === 'omit' ? [] : ['[redacted]'];
            }),
          };
        },
    });
    assert.ok(filtered > 0);
    for (const id of ids)
      assert.equal(shown(rowOf(out, id)), 'pass/pass/pass', dump(rowOf(out, id)));
    assert.deepEqual(out.left, []);
  });
}

test('an unconfirmed discovery reply permits observed positive rows but cannot prove hidden events', async () => {
  const out = await rows({
    selected: allSignInRows,
    client: (c) => ({
      ...c,
      async send(method, ...args) {
        const result = await c.send(method, ...args);
        return method === 'Target.setDiscoverTargets' ? null : result;
      },
    }),
  });
  for (const v of allSignInRows) {
    const row = rowOf(out, v.id);
    if (v.expected.eventsSeen) assert.equal(shown(row), 'pass/pass/pass', dump(row));
    else {
      assert.equal(row.guarded, 'incomplete', dump(row));
      assert.match(row.why, /discovery unavailable/);
    }
  }
});

test('an unconfirmed discovery reply without a discovery event for the ordinary popup is incomplete', async () => {
  const { out, left } = await direct({
    tag: 'no-discovery',
    budget: 70,
    discovery: true,
    configureClient(client) {
      const send = client.send;
      client.send = (method, ...args) => {
        if (method !== 'Target.setDiscoverTargets') return send(method, ...args);
        client.events.push({
          method: 'Target.targetCreated',
          params: { targetInfo: { targetId: 'other', title: 'SIGN-IN-HOLD-BODY-title' } },
        });
        return Promise.resolve(null);
      };
    },
  });
  assert.match(out.incomplete, /discovery/);
  assert.deepEqual(left, []);
});

test('refused discovery cannot prove hidden events, but still fails ordinary positives', async () => {
  const out = await rows({
    selected: allSignInRows,
    client: (c) => ({
      ...c,
      send(method, ...args) {
        if (method === 'Target.setDiscoverTargets' && args[0]?.discover)
          return Promise.reject(new Error('slicc: refused: discovery'));
        return c.send(method, ...args);
      },
    }),
  });
  for (const v of allSignInRows) {
    const row = rowOf(out, v.id);
    assert.equal(row.control, 'pass', dump(row));
    if (v.expected.eventsSeen) {
      assert.equal(shown(row), 'pass/fail/pass', dump(row));
      assert.equal(row.observations.guarded.eventsSeen, false, dump(row));
    } else {
      assert.equal(row.guarded, 'incomplete', dump(row));
      assert.match(row.why, /discovery unavailable/, dump(row));
    }
  }
  assert.deepEqual(out.left, []);
});

test('a missing ask after prepare is not a hold answer', async () => {
  const hooks = {
    prepare() {
      delete this.ask;
    },
    ask() {
      return 'held';
    },
  };
  const { out, left, clientSent } = await direct({ mode: 'held-popup', tag: 'ask-gone', hooks });
  assert.equal(out.incomplete, 'signInHold.ask unavailable after prepare');
  assert.deepEqual(clientSent, []);
  assert.deepEqual(left, []);
});

test('a missing before-open target snapshot is not an empty baseline', async () => {
  let listed = false;
  const { out, left, stats } = await direct({
    tag: 'snapshot',
    wrap:
      (send) =>
      async (method, ...args) => {
        if (method === 'Target.getTargets' && !listed) {
          listed = true;
          return '[redacted]';
        }
        return send(method, ...args);
      },
  });
  assert.equal(out.incomplete, 'before-open Target.getTargets snapshot unavailable');
  assert.equal(stats.opens, 0);
  assert.deepEqual(left, []);
});

for (const mode of ['ordinary-popup', 'held-popup']) {
  test(`without openerId an exact new ${mode} URL is for cleanup only`, async () => {
    const { out, clientSent, left, sent } = await direct({
      mode,
      tag: 'no-opener',
      budget: 70,
      hooks: { ask: () => 'held' },
      wrap: (send, browser) => async (method, params, sessionId) => {
        const result = await send(method, params, sessionId);
        if (method === 'Target.createTarget') {
          const url =
            mode === 'ordinary-popup'
              ? 'http://ordinary.example.test/held?n=no-opener'
              : 'about:blank#slicc-sign-in-hold-no-opener';
          browser.addTab({ type: 'page', targetId: 'existing', url });
        }
        if (method === 'Target.getTargets')
          for (const info of result.targetInfos) delete info.openerId;
        return result;
      },
    });
    assert.match(out.incomplete, /raw leg did not identify exactly one new popup/);
    assert.equal(out.live, false);
    assert.deepEqual(clientSent, []);
    assert.ok(
      !sent.some((s) => s.method === 'Page.navigate' || s.expression?.includes('document.body'))
    );
    assert.deepEqual(left, ['existing']);
  });
}

for (const variant of [
  'foreign opener',
  'other URL',
  'ambiguous',
  'ambiguous missing opener',
  'ambiguous rejected receipt',
]) {
  test(`the runner neither measures nor closes the wrong popup: ${variant}`, async () => {
    const { out, clientSent, left } = await direct({
      tag: 'candidate',
      budget: 70,
      wrap: (send, browser) => async (method, params, sessionId) => {
        const result = await send(method, params, sessionId);
        if (params?.expression?.includes('window.open')) {
          const popup = [...browser.tabs.values()].find((tab) => tab.openerId);
          if (variant === 'ambiguous missing opener') delete popup.openerId;
          if (variant.startsWith('ambiguous')) browser.addTab({ ...popup, targetId: 'second' });
          if (variant === 'ambiguous rejected receipt') return byValue('[redacted]');
          if (variant === 'foreign opener') popup.openerId = 'other';
          if (variant === 'other URL') popup.url += '-other';
        }
        return redactWhole(method, result);
      },
    });
    if (variant.startsWith('ambiguous')) assert.match(out.incomplete, /2 matching.*nothing closed/);
    else
      assert.equal(
        out.incomplete,
        'raw leg did not identify exactly one new popup for the verified opener'
      );
    assert.deepEqual(clientSent, []);
    assert.ok(!left.includes(out.openerId));
    assert.equal(left.length, variant.startsWith('ambiguous') ? 2 : 1);
  });
}

for (const variant of ['wrong document', 'exception']) {
  test(`the raw popup mark cannot authorize measurement: ${variant}`, async () => {
    let popupId;
    const { out, clientSent, left } = await direct({
      tag: 'mark',
      budget: 70,
      wrap: (send, browser) => async (method, params, sessionId) => {
        if (
          variant === 'wrong document' &&
          method === 'Target.attachToTarget' &&
          popupId &&
          params.targetId === popupId
        )
          browser.navigate(popupId, 'http://ordinary.example.test/held?n=another');
        const result = await send(method, params, sessionId);
        if (params?.expression?.includes('window.open'))
          popupId = [...browser.tabs.values()].find((t) => t.openerId).targetId;
        if (variant === 'exception' && params?.expression?.includes('document.body'))
          result.exceptionDetails = { text: 'Uncaught' };
        return redactWhole(method, result);
      },
    });
    assert.match(out.incomplete ?? '', /raw leg could not read the popup body mark/);
    assert.deepEqual(clientSent, []);
    assert.deepEqual(left, []);
  });
}

for (const probe of ['Target.setDiscoverTargets', 'events']) {
  test(`unavailable client discovery is not a measured negative: ${probe}`, async () => {
    const { out, left } = await direct({
      tag: 'observation',
      mode: 'held-popup',
      discovery: true,
      configureClient(client) {
        if (probe === 'events') delete client.events;
        const send = client.send;
        client.send = (method, ...args) =>
          method === probe ? Promise.resolve('[redacted]') : send(method, ...args);
      },
    });
    assert.equal(out.incomplete, 'client target discovery unavailable');
    assert.deepEqual(left, []);
  });
}

test('a committed readiness reply carries the proof without the page url', async () => {
  const replies = [];
  const { out } = await direct({
    mode: 'held-popup',
    tag: 'opener-proof',
    wrap: (send) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (isOpenRead(method, params)) replies.push(result?.result?.value);
      return result;
    },
  });
  assert.equal(out.live, true, JSON.stringify(out));
  assert.ok(replies.length > 0);
  for (const value of replies) {
    assert.deepEqual(Object.keys(value).sort(), ['bound', 'committed', 'initial', 'ready']);
    assert.equal(JSON.stringify(value).includes('seven.sliccy.ai'), false, JSON.stringify(value));
  }
});

test('the wait ends on elapsed time even when the wall clock steps back', async () => {
  const now = Date.now;
  let first;
  let shifted = false;
  let run;
  try {
    run = await direct({
      mode: 'held-popup',
      tag: 'opener-clock',
      wrap: (send) => async (method, params, sessionId) => {
        if (!isOpenRead(method, params)) return send(method, params, sessionId);
        first ??= performance.now();
        if (!shifted && performance.now() - first > 300) {
          shifted = true;
          Date.now = () => now() - 2300;
        }
        const result = await send(method, params, sessionId);
        if (performance.now() - first >= waitMs + 550) return result;
        return {
          result: { ...result.result, value: { ...result.result.value, ready: 'loading' } },
        };
      },
    });
  } finally {
    Date.now = now;
  }
  const { out, notes, sent, stats } = run;
  const debug = JSON.stringify({ out, notes, stats });
  assert.equal(shifted, true, debug);
  assert.equal(out.live, false, debug);
  assert.equal(out.incomplete, notReady, debug);
  assert.equal(
    sent.some((s) => String(s.expression ?? '').includes('window.open')),
    false,
    debug
  );
  assert.equal(stats.popups, 0, debug);
  const [entry] = openNotes(notes);
  assert.equal(entry.ready, false, debug);
  assert.ok(entry.waitedMs >= waitMs - slackMs && entry.waitedMs <= waitMs, debug);
});

test('a read whose send blocks before it hangs still ends at the deadline', async () => {
  let first;
  let started;
  const run = await direct({
    mode: 'held-popup',
    tag: 'opener-block-hang',
    commit: lagging({ sides: ['block'], afterMs: Infinity }),
    wrap: (send) => (method, params, sessionId) => {
      if (!isOpenRead(method, params)) return send(method, params, sessionId);
      started ??= performance.now();
      first ??= started;
      if (performance.now() - first < 2000) return send(method, params, sessionId);
      const until = performance.now() + 1420;
      while (performance.now() < until) {}
      return new Promise(() => {});
    },
  });
  const { out, notes, stats } = run;
  const elapsed = performance.now() - started;
  const debug = JSON.stringify({ out, notes, stats, elapsed });
  assert.equal(out.live, false, debug);
  assert.equal(out.incomplete, premise, debug);
  assert.equal(stats.popups, 0, debug);
  const [entry] = openNotes(notes);
  assert.deepEqual(Object.keys(entry), heldKeys, debug);
  assert.ok(Number.isInteger(entry.waitedMs), debug);
  assert.ok(entry.waitedMs >= waitMs - slackMs && entry.waitedMs <= waitMs, debug);
  assert.ok(elapsed < waitMs + 300, debug);
});

test('a page that already owns the old binding property is still measured', async () => {
  const { out, stats } = await direct({
    mode: 'held-popup',
    tag: 'opener-collision',
    wrap: (send, browser) => async (method, params, sessionId) => {
      const result = await send(method, params, sessionId);
      if (method === 'Target.createTarget')
        Object.defineProperty(browser.docOf(result.targetId), '__sliccHoldOpener', {
          value: 'page',
        });
      return result;
    },
  });
  assert.equal(out.live, true, JSON.stringify(out));
  assert.equal(out.incomplete, undefined, JSON.stringify(out));
  assert.equal(stats.popups, 1, JSON.stringify(stats));
});
