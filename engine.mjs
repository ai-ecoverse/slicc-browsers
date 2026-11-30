import bytes from './engine/engine-wasm.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const roles = [
  'seven',
  'slicc',
  'extra',
  'browser',
  'extension',
  'file',
  'unparseable',
  'credential',
  'ordinary',
];
let compiled;

function valid(op, result) {
  switch (op) {
    case 'urlClass':
      return (
        typeof result?.protected === 'boolean' &&
        roles.includes(result.role) &&
        (result.origin === null || typeof result.origin === 'string')
      );
    case 'info':
      return (
        result?.abi === 1 &&
        Number.isInteger(result.catalogSchema) &&
        typeof result.digest === 'string' &&
        /^[0-9a-f]{16}$/.test(result.digest)
      );
    case 'har':
      return result === 'include' || result === 'exclude';
    case 'credentialHosts':
      return Array.isArray(result) && result.every((h) => typeof h === 'string');
    case 'credentialRefusal':
      return typeof result === 'string';
    default:
      return typeof result === 'boolean';
  }
}

function exchange(wasm, method, input) {
  const ptr = wasm.engine_alloc(input.length) >>> 0;
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
  const packed = wasm[method](ptr, input.length);
  const start = Number(BigInt.asUintN(64, packed) >> 32n);
  const length = Number(packed & 0xffffffffn);
  const answer = JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, start, length)));
  wasm.engine_free(start, length);
  wasm.engine_free(ptr, input.length);
  if (typeof answer?.error === 'string') throw new Error(answer.error);
  if (!answer || Object.keys(answer).length !== 1 || !Object.hasOwn(answer, 'ok'))
    throw new Error('invalid engine response');
  return answer.ok;
}

function binding(module, config) {
  const input = encoder.encode(JSON.stringify(config));
  function create() {
    const wasm = new WebAssembly.Instance(module).exports;
    if (wasm.engine_abi() !== 1) throw new Error('unsupported engine ABI');
    if (exchange(wasm, 'engine_init', input) !== true)
      throw new Error('engine initialization failed');
    return wasm;
  }
  let instance = create();
  function call(request) {
    try {
      instance ??= create();
      const result = exchange(instance, 'engine_call', encoder.encode(JSON.stringify(request)));
      const ok =
        request.op === 'batch'
          ? Array.isArray(result) &&
            result.length === request.calls.length &&
            result.every((v, i) => valid(request.calls[i].op, v))
          : valid(request.op, result);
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
    kept: (url) => call({ op: 'kept', url }),
    keptTarget: (facts) => call({ ...facts, op: 'keptTarget' }),
    unparseable: (url) => call({ op: 'unparseable', url }),
    cookieDomain: (domain) => call({ op: 'cookieDomain', domain }),
    storageKey: (key) => call({ op: 'storageKey', key }),
    extensionFrame: (url) => call({ op: 'extensionFrame', url }),
    credentialUrl: (url) => call({ op: 'credentialUrl', url }),
    credentialCookieDomain: (domain) => call({ op: 'credentialCookieDomain', domain }),
    credentialTopLevelSite: (url) => call({ op: 'credentialTopLevelSite', url }),
    credentialStorageKey: (key) => call({ op: 'credentialStorageKey', key }),
    credentialHosts: () => call({ op: 'credentialHosts' }),
    credentialRefusal: () => call({ op: 'credentialRefusal' }),
    har: (url) => call({ op: 'har', url }),
    info: () => call({ op: 'info' }),
    batch: (calls) => call({ op: 'batch', calls }),
  };
}

export function engine(config = {}) {
  compiled ??= new WebAssembly.Module(bytes);
  return binding(compiled, config);
}

export async function loadEngine(config = {}) {
  compiled ??= await WebAssembly.compile(bytes);
  return binding(compiled, config);
}
