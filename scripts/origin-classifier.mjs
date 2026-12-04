import { instantiate } from 'origin:js';
import defaults from 'origin:rules';
import bytes from 'origin:wasm';
import arabic from '@unicode/unicode-17.0.0/Bidi_Class/Arabic_Letter/regex.mjs';
import ltr from '@unicode/unicode-17.0.0/Bidi_Class/Left_To_Right/regex.mjs';

import rtl from '@unicode/unicode-17.0.0/Bidi_Class/Right_To_Left/regex.mjs';
import { toUnicode } from 'punycode/punycode.es6.js';
import { protectedStartupSite } from '../classifier-rules.mjs';
import { isSevenLabel } from '../seven.mjs';

const cleanHost = (url) => url.hostname.toLowerCase().replace(/\.$/, '');
const canonicalOrigin = (url) => {
  const host = cleanHost(url);
  return host ? `${url.protocol}//${host}${url.port ? ':' + url.port : ''}` : '';
};
const parse = (text) => {
  const url = new URL(text);
  if (!['https:', 'http:', 'file:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)) return url;
  if (
    Array.from(url.hostname).some(
      (c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || '%#<>?@^|'.includes(c)
    )
  )
    throw new TypeError('invalid domain');
  if (url.hostname.includes('xn--')) {
    for (const label of url.hostname.split('.')) {
      if (!label.startsWith('xn--')) continue;
      const decoded = toUnicode(label);
      if (
        decoded === '\u200c' ||
        decoded === '\u200d' ||
        [...decoded].some((c) => c.codePointAt(0) <= 159 && c.codePointAt(0) >= 127) ||
        ((rtl.test(decoded) || arabic.test(decoded)) && ltr.test(decoded)) ||
        new URL('https://' + decoded + '.invalid').hostname !== label + '.invalid'
      )
        throw new TypeError('invalid IDN');
    }
  }
  return url;
};

function normalize(text, r, inherits) {
  let u, directHttps;
  try {
    if (typeof text !== 'string') return null;
    u = parse(text);
    directHttps = u.protocol === 'https:';
    for (let depth = 0; r.innerSchemes.includes(u.protocol.slice(0, -1)); depth++) {
      if (depth === 8) return null;
      u = parse(u.href.slice(u.protocol.length));
    }
    if (u.protocol === 'about:' && r.aboutScheme && !inherits(u)) {
      try {
        u = parse(r.aboutScheme + '://' + u.href.slice(u.protocol.length));
      } catch {}
    }
  } catch {
    return null;
  }
  return { u, directHttps };
}

export function classifier(config) {
  const { protectedOrigins, seven = defaults.seven } = config.catalog
    ? JSON.parse(config.catalog)
    : defaults;
  const r = { zones: [], ...protectedOrigins };
  const sevenHost = new RegExp(seven.originHostPattern);
  const extra = [];
  for (const origin of config.extraOrigins) {
    const o = canonicalOrigin(parse(origin));
    if (!o) throw new TypeError('invalid extra origin');
    extra.push(o);
    if (/^https?:/.test(o)) extra.push(o.replace(/^http/, 'ws'));
  }
  let wasm = typeof WebAssembly !== 'undefined';
  if (wasm) {
    try {
      new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    } catch (error) {
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      wasm = false;
    }
  }
  const core = wasm
    ? new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
    : instantiate({});
  const protectedHost = wasm ? core.protected : core.protected_;
  const encoder = new TextEncoder();
  const write = (value) => {
    const input = encoder.encode(JSON.stringify(value));
    const ptr = core.reserve(input.length) >>> 0;
    new Uint8Array(core.memory.buffer, ptr, input.length).set(input);
  };
  write({ ...r, extra });
  if (core.configure() !== 1) throw new TypeError('invalid origin policy');
  const inherits = (u) =>
    u.protocol === 'about:' && r.inheriting.includes('about:' + u.pathname.toLowerCase());
  function classify(text) {
    const decision = (role) => ({
      protected: role !== 'ordinary',
      role,
      unparseable: role === 'unparseable',
    });
    if (['', 'null', '://'].includes(text)) return decision('ordinary');
    const parsed = normalize(text, r, inherits);
    if (!parsed) return decision('unparseable');
    const { u, directHttps } = parsed;
    const scheme = u.protocol.slice(0, -1),
      host = cleanHost(u),
      origin = canonicalOrigin(u);
    write([scheme, host, origin]);
    if (protectedHost() === 0) return decision('ordinary');
    if (r.anySchemes.includes(scheme) || r.protectedSchemes.includes(scheme))
      return decision(
        scheme === 'file'
          ? 'file'
          : r.extensionFrames.schemes.includes(scheme)
            ? 'extension'
            : 'browser'
      );
    if (extra.includes(origin)) {
      write([scheme, host, '']);
      if (protectedHost() === 0) return decision('extra');
    }
    const label = directHttps && scheme === seven.originScheme && sevenHost.exec(u.hostname)?.[1];
    return decision(label && isSevenLabel(seven, label) ? 'seven' : 'slicc');
  }
  return {
    classify,
    protectedSite: (origin) => protectedStartupSite(r, parse(origin).hostname),
    url: (text) => classify(text).protected,
    inheriting: (text) => text === '' || inherits(parse(text)),
  };
}
