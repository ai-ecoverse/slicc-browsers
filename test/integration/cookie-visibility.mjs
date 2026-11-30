import catalog from '../../catalog.json' with { type: 'json' };
import { credentialOrigins, protectedOrigins } from '../../protected.mjs';

const reads = 'signin-cookies-open-reads';
const events = 'signin-cookies-open-events';
export const cookieCapabilities = ({ openReads = false, openEvents = false } = {}) => ({
  ...(openReads ? { [reads]: true } : {}),
  ...(openEvents ? { [events]: true } : {}),
});
const parsed = (text) => {
  try {
    return typeof text === 'string' ? new URL(text) : null;
  } catch {
    return null;
  }
};
const domainName = (text) => {
  if (typeof text !== 'string') return null;
  const d = text.toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(d)
    ? d
    : null;
};
const keySite = (key) => (typeof key === 'string' ? key : key?.topLevelSite);
const cookieField = (name) => /^(?:cookie|set-cookie)$/i.test(name);

export function cookieVisibility(options) {
  const rules = options.protectedOrigins ?? catalog.protectedOrigins;
  const page = protectedOrigins(rules, options.extraOrigins);
  const cred = credentialOrigins(options.credentialOrigins);
  const denied = credentialOrigins({
    origins: cred
      .hosts()
      .filter(
        (host) =>
          page.cookieDomain(host) ||
          [
            ...rules.hosts,
            ...rules.domains,
            ...(options.extraOrigins ?? []).map((v) => parsed(v)?.hostname).filter(Boolean),
          ].some((h) => host.endsWith(`.${h}`))
      )
      .map((h) => `https://${h}`),
  });
  const mutants = options.mutants ?? {};
  const protectedDomain = (domain) => !mutants.allowProtectedCookie && page.cookieDomain(domain);
  const blocked = (cookie, open) => {
    const domain = domainName(cookie?.domain);
    if (cookie?.domain !== undefined && !domain) return !mutants.allowMalformedDomain;
    const url = cookie?.url;
    if (!domain && !url) return true;
    if (open && mutants.allowParentCookie && domain === 'sliccy.ai') return false;
    if (domain && protectedDomain(domain)) return true;
    const match = open ? denied : cred;
    const outside = !open || !mutants.allowOutsideOpening;
    if (outside && domain && match.cookieDomain(domain)) return true;
    for (const [value, site] of [
      [url, false],
      [keySite(cookie.partitionKey), true],
    ]) {
      if (value === undefined && !(site && cookie.partitionKey !== undefined)) continue;
      const u = parsed(value);
      if (
        !u?.hostname ||
        page.url(value) ||
        !['https:', 'http:'].includes(u.protocol) ||
        protectedDomain(u.hostname)
      )
        return true;
      if (outside && (site ? match.topLevelSite(value) : match.url(value))) return true;
    }
    return false;
  };
  const allowLine = (line, url) => {
    const [pair, ...attrs] = String(line).split(';');
    if (!/^\s*[!#$%&'*+.^_`|~\w-]+=[^\r\n;]*$/.test(pair))
      return Boolean(mutants.allowMalformedLine);
    const domains = attrs.filter((a) => /^\s*domain\b/i.test(a));
    if (domains.length > 1) return false;
    const domain = domains.length
      ? (/^\s*domain\s*=\s*([^\s;]+)\s*$/i.exec(domains[0])?.[1] ?? '')
      : undefined;
    return !blocked({ url, domain }, options.openEvents);
  };
  const openEvents = options.openEvents && !mutants.hideOpenedEvents;
  const known = new Map();
  const event = (input) => {
    const { method, sessionId } = input;
    const p = input.params ?? {};
    if (method === 'Audits.issueAdded') {
      const issue = p.issue?.details?.cookieIssueDetails;
      if (!issue) return input;
      const url = issue.cookieUrl ?? issue.request?.url;
      const domain = issue.cookie?.domain;
      if (!url && !domain) return mutants.allowUnknownIssue ? input : null;
      if (
        blocked({ url, domain }, openEvents) ||
        (issue.rawCookieLine !== undefined &&
          !allowLine(issue.rawCookieLine, url ?? 'https://' + domain))
      )
        return null;
      return input;
    }
    if (!method.startsWith('Network.') && method !== 'Fetch.requestPaused') return input;
    const key = `${sessionId}/${p.requestId}`;
    const direct = p.request?.url ?? p.response?.url;
    if (method === 'Network.requestWillBeSent') known.set(key, direct);
    const url = direct ?? known.get(key);
    if (url && page.url(url)) return null;
    const allowed = url ? !blocked({ url }, openEvents) : Boolean(mutants.allowUnknownEvent);
    const copy = structuredClone(input);
    const lists = ['associatedCookies', 'blockedCookies', 'exemptedCookies'];
    for (const list of lists)
      if (p[list])
        copy.params[list] = p[list].filter(
          (entry) =>
            (url || mutants.allowUnknownEvent) &&
            (!blocked(entry.cookie ?? entry, openEvents) ||
              (mutants.allowParentInList && entry.cookie?.domain === '.sliccy.ai') ||
              (mutants.allowPartitionInList &&
                keySite(entry.cookie?.partitionKey) === 'https://sliccy.ai'))
        );
    for (const obj of [copy.params, copy.params.response, copy.params.request].filter(Boolean)) {
      const lines = [];
      for (const [k, v] of Object.entries(obj.headers ?? {}))
        if (k.toLowerCase() === 'set-cookie') lines.push(...String(v).split(/\r?\n/));
      for (const { name, value } of obj.responseHeaders ?? [])
        if (name.toLowerCase() === 'set-cookie') lines.push(...value.split(/\r?\n/));
      for (const k of ['headersText', 'requestHeadersText'])
        for (const s of (obj[k] ?? '').split(/\r?\n/))
          if (/^set-cookie\s*:/i.test(s)) lines.push(s.slice(s.indexOf(':') + 1).trim());
      const withheld =
        !allowed || (!mutants.allowProtectedLine && lines.some((s) => !allowLine(s, url)));
      const strip = (name) =>
        cookieField(name) && (name.toLowerCase() === 'cookie' ? !allowed : withheld);
      for (const name of Object.keys(obj.headers ?? {})) if (strip(name)) delete obj.headers[name];
      if (obj.responseHeaders)
        obj.responseHeaders = obj.responseHeaders.filter((h) => !strip(h.name));
      for (const k of ['headersText', 'requestHeadersText'])
        if (obj[k])
          obj[k] = obj[k]
            .split(/(?<=\n)/)
            .filter((s) => !strip(s.split(':')[0].trim()))
            .join('');
    }
    return copy;
  };
  return {
    blocked: (cookie) =>
      !(mutants.allowVaultRead && cookie.domain === 'vault.sliccy.ai') &&
      blocked(cookie, options.openReads && !mutants.hideOpenedCookie),
    event,
    capabilities: cookieCapabilities(options),
    page,
  };
}
