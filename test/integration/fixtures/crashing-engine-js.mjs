import { createInstance as instantiate, prepare } from '../../../scripts/engine-js-runtime.mjs';

export { prepare };

let first = true;
export function createInstance() {
  const raw = instantiate();
  if (!first) return raw;
  first = false;
  return { ...raw, engine_call: () => raw.engine_alloc(0xffffffff) };
}
