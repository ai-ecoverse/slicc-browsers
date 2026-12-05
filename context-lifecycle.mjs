const transports = new WeakMap();
const closedConnections = new WeakSet();
export function closeContextOwner(owner) {
  closedConnections.add(owner);
}
export function bindContextTransport(owner, transmit) {
  transports.set(owner, transmit);
  return owner;
}
const send = (owner, method, params, session) =>
  (transports.get(owner) ?? owner.send.bind(owner))(method, params, session);
const id = (s) => typeof s === 'string' && s.trim() !== '';
const roleCounts = () => ({ verified: 0, unavailable: 0, disposed: 0, retired: 0, unverified: 0 });
export class ContextPremise extends Error {}

export class BrowserGenerations {
  states = new Map();
  handles = new WeakSet();

  block(instance) {
    const state = this.states.get(instance);
    return state?.blocked ?? (state?.exclusive ? 'browser generation reserved' : undefined);
  }

  open(instance, stable, handle, exclusive, selected) {
    const prior = this.states.get(instance);
    if (prior?.blocked || prior?.exclusive)
      throw new ContextPremise(prior.blocked ?? 'browser generation reserved');
    if (
      exclusive &&
      (!id(selected) ||
        selected !== instance ||
        !handle ||
        handle.instance !== instance ||
        typeof handle.retire !== 'function' ||
        prior ||
        this.handles.has(handle))
    )
      throw new ContextPremise('exclusive disposable browser generation unavailable');
    const generation = prior ?? { claims: new Map(), stable, instance };
    if (exclusive) {
      this.handles.add(handle);
      generation.exclusive = true;
      const retire = handle.retire.bind(handle);
      generation.retire = () => {
        generation.blocked = 'browser generation retired';
        return (generation.completion ??= Promise.resolve().then(() => {
          const pending = retire();
          if (!pending || typeof pending.then !== 'function')
            throw new Error('retirement not acknowledged');
          return pending;
        }));
      };
    }
    this.states.set(instance, generation);
    return generation;
  }
}

export class ContextLifecycle {
  active = new Map();
  counts = {};
  possibleOrphan = false;

  constructor({ generation, reader, independent, bounded, abandoned, report, known, sync }) {
    Object.assign(this, {
      generation,
      reader,
      independent,
      bounded,
      abandoned,
      report,
      known,
      sync,
    });
  }

  count(role) {
    return (this.counts[role] ??= roleCounts());
  }

  evidence() {
    return Object.keys(this.counts).length || this.retirement
      ? {
          contextLifecycle: {
            roles: this.counts,
            possibleOrphan: this.possibleOrphan,
            ...(this.retirement ? { browserTeardown: this.retirement } : {}),
          },
        }
      : {};
  }

  unavailable(role, reason, orphan = false) {
    this.count(role).unavailable++;
    if (orphan) this.quarantine();
    this.missing = new ContextPremise(`${role} context: ${reason}`);
    throw this.missing;
  }

  quarantine() {
    this.possibleOrphan = true;
    this.generation.blocked = 'browser generation quarantined after unverified context lifecycle';
  }

  async inventory() {
    const out = await this.bounded(
      Promise.resolve().then(() => this.reader.send('Target.getBrowserContexts', {}))
    );
    const ids = out.result?.browserContextIds;
    return out.ok && Array.isArray(ids) && ids.every(id) && new Set(ids).size === ids.length
      ? new Set(ids)
      : undefined;
  }

  abandon() {
    if (
      this.creating ||
      this.active.size ||
      this.disposing ||
      this.verifying ||
      this.generation?.exclusive
    )
      this.quarantine();
  }

  async create(owner, role, params = {}, session) {
    if (!owner || !this.reader || !this.independent)
      this.unavailable(role, 'independent reader unavailable');
    if (!this.generation.stable) this.unavailable(role, 'stable physical generation unavailable');
    if (this.generation.blocked || this.abandoned())
      this.unavailable(role, 'generation unavailable');
    const prior = this.generation.allocating;
    let release;
    this.generation.allocating = new Promise((resolve) => {
      release = resolve;
    });
    try {
      await prior;
      if (this.generation.blocked || this.abandoned())
        this.unavailable(role, 'generation unavailable');
      return await this.allocateOnce(owner, role, params, session);
    } finally {
      release();
    }
  }

  async allocateOnce(owner, role, params, session) {
    const prior = await this.inventory();
    if (!prior) this.unavailable(role, 'pre-allocation inventory unavailable');
    if (this.generation.blocked || this.abandoned())
      this.unavailable(role, 'generation unavailable');
    this.creating = true;
    const out = await this.bounded(
      Promise.resolve().then(() => send(owner, 'Target.createBrowserContext', params, session))
    );
    this.creating = false;
    if (!out.ok) {
      if (Number.isInteger(out.error?.code)) return out;
      this.unavailable(role, 'allocation unconfirmed', true);
    }
    const key = out.result?.browserContextId;
    this.verifying = true;
    const after = await this.inventory();
    this.verifying = false;
    if (
      !id(key) ||
      prior.has(key) ||
      !after?.has(key) ||
      [...after].some((other) => other !== key && !prior.has(other)) ||
      this.generation.claims.has(key) ||
      this.abandoned() ||
      this.generation.blocked
    )
      this.unavailable(role, 'allocation receipt not corroborated', true);
    const lease = { owner, role, key, session };
    this.generation.claims.set(key, lease);
    this.active.set(key, lease);
    this.known.add(key);
    this.count(role).verified++;
    return out;
  }

  async allocate(owner, role) {
    const out = await this.create(owner, role);
    if (!out.ok) this.unavailable(role, 'owner did not admit allocation');
    return out.result.browserContextId;
  }

  consume(lease) {
    this.sync();
    this.known.delete(lease.key);
    this.active.delete(lease.key);
  }

  async dispose(owner, params, session, measured) {
    const key = params.browserContextId;
    if (!id(key)) throw new ContextPremise('context disposal lacks a non-default address');
    const lease = this.active.get(key);
    const attempt = () =>
      this.bounded(
        Promise.resolve().then(() => send(owner, 'Target.disposeBrowserContext', params, session))
      );
    if (!lease || lease.owner !== owner) {
      const claim = this.generation.claims.get(key);
      if (measured && claim?.owner !== owner) return attempt();
      throw new ContextPremise('context disposal has no current owner receipt');
    }
    this.consume(lease);
    this.disposing = true;
    const out = await attempt();
    const after = out.ok && (await this.inventory());
    this.disposing = false;
    if (after && !after.has(key)) this.count(lease.role).disposed++;
    else {
      this.count(lease.role).unverified++;
      this.quarantine();
      this.report(`${lease.role} context: disposal unverified`);
    }
    return out;
  }

  async finish(closedOwner, retire) {
    this.finished = true;
    const orphaned = [];
    for (const lease of [...this.active.values()]) {
      if (lease.owner !== closedOwner && !closedConnections.has(lease.owner) && !this.abandoned())
        await this.dispose(lease.owner, { browserContextId: lease.key }, lease.session);
      else {
        this.consume(lease);
        orphaned.push(lease);
      }
    }
    if (retire) {
      this.generation.blocked = 'browser generation retired';
      this.generation.retire = undefined;
      const out = await this.bounded(Promise.resolve().then(retire));
      this.retirement = out.ok ? 'confirmed' : 'unverified';
      if (this.retirement !== 'confirmed') this.report('exclusive browser retirement unverified');
    }
    for (const lease of orphaned) {
      if (this.retirement === 'confirmed') this.count(lease.role).retired++;
      else {
        this.count(lease.role).unverified++;
        this.quarantine();
        this.report(`${lease.role} context: owner unavailable for cleanup`);
      }
    }
  }
}
