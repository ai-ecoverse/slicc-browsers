import { instantiate } from 'wasm2js:engine';

export function createInstance() {
  let high;
  const instance = instantiate({ env: { setTempRet0: (word) => (high = word) } });
  const packed = (fn) => (ptr, length) => {
    const low = fn(ptr, length);
    return (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
  };
  return {
    ...instance,
    engine_init: packed(instance.engine_init),
    engine_call: packed(instance.engine_call),
  };
}

export function prepare() {}
