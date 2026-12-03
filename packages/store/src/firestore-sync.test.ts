import { describe, expect, it } from "vitest";
import {
  canon,
  capEventsNewest,
  DocumentTracker,
  eventLoadLimit,
  firestoreCacheMs,
  LoadCache,
  sortEventsByTs,
  stripUndefined,
} from "./firestore-sync.js";

describe("canon / stripUndefined", () => {
  it("is independent of key order and drops undefined fields", () => {
    const a = stripUndefined({ b: 1, a: "x", skip: undefined });
    const b = { a: "x", b: 1 };
    expect(canon(a)).toBe(canon(b));
  });

  it("treats Date and Timestamp-like values as ISO instants", () => {
    const iso = "2026-12-03T15:00:00.000Z";
    const date = new Date(iso);
    const stamp = { toDate: () => new Date(iso) };
    expect(canon(date)).toBe(JSON.stringify(iso));
    expect(canon(stamp)).toBe(JSON.stringify(iso));
    expect(canon({ ts: date })).toBe(canon({ ts: stamp }));
  });
});

describe("DocumentTracker — save only changed docs", () => {
  it("writes a new document the first time", () => {
    const t = new DocumentTracker();
    const plan = t.planWrite("alerts", "a1", { id: "a1", message: "hi" });
    expect(plan).not.toBeNull();
    expect(plan?.id).toBe("a1");
    t.commitWrite(plan!.key, plan!.sig);
    expect(t.planWrite("alerts", "a1", { id: "a1", message: "hi" })).toBeNull();
  });

  it("skips an unchanged document after remember, even if keys are reordered", () => {
    const t = new DocumentTracker();
    t.remember("tasks", "t1", { id: "t1", title: "do", n: 2 });
    expect(t.planWrite("tasks", "t1", { n: 2, title: "do", id: "t1" })).toBeNull();
  });

  it("writes when a field changes", () => {
    const t = new DocumentTracker();
    t.remember("tasks", "t1", { id: "t1", title: "do" });
    const plan = t.planWrite("tasks", "t1", { id: "t1", title: "did" });
    expect(plan).not.toBeNull();
    expect((plan!.clean as { title: string }).title).toBe("did");
  });

  it("deletes known ids that vanished from the current world", () => {
    const t = new DocumentTracker();
    t.remember("alerts", "keep", { id: "keep" });
    t.remember("alerts", "gone", { id: "gone" });
    t.remember("tasks", "other", { id: "other" });
    expect(t.planDeletes("alerts", ["keep"])).toEqual(["gone"]);
    expect(t.planDeletes("tasks", ["other"])).toEqual([]);
  });

  it("does not delete events that were never loaded (outside the cap window)", () => {
    const t = new DocumentTracker();
    t.remember("events", "recent-1", { id: "recent-1" });
    t.remember("events", "recent-2", { id: "recent-2" });
    // historical event evt-old was never remember()'d, so it cannot be deleted
    expect(t.planDeletes("events", ["recent-1", "recent-2", "recent-3"]).sort()).toEqual([]);
    // a loaded event that the world dropped is still eligible
    expect(t.planDeletes("events", ["recent-1"])).toEqual(["recent-2"]);
  });

  it("forgets a deleted id so a later re-create is treated as a new write", () => {
    const t = new DocumentTracker();
    const first = t.planWrite("alerts", "x", { id: "x" });
    t.commitWrite(first!.key, first!.sig);
    t.forget("alerts", "x");
    expect(t.planWrite("alerts", "x", { id: "x" })).not.toBeNull();
  });
});

describe("LoadCache", () => {
  it("returns a deep copy within the TTL and misses after expiry", () => {
    let now = 1_000;
    const cache = new LoadCache<{ n: number }>({ ttlMs: () => 30_000, now: () => now });
    cache.set({ n: 1 });
    const a = cache.get();
    expect(a).toEqual({ n: 1 });
    if (a) a.n = 99;
    expect(cache.get()).toEqual({ n: 1 });

    now = 31_000;
    expect(cache.get()).toBeNull();
  });

  it("misses immediately when TTL is 0 (disabled)", () => {
    const cache = new LoadCache<{ n: number }>({ ttlMs: () => 0, now: () => 1 });
    cache.set({ n: 1 });
    expect(cache.get()).toBeNull();
  });

  it("clear() drops the entry so the next get is a miss", () => {
    const cache = new LoadCache<{ n: number }>({ ttlMs: () => 30_000, now: () => 1 });
    cache.set({ n: 1 });
    cache.clear();
    expect(cache.get()).toBeNull();
  });
});

describe("event cap and missing ts", () => {
  it("keeps the newest N and does not throw when some docs lack ts", () => {
    const events = [
      { id: "old", ts: "2026-01-01T00:00:00.000Z" },
      { id: "no-ts" },
      { id: "mid", ts: "2026-06-01T00:00:00.000Z" },
      { id: "new", ts: "2026-12-01T00:00:00.000Z" },
    ];
    const capped = capEventsNewest(events, 2);
    expect(capped.map((e) => e.id)).toEqual(["mid", "new"]);
    expect(() => sortEventsByTs(events)).not.toThrow();
    const sorted = sortEventsByTs(events);
    expect(sorted[0].id).toBe("no-ts");
    expect(sorted.at(-1)?.id).toBe("new");
  });

  it("leaves the list untruncated when limit is 0 or the list is smaller than the cap", () => {
    const events = [
      { id: "b", ts: "2026-02-01T00:00:00.000Z" },
      { id: "a", ts: "2026-01-01T00:00:00.000Z" },
    ];
    expect(capEventsNewest(events, 0).map((e) => e.id)).toEqual(["a", "b"]);
    expect(capEventsNewest(events, 10).map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("is large enough that kill-switch's last-50 window still fits under the default cap", () => {
    expect(eventLoadLimit({})).toBe(1000);
    expect(eventLoadLimit({ GRIFFTY_EVENT_LOAD_LIMIT: "0" })).toBe(0);
    expect(eventLoadLimit({ GRIFFTY_EVENT_LOAD_LIMIT: "50" })).toBe(50);
    expect(firestoreCacheMs({})).toBe(30_000);
    expect(firestoreCacheMs({ GRIFFTY_FIRESTORE_CACHE_MS: "0" })).toBe(0);
  });
});
