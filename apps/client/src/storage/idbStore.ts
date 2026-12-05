import type {
  DeadLetterItem,
  Incident,
  IncidentCompact,
  MutationEnvelope,
  MutationPriority,
} from '@webpulse/shared';

export interface WalEntry {
  idempotencyKey: string;
  envelope: MutationEnvelope;
  attempts: number;
  enqueuedAt: number;
}

export interface ClientStorage {
  // Incidents local read cache
  putIncidents(incidents: readonly (Incident | IncidentCompact)[]): Promise<void>;
  getIncident(id: string): Promise<Incident | null>;
  listIncidents(): Promise<Incident[]>;

  // Durable Write-Ahead Log (mutation_wal)
  enqueueWal(entry: WalEntry): Promise<void>;
  listWalOrdered(): Promise<WalEntry[]>;
  updateWalAttempts(idempotencyKey: string, attempts: number): Promise<void>;
  deleteWal(idempotencyKey: string): Promise<void>;
  countWal(): Promise<number>;

  // Dead-Letter / Conflict Queue (dead_letter_queue)
  putDeadLetter(item: DeadLetterItem): Promise<void>;
  listDeadLetters(): Promise<DeadLetterItem[]>;
  deleteDeadLetter(idempotencyKey: string): Promise<void>;
  countDeadLetters(): Promise<number>;

  clearAll(): Promise<void>;
}

const PRIORITY_RANK: Record<MutationPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

function sortWalEntries(entries: WalEntry[]): WalEntry[] {
  return entries.sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.envelope.priority] - PRIORITY_RANK[b.envelope.priority];
    if (pDiff !== 0) return pDiff;
    return a.envelope.causalSeq - b.envelope.causalSeq;
  });
}

function mergeIncident(existing: Incident | undefined, incoming: Incident | IncidentCompact): Incident {
  if ('notes' in incoming) {
    return {
      ...incoming,
      steps: incoming.steps ?? existing?.steps,
    };
  }
  return {
    ...(existing ?? {
      notes: '',
      latitude: 0,
      longitude: 0,
      fieldTimestamps: {},
      steps: [],
    }),
    ...incoming,
  };
}

/**
 * In-memory async store implementing the identical ClientStorage contract
 * for deterministic Node/Vitest tests and non-IDB environments.
 */
export class MemoryClientStore implements ClientStorage {
  private readonly incidents = new Map<string, Incident>();
  private readonly wal = new Map<string, WalEntry>();
  private readonly dlq = new Map<string, DeadLetterItem>();

  public async putIncidents(items: readonly (Incident | IncidentCompact)[]): Promise<void> {
    for (const item of items) {
      const merged = mergeIncident(this.incidents.get(item.id), item);
      this.incidents.set(item.id, merged);
    }
  }

  public async getIncident(id: string): Promise<Incident | null> {
    return this.incidents.get(id) ?? null;
  }

  public async listIncidents(): Promise<Incident[]> {
    return [...this.incidents.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  public async enqueueWal(entry: WalEntry): Promise<void> {
    this.wal.set(entry.idempotencyKey, entry);
  }

  public async listWalOrdered(): Promise<WalEntry[]> {
    return sortWalEntries([...this.wal.values()]);
  }

  public async updateWalAttempts(idempotencyKey: string, attempts: number): Promise<void> {
    const entry = this.wal.get(idempotencyKey);
    if (entry) {
      this.wal.set(idempotencyKey, { ...entry, attempts });
    }
  }

  public async deleteWal(idempotencyKey: string): Promise<void> {
    this.wal.delete(idempotencyKey);
  }

  public async countWal(): Promise<number> {
    return this.wal.size;
  }

  public async putDeadLetter(item: DeadLetterItem): Promise<void> {
    this.dlq.set(item.envelope.idempotencyKey, item);
  }

  public async listDeadLetters(): Promise<DeadLetterItem[]> {
    return [...this.dlq.values()].sort((a, b) => a.failedAt - b.failedAt);
  }

  public async deleteDeadLetter(idempotencyKey: string): Promise<void> {
    this.dlq.delete(idempotencyKey);
  }

  public async countDeadLetters(): Promise<number> {
    return this.dlq.size;
  }

  public async clearAll(): Promise<void> {
    this.incidents.clear();
    this.wal.clear();
    this.dlq.clear();
  }
}

const STORE_INCIDENTS = 'incidents_cache';
const STORE_WAL = 'mutation_wal';
const STORE_DLQ = 'dead_letter_queue';
const DB_VERSION = 1;

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Browser IndexedDB durable storage (WP 3D) with 3 object stores:
 * incidents_cache, mutation_wal, and dead_letter_queue.
 */
export class IndexedDbClientStore implements ClientStorage {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(dbName: string) {
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_INCIDENTS)) {
          db.createObjectStore(STORE_INCIDENTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_WAL)) {
          db.createObjectStore(STORE_WAL, { keyPath: 'idempotencyKey' });
        }
        if (!db.objectStoreNames.contains(STORE_DLQ)) {
          db.createObjectStore(STORE_DLQ, { keyPath: 'idempotencyKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
    });
    return this.dbPromise;
  }

  public async putIncidents(items: readonly (Incident | IncidentCompact)[]): Promise<void> {
    if (items.length === 0) return;
    const db = await this.open();
    const tx = db.transaction(STORE_INCIDENTS, 'readwrite');
    const store = tx.objectStore(STORE_INCIDENTS);
    for (const item of items) {
      const existing = await reqToPromise(store.get(item.id) as IDBRequest<Incident | undefined>);
      store.put(mergeIncident(existing, item));
    }
    await txDone(tx);
  }

  public async getIncident(id: string): Promise<Incident | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_INCIDENTS, 'readonly');
    const res = await reqToPromise(tx.objectStore(STORE_INCIDENTS).get(id) as IDBRequest<Incident | undefined>);
    return res ?? null;
  }

  public async listIncidents(): Promise<Incident[]> {
    const db = await this.open();
    const tx = db.transaction(STORE_INCIDENTS, 'readonly');
    const all = await reqToPromise(tx.objectStore(STORE_INCIDENTS).getAll() as IDBRequest<Incident[]>);
    return all.sort((a, b) => a.id.localeCompare(b.id));
  }

  public async enqueueWal(entry: WalEntry): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_WAL, 'readwrite');
    tx.objectStore(STORE_WAL).put(entry);
    await txDone(tx);
  }

  public async listWalOrdered(): Promise<WalEntry[]> {
    const db = await this.open();
    const tx = db.transaction(STORE_WAL, 'readonly');
    const all = await reqToPromise(tx.objectStore(STORE_WAL).getAll() as IDBRequest<WalEntry[]>);
    return sortWalEntries(all);
  }

  public async updateWalAttempts(idempotencyKey: string, attempts: number): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_WAL, 'readwrite');
    const store = tx.objectStore(STORE_WAL);
    const existing = await reqToPromise(store.get(idempotencyKey) as IDBRequest<WalEntry | undefined>);
    if (existing) {
      store.put({ ...existing, attempts });
    }
    await txDone(tx);
  }

  public async deleteWal(idempotencyKey: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_WAL, 'readwrite');
    tx.objectStore(STORE_WAL).delete(idempotencyKey);
    await txDone(tx);
  }

  public async countWal(): Promise<number> {
    const db = await this.open();
    const tx = db.transaction(STORE_WAL, 'readonly');
    return await reqToPromise(tx.objectStore(STORE_WAL).count());
  }

  public async putDeadLetter(item: DeadLetterItem): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_DLQ, 'readwrite');
    tx.objectStore(STORE_DLQ).put({
      ...item,
      idempotencyKey: item.envelope.idempotencyKey,
    });
    await txDone(tx);
  }

  public async listDeadLetters(): Promise<DeadLetterItem[]> {
    const db = await this.open();
    const tx = db.transaction(STORE_DLQ, 'readonly');
    const all = await reqToPromise(
      tx.objectStore(STORE_DLQ).getAll() as IDBRequest<DeadLetterItem[]>,
    );
    return all.sort((a, b) => a.failedAt - b.failedAt);
  }

  public async deleteDeadLetter(idempotencyKey: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_DLQ, 'readwrite');
    tx.objectStore(STORE_DLQ).delete(idempotencyKey);
    await txDone(tx);
  }

  public async countDeadLetters(): Promise<number> {
    const db = await this.open();
    const tx = db.transaction(STORE_DLQ, 'readonly');
    return await reqToPromise(tx.objectStore(STORE_DLQ).count());
  }

  public async clearAll(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([STORE_INCIDENTS, STORE_WAL, STORE_DLQ], 'readwrite');
    tx.objectStore(STORE_INCIDENTS).clear();
    tx.objectStore(STORE_WAL).clear();
    tx.objectStore(STORE_DLQ).clear();
    await txDone(tx);
  }
}

export function createClientStorage(dbName: string): ClientStorage {
  if (typeof indexedDB !== 'undefined') {
    return new IndexedDbClientStore(dbName);
  }
  return new MemoryClientStore();
}
