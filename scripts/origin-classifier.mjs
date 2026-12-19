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
const asciiURL = (text) => {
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
  const host = raw.replace(/%([0-9a-f]{2})/gi, (_, h) =>
    String.fromCharCode(Number.parseInt(h, 16))
  );
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/i.test(host)) return null;
  let url;
  try {
    url = new URL(
      `${scheme}://${userinfo}x${hostPort.slice(raw.length)}${rest.slice(authority.length)}`
    );
  } catch {
    return null;
  }
  return url.hostname === 'x'
    ? { protocol: url.protocol, hostname: host.toLowerCase(), port: url.port }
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
    const ascii = state && asciiURL(text);
    if (!ascii) throw error;
    state.rejected = true;
    return ascii;
  }
  if (!['https:', 'http:', 'file:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)) return url;
  if (
    Array.from(url.hostname).some(
      (c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127 || '%#<>?@^|'.includes(c)
    )
  )
    throw new TypeError('invalid domain');
  if (url.hostname.includes('xn--') && !validHost(url.hostname)) {
    const ascii = state && asciiURL(text);
    if (!ascii || ascii.hostname !== url.hostname) throw new TypeError('invalid IDN');
    state.rejected = true;
    return ascii;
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
