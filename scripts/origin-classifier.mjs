import { instantiate } from 'origin:js';
import defaults from 'origin:rules';
import bytes from 'origin:wasm';
import { toUnicode } from 'punycode/punycode.es6.js';

const cleanHost = (url) => url.hostname.toLowerCase().replace(/\.$/, '');
const canonicalOrigin = (url) => {
  const host = cleanHost(url);
  return host ? `${url.protocol}//${host}${url.port ? ':' + url.port : ''}` : '';
};
const parse = (text) => {
  const url = new URL(text);
  if (
    url.hostname.includes('xn--') &&
    ['https:', 'http:', 'file:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)
  ) {
    for (const label of url.hostname.split('.')) {
      if (
        label.startsWith('xn--') &&
        new URL('https://' + toUnicode(label) + '.invalid').hostname !== label + '.invalid'
      )
        throw new TypeError('invalid IDN');
    }
  }
  return url;
};

export function classifier(config, wasm) {
  const r = config.catalog ? JSON.parse(config.catalog).protectedOrigins : defaults;
  const extra = [];
  for (const origin of config.extraOrigins) {
    const o = canonicalOrigin(parse(origin));
    if (!o) throw new TypeError('invalid extra origin');
    extra.push(o);
    if (/^https?:/.test(o)) extra.push(o.replace(/^http/, 'ws'));
  }
  const core = wasm
    ? new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
    : instantiate({});
  const classify = wasm ? core.protected : core.protected_;
  const encoder = new TextEncoder();
  const write = (value) => {
    const input = encoder.encode(JSON.stringify(value));
    const ptr = core.reserve(input.length) >>> 0;
    new Uint8Array(core.memory.buffer, ptr, input.length).set(input);
  };
  write({ ...r, zones: r.zones ?? [], extra });
  if (core.configure() !== 1) throw new TypeError('invalid origin policy');
  const inherits = (u) =>
    u.protocol === 'about:' && r.inheriting.includes('about:' + u.pathname.toLowerCase());
  function url(text) {
    if (['', 'null', '://'].includes(text)) return false;
    let u;
    try {
      u = parse(text);
      for (let depth = 0; r.innerSchemes.includes(u.protocol.slice(0, -1)); depth++) {
        if (depth === 8) return true;
        u = parse(u.href.slice(u.protocol.length));
      }
      if (u.protocol === 'about:' && r.aboutScheme && !inherits(u)) {
        try {
          u = parse(r.aboutScheme + '://' + u.href.slice(u.protocol.length));
        } catch {}
      }
    } catch {
      return true;
    }
    write([u.protocol.slice(0, -1), cleanHost(u), canonicalOrigin(u)]);
    return classify() !== 0;
  }
  return { url, inheriting: (text) => text === '' || inherits(parse(text)) };
}
