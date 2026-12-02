const {
  ArrayBuffer,
  BigInt,
  Boolean,
  Error,
  Float32Array,
  Float64Array,
  Int8Array,
  Int16Array,
  Int32Array,
  Map,
  Number,
  Uint8Array,
  Uint16Array,
  Uint32Array,
  WeakMap,
  WeakRef,
} = globalThis;
const { abs, ceil, clz32, floor, fround, imul, max, min, sqrt, trunc } = globalThis.Math;
const Math = { abs, ceil, clz32, floor, fround, imul, max, min, sqrt, trunc };
const { create, hasOwn, keys, prototype, setPrototypeOf, values } = globalThis.Object;
const Object = { create, hasOwn, keys, prototype, values };
const { isArray, prototype: arrayPrototype } = globalThis.Array;
const Array = { isArray };
const { isInteger } = Number;
const { asUintN } = BigInt;
const { parse, stringify } = globalThis.JSON;

function data(value) {
  if (value === null || typeof value !== 'object') return value;
  if (isArray(value)) {
    const out = setPrototypeOf([], null);
    for (let i = 0; i < value.length; i++) out[i] = data(value[i]);
    return out;
  }
  const out = create(null);
  const names = keys(value);
  for (let i = 0; i < names.length; i++) out[names[i]] = data(value[names[i]]);
  return out;
}

const JSON = {
  parse,
  stringify(value, replacer) {
    const inherited = hasOwn(prototype, 'toJSON') || hasOwn(arrayPrototype, 'toJSON');
    return stringify(inherited ? data(value) : value, replacer);
  },
};

export {
  Array,
  ArrayBuffer,
  asUintN as 'BigInt.asUintN',
  BigInt,
  Boolean,
  Error,
  Float32Array,
  Float64Array,
  Int8Array,
  Int16Array,
  Int32Array,
  isInteger as 'Number.isInteger',
  JSON,
  Map,
  Math,
  Number,
  Object,
  Uint8Array,
  Uint16Array,
  Uint32Array,
  WeakMap,
  WeakRef,
};
