import {
  every,
  exec,
  includes,
  list,
  method,
  startsWith,
  typedLength,
  typedSet,
  wellFormed,
} from './engine/builtins.mjs';
import { createInstance, prepare } from './engine/runtime.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const encodeText = method(encoder.encode);
const decodeText = method(decoder.decode);
const roles = [
  'seven',
  'slicc',
  'extra',
  'browser',
  'extension',
  'file',
  'unparseable',
  'ordinary',
];

const captureDecision = (v) => v === 'allow' || v === 'blank';
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function valid(request, result) {
  switch (request.op) {
    case 'targetClass':
    case 'frameClass':
    case 'urlClass':
      return (
        typeof result?.protected === 'boolean' &&
        includes(roles, result.role) &&
        (result.origin === null || typeof result.origin === 'string')
      );
    case 'info':
      return (
        result?.abi === 1 &&
        Number.isInteger(result.catalogSchema) &&
        typeof result.digest === 'string' &&
        exec(/^[0-9a-f]{16}$/, result.digest) !== null
      );
    case 'page':
      return (
        typeof result?.mixed === 'boolean' &&
        record(result.frames) &&
        Object.keys(result.frames).length === request.frames.length &&
        every(request.frames, (f) => Object.hasOwn(result.frames, f.id)) &&
        every(
          Object.values(result.frames),
          (v) =>
            typeof v?.protected === 'boolean' &&
            includes(roles, v.role) &&
            captureDecision(v.capture)
        )
      );
    case 'capture':
      return captureDecision(result);
    case 'reply':
      return (
        record(result) &&
        ((Object.keys(result).length === 1 &&
          Object.hasOwn(result, 'result') &&
          record(result.result)) ||
          (Object.keys(result).length === 2 &&
            result.action === 'refuse' &&
            typeof result.reason === 'string'))
      );
    case 'refusal':
      return typeof result === 'string' && startsWith(result, 'slicc: refused: ');
    case 'har':
      return result === 'include' || result === 'exclude';
    case 'storageKey':
      return typeof result?.protected === 'boolean';
    default:
      return typeof result === 'boolean';
  }
}

function exchange(wasm, method, input) {
  const size = typedLength(input);
  const ptr = wasm.engine_alloc(size) >>> 0;
  typedSet(new Uint8Array(wasm.memory.buffer, ptr, size), input);
  const packed = wasm[method](ptr, size);
  const start = Number(BigInt.asUintN(64, packed) >> 32n);
  const length = Number(packed & 0xffffffffn);
  const answer = JSON.parse(decodeText(decoder, new Uint8Array(wasm.memory.buffer, start, length)));
  wasm.engine_free(start, length);
  wasm.engine_free(ptr, size);
  if (typeof answer?.error === 'string') throw new Error(answer.error);
  if (!answer || Object.keys(answer).length !== 1 || !Object.hasOwn(answer, 'ok'))
    throw new Error('invalid engine response');
  return answer.ok;
}

function encode(value) {
  return encodeText(
    encoder,
    JSON.stringify(value, (_, v) => (typeof v === 'string' ? wellFormed(v) : v))
  );
}

function preserveFailedURL(request) {
  if (
    !includes(['target', 'frame', 'targetClass', 'frameClass'], request?.op) ||
    typeof request.url !== 'string'
  )
    return request;
  const failed = request.unreachableURL ?? request.unreachableUrl;
  if (
    typeof failed !== 'string' ||
    failed === request.url ||
    wellFormed(failed) !== wellFormed(request.url)
  )
    return request;
  return { ...request, documentURL: undefined };
}

export function engine(config = {}) {
  const input = encode(config);
  function create() {
    const wasm = createInstance();
    if (wasm.engine_abi() !== 1) throw new Error('unsupported engine ABI');
    if (exchange(wasm, 'engine_init', input) !== true)
      throw new Error('engine initialization failed');
    return wasm;
  }
  let instance = create();
  function call(request) {
    try {
      instance ??= create();
      const wire =
        request.op === 'batch' && Array.isArray(request.calls)
          ? { ...request, calls: list(request.calls, preserveFailedURL) }
          : preserveFailedURL(request);
      const result = exchange(instance, 'engine_call', encode(wire));
      const ok =
        request.op === 'batch'
          ? Array.isArray(result) &&
            result.length === request.calls.length &&
            every(result, (v, i) => valid(request.calls[i], v))
          : valid(request, result);
      if (!ok) throw new Error(`invalid engine result for ${request.op}`);
      return result;
    } catch (error) {
      instance = undefined;
      throw error;
    }
  }
  return {
    url: (url, { readOnly = false } = {}) => call({ op: 'url', url, readOnly }),
    urlReadOnly: (url) => call({ op: 'url', url, readOnly: true }),
    urlClass: (url) => call({ op: 'urlClass', url }),
    target: (facts) => call({ ...facts, op: 'target' }),
    page: (facts) => call({ ...facts, op: 'page' }),
    capture: (facts) => call({ ...facts, op: 'capture' }),
    reply: (facts) => call({ ...facts, op: 'reply' }),
    frame: (facts) => call({ ...facts, op: 'frame' }),
    targetClass: (facts) => call({ ...facts, op: 'targetClass' }),
    frameClass: (facts) => call({ ...facts, op: 'frameClass' }),
    kept: (url) => call({ op: 'kept', url }),
    keptTarget: (facts) => call({ ...facts, op: 'keptTarget' }),
    unparseable: (url) => call({ op: 'unparseable', url }),
    cookieDomain: (domain) => call({ op: 'cookieDomain', domain }),
    storageKey: (key) => call({ op: 'storageKey', key }),
    foreignWorld: (origin) => call({ op: 'foreignWorld', origin }),
    extensionFrame: (url) => call({ op: 'extensionFrame', url }),
    har: (url) => call({ op: 'har', url }),
    zoneHost: (host) => call({ op: 'zoneHost', host }),
    inheriting: (url) => call({ op: 'inheriting', url }),
    refusal: (key) => call({ op: 'refusal', key }),
    info: () => call({ op: 'info' }),
    batch: (calls) => call({ op: 'batch', calls }),
  };
}

export async function loadEngine(config = {}) {
  await prepare();
  return engine(config);
}
