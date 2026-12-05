const transports = new WeakMap();
const connections = new WeakMap();
const closedConnections = new WeakSet();
const connection = (owner) => connections.get(owner) ?? owner;
export function closeContextOwner(owner) {
  closedConnections.add(connection(owner));
}
export function bindContextTransport(owner, transmit, original) {
  connections.set(owner, connection(original));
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

export function retireBrowser(generation, ms) {
  if (!generation?.exclusive) return undefined;
  if (!generation.retirement) {
    let timer;
    generation.retirement = Promise.race([
      generation.retire().then(
        () => 'confirmed',
        () => 'unverified'
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('unverified'), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  return generation.retirement;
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

  checkPremise() {
    if (this.missing) throw this.missing;
  }

  count(role) {
    return (this.counts[role] ??= roleCounts());
  }

  evidence() {
    return Object.keys(this.counts).length || this.retirement || this.possibleOrphan
      ? {
          contextLifecycle: {
            roles: this.counts,
            possibleOrphan: this.possibleOrphan,
            ...(this.possibleOrphan ? { firstUnverified: this.generation.firstUnverified } : {}),
            ...(this.retirement ? { browserTeardown: this.retirement } : {}),
          },
        }
      : {};
  }

  unavailable(role, reason, orphan = false) {
    this.count(role).unavailable++;
    if (orphan) this.quarantine(`${role} context: ${reason}`);
    this.missing = new ContextPremise(`${role} context: ${reason}`);
    this.report(this.missing.message);
    throw this.missing;
  }

  quarantine(reason) {
    this.possibleOrphan = true;
    this.generation.firstUnverified ??= reason;
    this.generation.blocked ??= `browser generation quarantined: ${reason}`;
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
    const pending = this.creating ?? this.verifying;
    if (pending) this.quarantine(`${pending} context: allocation unresolved at row timeout`);
    else if (this.disposing)
      this.quarantine(`${this.disposing} context: disposal unresolved at row timeout`);
    else if (this.active.size) this.quarantine('row timeout with owned context still active');
    else if (this.generation?.exclusive)
      this.quarantine('row timeout with exclusive browser still active');
  }

  current(owner) {
    return (
      !this.finished &&
      !closedConnections.has(connection(owner)) &&
      !this.abandoned() &&
      !this.generation.blocked
    );
  }

  async create(owner, role, params = {}, session) {
    if (!owner || !this.reader || !this.independent)
      this.unavailable(role, 'independent reader unavailable');
    if (!this.generation.stable) this.unavailable(role, 'stable physical generation unavailable');
    if (!this.current(owner)) this.unavailable(role, 'generation unavailable');
    const prior = this.generation.allocating;
    let release;
    this.generation.allocating = new Promise((resolve) => {
      release = resolve;
    });
    try {
      await prior;
      if (!this.current(owner)) this.unavailable(role, 'generation unavailable');
      return await this.allocateOnce(owner, role, params, session);
    } finally {
      release();
    }
  }

  async allocateOnce(owner, role, params, session) {
    const prior = await this.inventory();
    if (!prior) this.unavailable(role, 'pre-allocation inventory unavailable');
    if (!this.current(owner)) this.unavailable(role, 'generation unavailable');
    this.creating = role;
    const out = await this.bounded(
      Promise.resolve().then(() => send(owner, 'Target.createBrowserContext', params, session))
    );
    this.creating = undefined;
    const key = out.result?.browserContextId;
    this.verifying = role;
    const after = await this.inventory();
    this.verifying = undefined;
    if (!out.ok) {
      if (!Number.isInteger(out.error?.code))
        this.unavailable(role, 'allocation unconfirmed', true);
      if (!after || [...after].some((other) => !prior.has(other))) {
        this.count(role).unverified++;
        this.quarantine(`${role} context: error reply with unverified backend allocation`);
        this.report(`${role} context: error reply with unverified backend allocation`);
      }
      return out;
    }
    if (
      !id(key) ||
      prior.has(key) ||
      !after?.has(key) ||
      [...after].some((other) => other !== key && !prior.has(other)) ||
      this.generation.claims.has(key) ||
      !this.current(owner)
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
    this.disposing = lease.role;
    const out = await attempt();
    const after = out.ok && (await this.inventory());
    this.disposing = undefined;
    if (after && !after.has(key)) this.count(lease.role).disposed++;
    else {
      this.count(lease.role).unverified++;
      this.quarantine(`${lease.role} context: disposal unverified`);
      this.report(`${lease.role} context: disposal unverified`);
    }
    return out;
  }

  async finish(closedOwner, retire) {
    this.finished = true;
    if (this.creating || this.verifying) {
      this.quarantine('context allocation unresolved at leg end');
      this.report('context allocation unresolved at leg end');
    }
    const orphaned = [];
    for (const lease of [...this.active.values()]) {
      if (
        lease.owner !== closedOwner &&
        !closedConnections.has(connection(lease.owner)) &&
        !this.abandoned()
      )
        await this.dispose(lease.owner, { browserContextId: lease.key }, lease.session);
      else {
        this.consume(lease);
        orphaned.push(lease);
      }
    }
    if (retire) {
      this.retirement = await retire();
      if (this.retirement !== 'confirmed') this.report('exclusive browser retirement unverified');
    }
    for (const lease of orphaned) {
      if (this.retirement === 'confirmed') this.count(lease.role).retired++;
      else {
        this.count(lease.role).unverified++;
        this.quarantine(`${lease.role} context: owner unavailable for cleanup`);
        this.report(`${lease.role} context: owner unavailable for cleanup`);
      }
    }
  }
}
