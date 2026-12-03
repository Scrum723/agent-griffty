/**
 * Pure Firestore sync helpers (no firebase-admin). Used by FirestoreStore and unit tests.
 */

export function stripUndefined<T>(value: T): T {
  if (value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => stripUndefined(v)) as T;
  if (value instanceof Date) return value;
  if (value && typeof value === "object") {
    // Leave Firestore Timestamp-like objects intact (they are not plain maps).
    if (typeof (value as { toDate?: unknown }).toDate === "function") return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

function isTimestampLike(value: object): value is { toDate: () => Date } {
  return typeof (value as { toDate?: unknown }).toDate === "function";
}

/** Canonical JSON (sorted keys) so equal documents hash equal regardless of key order. */
export function canon(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === "object" && !Array.isArray(value) && isTimestampLike(value)) {
    try {
      return JSON.stringify(value.toDate().toISOString());
    } catch {
      // fall through to plain-object handling
    }
  }
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function eventLoadLimit(env: NodeJS.Dict<string | undefined> = process.env): number {
  const raw = env.GRIFFTY_EVENT_LOAD_LIMIT;
  if (raw === undefined || raw === "") return 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

export function firestoreCacheMs(env: NodeJS.Dict<string | undefined> = process.env): number {
  const raw = env.GRIFFTY_FIRESTORE_CACHE_MS;
  if (raw === undefined || raw === "") return 30_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
}

export type EventLike = { ts?: string };

/**
 * Ascending by `ts`. Missing `ts` sorts as oldest so `slice(-N)` keeps dated events.
 * Safe when some event docs were written without a `ts` field.
 */
export function sortEventsByTs<T extends EventLike>(events: T[]): T[] {
  return [...events].sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
}

/** Keep the newest `limit` events (by ts). `limit <= 0` means no cap. */
export function capEventsNewest<T extends EventLike>(events: T[], limit: number): T[] {
  const sorted = sortEventsByTs(events);
  if (!limit || limit <= 0 || sorted.length <= limit) return sorted;
  return sorted.slice(-limit);
}

export interface PlannedWrite {
  col: string;
  id: string;
  key: string;
  clean: object;
  sig: string;
}

/**
 * Collections whose documents are fully represented in a loaded world (or, for
 * `events`, only the loaded window). Orphans in `known` can be deleted.
 * `world/current` is a singleton and is never deleted.
 */
export const TRACKED_COLLECTIONS = [
  "operators",
  "platforms",
  "opportunities",
  "tasks",
  "ledger",
  "adsAccounts",
  "wallets",
  "campaigns",
  "creatives",
  "alerts",
  "kpiDaily",
  "signIntents",
  "socialPosts",
  "notifications",
  "events",
] as const;

export class DocumentTracker {
  private readonly known = new Map<string, string>();

  static key(col: string, id: string): string {
    return `${col}/${id}`;
  }

  remember(col: string, id: string, data: unknown): void {
    this.known.set(DocumentTracker.key(col, id), canon(stripUndefined(data)));
  }

  /** New or changed documents are planned; unchanged ones are skipped. */
  planWrite(col: string, id: string, data: unknown): PlannedWrite | null {
    const clean = stripUndefined(data) as object;
    const key = DocumentTracker.key(col, id);
    const sig = canon(clean);
    if (this.known.get(key) === sig) return null;
    return { col, id, key, clean, sig };
  }

  commitWrite(key: string, sig: string): void {
    this.known.set(key, sig);
  }

  /**
   * Document ids previously seen in `col` that are absent from `currentIds`.
   * For the capped `events` collection, only the loaded window is in `known`, so
   * historical docs that were never loaded are not deleted.
   */
  planDeletes(col: string, currentIds: Iterable<string>): string[] {
    const current = currentIds instanceof Set ? currentIds : new Set(currentIds);
    const prefix = `${col}/`;
    const out: string[] = [];
    for (const key of this.known.keys()) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      if (!current.has(id)) out.push(id);
    }
    return out;
  }

  forget(col: string, id: string): void {
    this.known.delete(DocumentTracker.key(col, id));
  }
}

export class LoadCache<T> {
  private entry: { at: number; json: string } | null = null;

  constructor(private readonly opts: { ttlMs: () => number; now?: () => number }) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Deep copy of the cached value, or null on miss / expiry / disabled (ttl 0). */
  get(): T | null {
    const ttl = this.opts.ttlMs();
    if (!this.entry || ttl <= 0 || this.now() - this.entry.at >= ttl) return null;
    return JSON.parse(this.entry.json) as T;
  }

  set(value: T): void {
    if (this.opts.ttlMs() <= 0) {
      this.entry = null;
      return;
    }
    this.entry = { at: this.now(), json: JSON.stringify(value) };
  }

  clear(): void {
    this.entry = null;
  }
}
