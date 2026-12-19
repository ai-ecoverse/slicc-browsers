import { instantiate } from 'origin:js';
import defaults from 'origin:rules';
import bytes from 'origin:wasm';
import { protectedStartupSite } from '../classifier-rules.mjs';
import { isSevenLabel } from '../seven.mjs';
import { validIDN } from './origin-idna.mjs';

const cleanHost = (url) => url.hostname.toLowerCase().replace(/\.$/, '');
const canonicalOrigin = (url) => {
  const host = cleanHost(url);
  return host ? `${url.protocol}//${host}${url.port ? ':' + url.port : ''}` : '';
};
const encoder = new TextEncoder();
const lead = (b) => {
  if (b < 0xc2 || b > 0xf4) return null;
  if (b < 0xe0) return [1, b & 0x1f, 0x80, 0xbf];
  if (b < 0xf0) return [2, b & 0xf, b === 0xe0 ? 0xa0 : 0x80, b === 0xed ? 0x9f : 0xbf];
  return [3, b & 7, b === 0xf0 ? 0x90 : 0x80, b === 0xf4 ? 0x8f : 0xbf];
};
const utf8 = (input) => {
  let out = '',
    need = 0,
    cp = 0,
    lo = 0x80,
    hi = 0xbf;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    const first = need ? null : lead(b);
    if (need && (b < lo || b > hi)) {
      out += '\ufffd';
      need = 0;
      i--;
    } else if (need) {
      cp = (cp << 6) | (b & 0x3f);
      lo = 0x80;
      hi = 0xbf;
      if (!--need) out += String.fromCodePoint(cp);
    } else if (b < 0x80) out += String.fromCharCode(b);
    else if (first) [need, cp, lo, hi] = first;
    else out += '\ufffd';
  }
  return need ? out + '\ufffd' : out;
};
const lowerASCII = (text) => text.replace(/[A-Z]+/g, (c) => c.toLowerCase());
const writtenLabel = (label) => {
  if (/[^\0-\x7f]/.test(label))
    try {
      const mapped = new URL(`http://${label}.a/`).hostname.slice(0, -2);
      if (mapped && !mapped.includes('.') && !mapped.startsWith('xn--')) return mapped;
    } catch {}
  return lowerASCII(label);
};
const writtenURL = (text) => {
  const t = text.replace(/^[\0- ]+|[\0- ]+$/g, '').replace(/[\t\n\r]/g, '');
  const colon = t.indexOf(':');
  const scheme = t.slice(0, colon);
  if (colon < 0 || !/^(?:https?|wss?|ftp)$/i.test(scheme)) return null;
  const rest = t.slice(colon + 1).replace(/^[/\\]+/, '');
  const end = rest.search(/[/\\?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const userinfo = authority.slice(0, authority.lastIndexOf('@') + 1);
  const hostPort = authority.slice(userinfo.length);
  const raw = hostPort.split(':')[0];
  const encoded = encoder.encode(raw);
  const decoded = [];
  for (let i = 0; i < encoded.length; i++) {
    const hex = encoded[i] === 37 && String.fromCharCode(encoded[i + 1], encoded[i + 2]);
    if (hex && /^[0-9a-f]{2}$/i.test(hex)) {
      decoded.push(Number.parseInt(hex, 16));
      i += 2;
    } else decoded.push(encoded[i]);
  }
  const host = utf8(decoded);
  if (/[\0- #%/:<>?@[\\\]^|\x7f]/.test(host)) return null;
  const labels = host.split(/[.\u3002\uff0e\uff61]/);
  const root = labels.length > 1 && labels.at(-1) === '';
  if (root) labels.pop();
  if (labels.includes('')) return null;
  let url;
  try {
    url = new URL(
      `${scheme}://${userinfo}x${hostPort.slice(raw.length)}${rest.slice(authority.length)}`
    );
  } catch {
    return null;
  }
  return url.hostname === 'x'
    ? {
        protocol: url.protocol,
        hostname: labels.map(writtenLabel).join('.') + (root ? '.' : ''),
        port: url.port,
      }
    : null;
};
const validHost = (host) => {
  try {
    return validIDN(host);
  } catch {
    return false;
  }
};
const parse = (text, state) => {
  let url;
  try {
    url = new URL(text);
  } catch (error) {
    const written = state && writtenURL(text);
    if (!written) throw error;
    state.rejected = true;
    return written;
  }
  if (!['https:', 'http:', 'file:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)) return url;
  if (
    Array.from(url.hostname).some(
      (c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || '%#<>?@^|'.includes(c)
    )
  )
    throw new TypeError('invalid domain');
  if (url.hostname.includes('xn--') && !validHost(url.hostname)) {
    const written = state && writtenURL(text);
    if (!written) throw new TypeError('invalid IDN');
    state.rejected = true;
    return written;
  }
  return url;
};

function normalize(text, r, inherits) {
  let u, directHttps;
  const state = { rejected: false };
  try {
    if (typeof text !== 'string') return null;
    u = parse(text, state);
    directHttps = u.protocol === 'https:';
    for (let depth = 0; r.innerSchemes.includes(u.protocol.slice(0, -1)); depth++) {
      if (depth === 8) return null;
      u = parse(u.href.slice(u.protocol.length), state);
    }
    if (u.protocol === 'about:' && r.aboutScheme && !inherits(u)) {
      try {
        u = parse(r.aboutScheme + '://' + u.href.slice(u.protocol.length));
      } catch {}
    }
  } catch {
    return null;
  }
  return { u, directHttps, rejected: state.rejected };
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
  const write = (value) => {
    const input = encoder.encode(JSON.stringify(value));
    const ptr = core.reserve(input.length) >>> 0;
    new Uint8Array(core.memory.buffer, ptr, input.length).set(input);
  };
  write({ ...r, extra });
  if (core.configure() !== 1) throw new TypeError('invalid origin policy');
  const inherits = (u) =>
    u.protocol === 'about:' && r.inheriting.includes('about:' + u.pathname.toLowerCase());
  function role({ u, directHttps }) {
    const scheme = u.protocol.slice(0, -1),
      host = cleanHost(u),
      origin = canonicalOrigin(u);
    write([scheme, host, origin]);
    if (protectedHost() === 0) return 'ordinary';
    if (r.anySchemes.includes(scheme) || r.protectedSchemes.includes(scheme))
      return scheme === 'file'
        ? 'file'
        : r.extensionFrames.schemes.includes(scheme)
          ? 'extension'
          : 'browser';
    if (extra.includes(origin)) {
      write([scheme, host, '']);
      if (protectedHost() === 0) return 'extra';
    }
    const label = directHttps && scheme === seven.originScheme && sevenHost.exec(u.hostname)?.[1];
    return label && isSevenLabel(seven, label) ? 'seven' : 'slicc';
  }
  function classify(text) {
    const decision = (role) => ({
      protected: role !== 'ordinary',
      role,
      unparseable: role === 'unparseable',
    });
    if (['', 'null', '://'].includes(text)) return decision('ordinary');
    const parsed = normalize(text, r, inherits);
    if (!parsed) return decision('unparseable');
    const found = role(parsed);
    return decision(
      parsed.rejected && found !== 'seven' && found !== 'slicc' ? 'unparseable' : found
    );
  }
  return {
    classify,
    protectedSite: (origin) => protectedStartupSite(r, parse(origin).hostname),
    url: (text) => classify(text).protected,
    inheriting: (text) => text === '' || inherits(parse(text)),
  };
}
