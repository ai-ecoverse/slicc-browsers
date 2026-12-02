export function redactPageEvent(event, engine) {
  if (!engine || !event.method.startsWith('Page.')) return event;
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
