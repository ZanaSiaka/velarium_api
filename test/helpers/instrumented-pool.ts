// FINANCE F04.7.2d — instrumented node-postgres pool for the PostgreSQL integration suites (tests only).
//
// Counts EVERY statement exactly once, whatever the path used to send it:
// - pool.connect() (promise) and pool.connect(callback) — Pool.query uses the callback form internally;
// - client.query(text | config[, values]) (promise) and client.query(..., callback);
// - Prisma statements inside a transaction (BEGIN … COMMIT/ROLLBACK on ONE client) and outside.
// Per statement it records the client (connection) that sent it, whether that client was inside a
// transaction, and whether the client was still executing another statement (overlap — refused by pg@9).
//
// Barriers (`hold`): a statement matching a predicate is held BEFORE it reaches the server until the
// test releases it. This gives deterministic interleavings (no sleeps): e.g. a reader is held between two
// of its statements while a writer commits. Holding never blocks other clients.
import { Pool, PoolClient, QueryResult } from 'pg';

const CONTROL =
  /^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|SAVEPOINT|RELEASE|DEALLOCATE)/i;

export type Statement = {
  text: string;
  client: number;
  inTransaction: boolean;
  overlap: boolean;
};
export type Counter = {
  total: number;
  inTx: number;
  overlaps: number;
  begins: number;
  commits: number;
  rollbacks: number;
  statements: Statement[];
  clients: Set<number>;
};
export type Hold = {
  reached: Promise<Statement>;
  release: () => void;
  readonly triggered: boolean;
};
type Gate = {
  predicate: (statement: Statement) => boolean;
  triggered: boolean;
  arrive: (s: Statement) => void;
  released: Promise<void>;
  release: () => void;
};
type QueryFn = (...args: unknown[]) => Promise<QueryResult>;
type Callback = (error: Error | null, result?: QueryResult) => void;
type ConnectCallback = (
  error: Error | undefined,
  client?: PoolClient,
  release?: () => void,
) => void;

const emptyCounter = (): Counter => ({
  total: 0,
  inTx: 0,
  overlaps: 0,
  begins: 0,
  commits: 0,
  rollbacks: 0,
  statements: [],
  clients: new Set(),
});

export function createInstrumentedPool(
  connectionString: string | undefined,
  max = 12,
) {
  const pool = new Pool({ connectionString, max });
  const counter: Counter = emptyCounter();
  const gates: Gate[] = [];
  const wrapped = new WeakSet<PoolClient>();
  let sequence = 0;

  const wrap = (client: PoolClient): PoolClient => {
    if (wrapped.has(client)) return client;
    wrapped.add(client);
    const id = ++sequence;
    const query = client.query.bind(client) as unknown as QueryFn;
    let inFlight = 0;
    let inTransaction = false;
    const run = async (...args: unknown[]): Promise<QueryResult> => {
      const first = args[0] as string | { text?: string } | undefined;
      const text = String(
        typeof first === 'string' ? first : (first?.text ?? ''),
      ).trim();
      if (/^BEGIN/i.test(text)) {
        inTransaction = true;
        counter.begins++;
      }
      const statement: Statement = {
        text,
        client: id,
        inTransaction,
        overlap: inFlight > 0,
      };
      if (!CONTROL.test(text)) {
        counter.total++;
        counter.statements.push(statement);
        counter.clients.add(id);
        if (inTransaction) counter.inTx++;
        if (statement.overlap) counter.overlaps++;
      }
      if (/^COMMIT/i.test(text)) counter.commits++;
      if (/^ROLLBACK/i.test(text)) counter.rollbacks++;
      if (/^(COMMIT|ROLLBACK)/i.test(text)) inTransaction = false;
      inFlight++;
      try {
        const gate = gates.find((g) => !g.triggered && g.predicate(statement));
        if (gate) {
          gate.triggered = true;
          gate.arrive(statement);
          await gate.released;
        }
        return await query(...args);
      } finally {
        inFlight--;
      }
    };
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (
      ...args: unknown[]
    ) => {
      if (typeof args[args.length - 1] !== 'function') return run(...args);
      const callback = args.pop() as Callback;
      run(...args).then(
        (result) => callback(null, result),
        (error: Error) => callback(error),
      );
      return undefined;
    };
    return client;
  };

  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  (
    pool as unknown as { connect: (callback?: ConnectCallback) => unknown }
  ).connect = (callback?: ConnectCallback) => {
    const connected = connect().then(wrap);
    if (typeof callback !== 'function') return connected;
    connected.then(
      (client) => callback(undefined, client, () => client.release()),
      (error: Error) => callback(error),
    );
    return undefined;
  };

  return {
    pool,
    counter,
    /** Resets the counters (not the clients: connection ids stay unique for the whole run). */
    reset() {
      Object.assign(counter, emptyCounter());
    },
    /** Holds the FIRST statement matching `predicate` until `release()`; `reached` resolves when it is held. */
    hold(predicate: (statement: Statement) => boolean): Hold {
      let arrive: (s: Statement) => void = () => undefined;
      let release: () => void = () => undefined;
      const reached = new Promise<Statement>((resolve) => (arrive = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      const gate: Gate = {
        predicate,
        triggered: false,
        arrive,
        released,
        release,
      };
      gates.push(gate);
      return {
        reached,
        release: () => {
          gate.triggered = true; // never triggers afterwards
          release();
        },
        get triggered() {
          return gate.triggered;
        },
      };
    },
  };
}
export type InstrumentedPool = ReturnType<typeof createInstrumentedPool>;

/** Runs `work` and returns the statements it sent (counters reset first). */
export async function measure<T>(
  instrumented: InstrumentedPool,
  work: () => Promise<T>,
) {
  instrumented.reset();
  const value = await work();
  const { counter } = instrumented;
  return {
    value,
    total: counter.total,
    inTx: counter.inTx,
    overlaps: counter.overlaps,
    begins: counter.begins,
    commits: counter.commits,
    rollbacks: counter.rollbacks,
    connections: counter.clients.size,
    statements: [...counter.statements],
  };
}
