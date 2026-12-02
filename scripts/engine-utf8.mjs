import { charCodeAt, typedLength } from '../engine/builtins.mjs';

const {
  decodeURIComponent,
  encodeURIComponent,
  TextDecoder: Decoder,
  TextEncoder: Encoder,
  Uint8Array,
} = globalThis;
const { parseInt } = globalThis.Number;
const hex = '0123456789abcdef';

export const TextEncoder =
  Encoder ??
  class {
    encode(text) {
      const escaped = encodeURIComponent(text);
      let length = escaped.length;
      for (let i = 0; i < escaped.length; i++) if (escaped[i] === '%') length -= 2;
      const out = new Uint8Array(length);
      for (let i = 0, j = 0; j < length; j++) {
        if (escaped[i] === '%') {
          out[j] = parseInt(escaped[i + 1] + escaped[i + 2], 16);
          i += 3;
        } else out[j] = charCodeAt(escaped, i++);
      }
      return out;
    }
  };

export const TextDecoder =
  Decoder ??
  class {
    decode(bytes) {
      let escaped = '';
      const length = typedLength(bytes);
      for (let i = 0; i < length; i++) escaped += '%' + hex[bytes[i] >> 4] + hex[bytes[i] & 15];
      return decodeURIComponent(escaped);
    }
  };
