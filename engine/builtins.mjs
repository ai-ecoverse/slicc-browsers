const { Array, Map, Object, Reflect, RegExp, String, Uint8Array, WeakMap } = globalThis;
const { apply } = Reflect;
export const method =
  (fn) =>
  (self, ...args) =>
    apply(fn, self, args);
const getter = (prototype, key) => method(Object.getOwnPropertyDescriptor(prototype, key).get);
export const typedLength = getter(Object.getPrototypeOf(Uint8Array.prototype), 'length');
export const byteLength = getter(globalThis.ArrayBuffer.prototype, 'byteLength');
export const typedSet = method(Uint8Array.prototype.set);
export const copyWithin = method(Uint8Array.prototype.copyWithin);
export const fill = method(Uint8Array.prototype.fill);
export const charCodeAt = method(String.prototype.charCodeAt);
export const wellFormed = method(String.prototype.toWellFormed);
export const startsWith = method(String.prototype.startsWith);
export const exec = method(RegExp.prototype.exec);
export const { isArray } = Array;
export const includes = method(Array.prototype.includes);
export const every = method(Array.prototype.every);
export const weakGet = method(WeakMap.prototype.get);
export const weakSet = method(WeakMap.prototype.set);
export const mapGet = method(Map.prototype.get);
export const mapSet = method(Map.prototype.set);
export const mapDelete = method(Map.prototype.delete);
export const forEachEntry = method(Map.prototype.forEach);
export const deref = method(globalThis.WeakRef.prototype.deref);
const { setPrototypeOf } = Object;
export function list(values, convert, accept = () => true) {
  const out = setPrototypeOf([], null);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (accept(v)) out[out.length] = convert(v);
  }
  return out;
}
