import { basename, relative, resolve, sep } from 'node:path';

export function coverageOptions(sources, names) {
  const pattern = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return [
    ...(pattern ? ['--test-name-pattern=^(?:' + pattern + ')$'] : []),
    '--experimental-test-coverage',
    '--test-coverage-exclude=**/*.test.mjs',
    ...[...sources].map((s) => '--test-coverage-include=' + s),
  ];
}

export function comparisonBase(event, supplied, head, checkout, parents, overridden) {
  const sha = (s) => /^[a-f0-9]{40}$/.test(s ?? '');
  if (!sha(supplied) || !sha(head) || head !== checkout || supplied === head || overridden)
    throw Error('invalid guard coverage checkout or source override');
  if (!['pull_request', 'merge_group', 'push'].includes(event))
    throw Error('unknown coverage event');
  if (event !== 'pull_request') return supplied;
  if (parents.length !== 2 || !sha(parents[0]) || parents[0] === head)
    throw Error('expected a pull request merge checkout');
  return parents[0];
}

export function changePaths(status, prior, current) {
  const fields = status.split('\0');
  if (fields.pop() !== '') throw Error('incomplete git status');
  const files = [];
  const renames = new Map();
  for (let i = 0; i < fields.length; ) {
    const kind = fields[i++];
    const from = fields[i++];
    if (!from || !/^(?:[ADMT]|R\d+)$/.test(kind)) throw Error('invalid git status');
    files.push(from);
    if (kind.startsWith('R')) {
      const to = fields[i++];
      if (!to || (prior.includes(from) && !current.includes(to)))
        throw Error(`unmeasured renamed guard source: ${from}`);
      files.push(to);
      if (prior.includes(from)) renames.set(to, from);
    }
  }
  return { files, renames };
}

export function addedLines(diff, source, additions) {
  const lines = source.split('\n');
  const added = new Set();
  let parsed = 0;
  for (const [, start, count = '1'] of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    parsed += Number(count);
    for (let n = Number(start); n < Number(start) + Number(count); n++) {
      if (n < 1 || n > lines.length) throw Error('diff does not match source');
      if (lines[n - 1].trim()) added.add(n);
    }
  }
  if (!Number.isSafeInteger(additions) || additions !== parsed)
    throw Error('incomplete guard source diff');
  return added;
}

export function guardDiff(prior, current, tracked, files, gate, added) {
  const scope = new Set([...prior, ...current]);
  for (const file of current)
    if (!tracked.has(file)) throw Error(`missing guard source at HEAD: ${file}`);
  for (const file of prior)
    if (tracked.has(file) && !current.includes(file))
      throw Error(`guard source removed from coverage: ${file}`);
  const changed = new Map(
    files.filter((f) => scope.has(f) && tracked.has(f)).map((f) => [f, added(f)])
  );
  return changed.size ||
    files.some((f) => gate.includes(f)) ||
    [...scope].some((f) => !prior.includes(f) || !current.includes(f))
    ? changed
    : null;
}

const pathIn = (root, file) => relative(root, resolve(root, file)).split(sep).join('/');

function addRecord(record, lines) {
  let measured = false;
  for (const raw of record.split(/\r?\n/).filter((row) => row.startsWith('DA:'))) {
    const match = /^DA:(\d+),(\d+)(?:,[^\r\n]+)?$/.exec(raw);
    const line = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(count))
      throw Error(`invalid guard coverage: ${raw}`);
    lines.set(line, (lines.get(line) ?? false) || count > 0);
    measured ||= count > 0;
  }
  return measured;
}

function addReport(root, sources, part, report, hit) {
  if (typeof report !== 'string' || !/(?:^|\n)end_of_record$/.test(report.trimEnd()))
    throw Error(`missing or incomplete ${part} guard coverage`);
  let measured = false;
  for (const record of report.split(/^end_of_record\r?$/m).filter((s) => s.trim())) {
    const paths = [...record.matchAll(/^SF:(.+?)\r?$/gm)];
    if (paths.length !== 1) throw Error(`invalid ${part} guard coverage record`);
    const file = pathIn(root, paths[0][1]);
    if (!sources.has(file)) continue;
    const lines = hit.get(file) ?? new Map();
    const ran = addRecord(record, lines);
    measured ||= ran;
    if (lines.size) hit.set(file, lines);
  }
  if (!measured) throw Error(`${part} did not exercise a guard source`);
}

function checkHits(hit, sources, changed) {
  for (const file of sources) {
    if (!hit.has(file) || ![...hit.get(file).values()].some(Boolean))
      throw Error(`missing or unexercised guard source: ${file}`);
  }
  const missed = [];
  for (const [file, lines] of changed) {
    for (const line of lines) if (!hit.get(file)?.get(line)) missed.push(`${file}:${line}`);
  }
  if (missed.length) throw Error(`uncovered guard lines: ${missed.join(', ')}`);
}

export function verifyGuardCoverage({ root, sources, changed, reports }) {
  const hit = new Map();
  for (const part of ['browserFree', 'hosted', 'selected'])
    addReport(root, sources, part, reports[part], hit);
  checkHits(hit, sources, changed);
}

export function verifyLocalCoverage(root, sources, changed, report) {
  const hit = new Map();
  addReport(root, sources, 'browserFree', report, hit);
  checkHits(hit, sources, changed);
}

export function commonAddedLines(parts) {
  if (!parts.length) throw Error('missing staged guard diff');
  return new Set([...parts[0]].filter((line) => parts.every((part) => part.has(line))));
}

export function verifyCases(root, report, expected) {
  const seen = new Map([...expected.keys()].map((file) => [file, new Map()]));
  for (const line of report.trim().split('\n').filter(Boolean)) {
    const row = JSON.parse(line);
    const file = pathIn(root, row.file);
    const cases = seen.get(file);
    if (!cases || row.suite || [file, row.file, basename(file)].includes(row.name)) continue;
    if (
      row.status === 'skip' &&
      expected.get(file).length &&
      !expected.get(file).includes(row.name)
    )
      continue;
    if (row.status !== 'pass') throw Error(`${row.status}: ${row.file}: ${row.name}`);
    cases.set(row.name, (cases.get(row.name) ?? 0) + 1);
  }
  for (const [file, names] of expected) {
    const cases = seen.get(file);
    if (!cases.size) throw Error(`no passing tests from ${file}`);
    if (
      names.length &&
      (cases.size !== names.length || names.some((name) => cases.get(name) !== 1))
    )
      throw Error(`selected guard cases did not run exactly once: ${file}`);
  }
}

export default async function* caseReporter(events) {
  for await (const { type, data } of events) {
    if (!['test:pass', 'test:fail'].includes(type) || !data.file) continue;
    const status = data.skip ? 'skip' : data.todo ? 'todo' : type.slice(5);
    yield JSON.stringify({
      file: data.file,
      name: data.name,
      status,
      suite: data.details?.type === 'suite',
    }) + '\n';
  }
}
