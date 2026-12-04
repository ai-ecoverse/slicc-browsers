import valid from 'origin:idna';
import { decode, encode } from 'punycode/punycode.es6.js';
import checks from 'tr46/lib/regexes.js';

function bidiLabel(label) {
  if (!label) return true;
  const first = String.fromCodePoint(label.codePointAt(0));
  if (checks.bidiS1LTR.test(first)) return checks.bidiS5.test(label) && checks.bidiS6.test(label);
  return (
    checks.bidiS1RTL.test(first) &&
    checks.bidiS2.test(label) &&
    checks.bidiS3.test(label) &&
    !(checks.bidiS4EN.test(label) && checks.bidiS4AN.test(label))
  );
}

function validJoiners(chars) {
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c !== '\u200c' && c !== '\u200d') continue;
    if (i && checks.combiningClassVirama.test(chars[i - 1])) continue;
    if (c === '\u200d') return false;
    let left = i,
      right = i + 1;
    while (left && chars[left - 1] !== '\u200c' && chars[left - 1] !== '\u200d') left--;
    while (right < chars.length && chars[right] !== '\u200c' && chars[right] !== '\u200d') right++;
    if (!checks.validZWNJ.test(chars.slice(left, right).join(''))) return false;
  }
  return true;
}

function unicodeLabel(label) {
  if (!label.startsWith('xn--')) return label;
  if (label.length > 2004) return null;
  const decoded = decode(label.slice(4)),
    chars = Array.from(decoded);
  if (
    !chars.length ||
    chars.length > 1000 ||
    !valid.test(decoded) ||
    chars.some(
      (c) => c.codePointAt(0) <= 32 || c.codePointAt(0) === 127 || '.%#/:<>?@[\\]^|'.includes(c)
    ) ||
    !chars.some((c) => c.codePointAt(0) > 127) ||
    decoded.normalize('NFC') !== decoded ||
    checks.combiningMarks.test(chars[0]) ||
    !validJoiners(chars) ||
    'xn--' + encode(decoded) !== label
  )
    return null;
  return decoded;
}

export function validIDN(host) {
  const labels = host.split('.').map(unicodeLabel);
  if (labels.includes(null)) return false;
  return !checks.bidiDomain.test(labels.join('.')) || labels.every(bidiLabel);
}
