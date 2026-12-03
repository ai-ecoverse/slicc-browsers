import { sealedContentEvent } from '../../sealed-events.mjs';
import { projectSealedTraffic } from './sealed-traffic.mjs';

export function projectTargetInfo(info, engine, frame) {
  if (!engine) return info;
  const sealed = frame && engine.sealed(frame);
  if (!sealed && !engine.url(info.url, { readOnly: true })) return info;
  const facts = sealed ? engine.frameClass(frame) : engine.targetClass({ url: info.url });
  const bare = facts.origin ?? '';
  return { ...info, url: bare, title: bare };
}

export function sealedEventFilter(engine, originRead) {
  const isSealed = (frame) =>
    engine.sealed({ ...frame, originRead: originRead?.(frame) ?? frame.originRead });
  const sessions = new Map();
  return (event, currentFrame) => {
    if (!engine) return false;
    const { method, params, sessionId } = event;
    if (method === 'Target.detachedFromTarget') sessions.delete(params.sessionId);
    const sealed = sessions.get(sessionId) ?? new Set();
    if (method === 'Page.frameNavigated') {
      if (!params.frame.parentId) sealed.clear();
      if (isSealed(params.frame)) sealed.add(params.frame.id);
      else sealed.delete(params.frame.id);
      sessions.set(sessionId, sealed);
    }
    if (method === 'Page.frameDetached') sealed.delete(params.frameId);
    if (!sealedContentEvent(method)) return false;
    const root = currentFrame();
    const frameId = params.context?.auxData?.frameId ?? params.frameId ?? params.header?.frameId;
    return Boolean(
      (root && (isSealed(root) || sealed.has(root.id))) ||
        (frameId ? sealed.has(frameId) : sealed.size)
    );
  };
}

export function redactPageEvent(event, engine, options = {}, frame, traffic) {
  if (!engine) return event;
  const protectedEvent = traffic
    ? traffic.event(event, frame)
    : frame && engine.sealed(frame) && projectSealedTraffic(event);
  if (protectedEvent) return protectedEvent;
  const admitted =
    options.admitProtectedNavigation &&
    event.method === 'Network.requestIntercepted' &&
    frame &&
    !engine.sealed(frame);
  if (
    !event.method.startsWith('Page.') &&
    (!event.method.startsWith('Network.') || options.redirectSecrets || admitted)
  )
    return event;
  const project = (url) => {
    const c = engine.targetClass({ url });
    return c.protected ? (c.origin ?? '') : url;
  };
  const scrubText = (text) => text.replace(/[a-z][a-z\d+.-]*:\/\/[^\s<>"'\\]+/gi, project);
  const walk = (value) => {
    if (typeof value === 'string') return scrubText(value);
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (typeof item === 'string' && key.toLowerCase().endsWith('url')) {
          return [key, project(item)];
        } else if (
          key === 'urlFragment' &&
          [value.url, value.unreachableUrl].some(
            (url) => typeof url === 'string' && engine.url(url)
          )
        ) {
          return [key, ''];
        }
        return [key, walk(item)];
      })
    );
  };
  return { ...event, params: walk(event.params) };
}
