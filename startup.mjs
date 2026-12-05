import bundle from './startup-bundle.json' with { type: 'json' };

const gate = bundle.gate.replace('CLASSIFIER(config)', () => bundle.classifier + '(config)');

function quote(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) throw new TypeError('invalid startup text');
  return (
    '"' +
    text.replace(
      /[^ !#-\x5b\x5d-~]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
    ) +
    '"'
  );
}

export function wrapStartupScript(source, { hook, secret, extraOrigins = [], catalog = '' }) {
  const id = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v) && v.length === 32;
  if (!id(hook) || !id(secret) || hook === secret || !Array.isArray(extraOrigins))
    throw new TypeError('invalid startup options');
  return `${gate}(${quote('__sliccStartup' + hook)},${quote(secret)},${quote(source)},[${Array.from(extraOrigins, quote).join(',')}],${quote(catalog)});`;
}
