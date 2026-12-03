import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore, type QueryDocumentSnapshot, type WriteBatch } from "firebase-admin/firestore";
import type { WorldState } from "@griffty/domain";
import { emptyWorld } from "./empty.js";
import { cloudProjectId } from "./env.js";
import {
  capEventsNewest,
  DocumentTracker,
  eventLoadLimit,
  firestoreCacheMs,
  LoadCache,
  sortEventsByTs,
  TRACKED_COLLECTIONS,
} from "./firestore-sync.js";

export interface GrifftyStore {
  kind: "file" | "firestore";
  load(): Promise<WorldState>;
  save(world: WorldState): Promise<void>;
}

function db(): Firestore {
  const projectId = cloudProjectId();
  if (!projectId) throw new Error("GCLOUD_PROJECT is not set");
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      projectId,
    });
  }
  return getFirestore();
}

async function commitInChunks(firestore: Firestore, mutators: ((batch: WriteBatch) => void)[]): Promise<void> {
  const CHUNK = 400;
  for (let i = 0; i < mutators.length; i += CHUNK) {
    const batch = firestore.batch();
    for (const m of mutators.slice(i, i + CHUNK)) m(batch);
    await batch.commit();
  }
}

export class FirestoreStore implements GrifftyStore {
  kind = "firestore" as const;

  private readonly tracker = new DocumentTracker();
  private readonly cache = new LoadCache<WorldState>({
    ttlMs: () => firestoreCacheMs(),
  });

  async load(): Promise<WorldState> {
    // Dashboard polls /api/state; each uncached load used to read every doc.
    // Return a deep copy so callers can mutate freely; save() invalidates the cache.
    const hit = this.cache.get();
    if (hit) return hit;
    const world = await this.loadFromFirestore();
    this.cache.set(world);
    return world;
  }

  private metaDoc(world: WorldState): Record<string, unknown> {
    return {
      operator: world.operator,
      policy: world.policy,
      cashUsd: world.cashUsd,
      killSwitch: world.killSwitch,
      cycleId: world.cycleId,
      updatedAt: world.updatedAt,
      ipVault: world.ipVault ?? { tracks: [], lastAuditAt: null },
      store: "firestore",
      projectId: cloudProjectId(),
    };
  }

  private async loadFromFirestore(): Promise<WorldState> {
    const firestore = db();
    const metaSnap = await firestore.doc("world/current").get();
    const base = emptyWorld();
    if (!metaSnap.exists) {
      const stateFile = process.env.GRIFFTY_SEED_FILE ?? ".griffty/state.json";
      try {
        const { existsSync, readFileSync } = await import("node:fs");
        if (existsSync(stateFile)) {
          const raw = JSON.parse(readFileSync(stateFile, "utf-8")) as WorldState;
          await this.save(raw);
          return raw;
        }
      } catch {
        // fallback to base empty world
      }
      return base;
    }
    const meta = metaSnap.data() as Partial<WorldState>;

    const rememberSnap = (name: string, d: QueryDocumentSnapshot) => {
      const data = d.data();
      this.tracker.remember(name, d.id, data);
      return data;
    };

    const pull = async <T,>(name: string): Promise<T[]> => {
      const snap = await firestore.collection(name).get();
      return snap.docs.map((d) => rememberSnap(name, d) as T);
    };

    /**
     * Newest-first cap. Firestore `orderBy("ts")` omits docs that lack `ts`.
     * The Event type always sets `ts`, but if a query fails we fall back to a
     * full get, sort in memory, and still apply the cap. Missing `ts` sorts as
     * oldest so kill-switch's `slice(-50)` still sees dated events.
     */
    const pullEvents = async <T extends { ts?: string }>(limitNewest: number): Promise<T[]> => {
      const col = firestore.collection("events");
      if (!limitNewest) {
        const snap = await col.get();
        return sortEventsByTs(snap.docs.map((d) => rememberSnap("events", d) as T));
      }
      try {
        const snap = await col.orderBy("ts", "desc").limit(limitNewest).get();
        return sortEventsByTs(snap.docs.map((d) => rememberSnap("events", d) as T));
      } catch {
        const snap = await col.get();
        const rows = snap.docs.map((d) => ({ id: d.id, data: d.data() as T }));
        const capped = capEventsNewest(
          rows.map((r) => r.data),
          limitNewest,
        );
        const cappedSet = new Set(capped);
        for (const r of rows) {
          if (cappedSet.has(r.data)) this.tracker.remember("events", r.id, r.data);
        }
        return capped;
      }
    };

    const [
      platforms,
      opportunities,
      tasks,
      ledger,
      adsAccounts,
      wallets,
      campaigns,
      creatives,
      alerts,
      events,
      kpiDaily,
      signIntents,
      socialPosts,
      notifications,
    ] = await Promise.all([
      pull("platforms"),
      pull("opportunities"),
      pull("tasks"),
      pull("ledger"),
      pull("adsAccounts"),
      pull("wallets"),
      pull("campaigns"),
      pull("creatives"),
      pull("alerts"),
      pullEvents(eventLoadLimit()),
      pull("kpiDaily"),
      pull("signIntents"),
      pull("socialPosts"),
      pull("notifications"),
    ]);

    const world: WorldState = {
      ...base,
      ...meta,
      operator: (meta.operator as WorldState["operator"]) ?? base.operator,
      policy: (meta.policy as WorldState["policy"]) ?? base.policy,
      platforms: platforms.length ? (platforms as WorldState["platforms"]) : base.platforms,
      opportunities: opportunities as WorldState["opportunities"],
      tasks: tasks as WorldState["tasks"],
      ledger: ledger as WorldState["ledger"],
      adsAccounts: adsAccounts.length ? (adsAccounts as WorldState["adsAccounts"]) : base.adsAccounts,
      wallets: wallets.length ? (wallets as WorldState["wallets"]) : base.wallets,
      campaigns: campaigns.length ? (campaigns as WorldState["campaigns"]) : base.campaigns,
      creatives: creatives as WorldState["creatives"],
      alerts: alerts as WorldState["alerts"],
      events: events as WorldState["events"],
      kpiDaily: kpiDaily as WorldState["kpiDaily"],
      signIntents: (signIntents as WorldState["signIntents"]) ?? [],
      socialPosts: (socialPosts as WorldState["socialPosts"]) ?? [],
      notifications: (notifications as WorldState["notifications"]) ?? [],
      ipVault: (meta.ipVault as WorldState["ipVault"]) ?? base.ipVault ?? { tracks: [], lastAuditAt: null },
    };
    this.tracker.remember("world", "current", this.metaDoc(world));
    return world;
  }

  async save(world: WorldState): Promise<void> {
    // Invalidate first so a failed commit cannot serve a stale cached world.
    this.cache.clear();
    const firestore = db();
    const mutators: ((batch: WriteBatch) => void)[] = [];
    const pendingWrites = new Map<string, string>();
    const pendingDeletes: { col: string; id: string }[] = [];
    const currentIds = new Map<string, Set<string>>();

    const noteId = (col: string, id: string) => {
      let set = currentIds.get(col);
      if (!set) {
        set = new Set();
        currentIds.set(col, set);
      }
      set.add(id);
    };

    const put = (col: string, id: string, data: unknown) => {
      noteId(col, id);
      const plan = this.tracker.planWrite(col, id, data);
      if (!plan) return;
      pendingWrites.set(plan.key, plan.sig);
      mutators.push((batch) => {
        batch.set(firestore.collection(col).doc(id), plan.clean);
      });
    };

    put("operators", world.operator.uid, world.operator);
    for (const p of world.platforms) put("platforms", p.id, p);
    for (const o of world.opportunities) put("opportunities", o.id, o);
    for (const t of world.tasks) put("tasks", t.id, t);
    for (const e of world.ledger) put("ledger", e.id, e);
    for (const a of world.adsAccounts) put("adsAccounts", a.platform, a);
    for (const w of world.wallets) {
      const rec = w as unknown as Record<string, unknown>;
      for (const banned of ["privateKey", "seed", "mnemonic", "secret", "recoveryPhrase"]) {
        if (rec[banned]) throw new Error("Wallet document contains forbidden private material");
      }
      put("wallets", w.id, w);
    }
    for (const c of world.campaigns) put("campaigns", c.id, c);
    for (const c of world.creatives) put("creatives", c.id, c);
    for (const a of world.alerts) put("alerts", a.id, a);
    for (const e of world.events) {
      put("events", e.id, { ...e, name: e.name, ts: e.ts, uid: e.uid, cycleId: e.cycleId, props: e.props });
    }
    for (const k of world.kpiDaily) put("kpiDaily", k.date, k);
    for (const s of world.signIntents ?? []) put("signIntents", s.id, s);
    for (const sp of world.socialPosts ?? []) put("socialPosts", sp.id, sp);
    for (const n of world.notifications ?? []) put("notifications", n.id, n);

    const metaPlan = this.tracker.planWrite("world", "current", this.metaDoc(world));
    if (metaPlan) {
      pendingWrites.set(metaPlan.key, metaPlan.sig);
      mutators.push((batch) => {
        batch.set(firestore.doc("world/current"), metaPlan.clean);
      });
    }

    // Delete docs this process previously saw that are no longer in the world.
    // Events outside the load window are not in `known`, so they are left alone.
    for (const col of TRACKED_COLLECTIONS) {
      for (const id of this.tracker.planDeletes(col, currentIds.get(col) ?? new Set())) {
        pendingDeletes.push({ col, id });
        mutators.push((batch) => {
          batch.delete(firestore.collection(col).doc(id));
        });
      }
    }

    await commitInChunks(firestore, mutators);
    for (const [k, v] of pendingWrites) this.tracker.commitWrite(k, v);
    for (const { col, id } of pendingDeletes) this.tracker.forget(col, id);
  }
}
