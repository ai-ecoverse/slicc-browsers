import bytes from './engine-wasm.mjs';

let compiled;

export function createInstance() {
  compiled ??= new WebAssembly.Module(bytes);
  return new WebAssembly.Instance(compiled).exports;
}

export async function prepare() {
  compiled ??= await WebAssembly.compile(bytes);
}
