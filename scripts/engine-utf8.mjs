export const TextEncoder =
  globalThis.TextEncoder ??
  class {
    encode(text) {
      const escaped = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) =>
        String.fromCharCode(Number.parseInt(hex, 16))
      );
      return Uint8Array.from(escaped, (c) => c.charCodeAt(0));
    }
  };

export const TextDecoder =
  globalThis.TextDecoder ??
  class {
    decode(bytes) {
      return decodeURIComponent(
        Array.from(bytes, (b) => `%${b.toString(16).padStart(2, '0')}`).join('')
      );
    }
  };
