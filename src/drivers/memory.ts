/**
 * `memory` driver — in-process backends for kv · files · index (test/dev).
 */

import { LuaKvStore } from "./kv-lua.ts";
import type {
  FilesBucket,
  FilesDriver,
  FilesOpenOptions,
  IndexHit,
  IndexOpenOptions,
  VectorIndexDriver,
  VectorIndexStore,
  KvDriver,
  KvNamespace,
  KvOpenOptions,
} from "./types.ts";

/** Memory KV driver. */
export const memoryKvDriver: KvDriver = {
  id: "memory",
  facet: "kv",
  async open(options: KvOpenOptions): Promise<KvNamespace> {
    const store = new Map<string, unknown>();
    const expires = new Map<string, number>();
    const prefix = `${options.name}:`;
    const nowMs = options.nowMs ?? Date.now;
    const lua = new LuaKvStore(options.nowMs);
    /** Serialize EVAL so concurrent rate checks stay atomic. */
    let evalChain: Promise<unknown> = Promise.resolve();
    return {
      driverId: "memory",
      async get(key) {
        return store.get(prefix + key);
      },
      async set(key, value, ttl) {
        const full = prefix + key;
        store.set(full, value);
        if (ttl) {
          const ms = ttlStringToMs(ttl);
          if (ms > 0) expires.set(full, nowMs() + ms);
          else expires.delete(full);
        } else {
          expires.delete(full);
        }
      },
      async delete(key) {
        const full = prefix + key;
        expires.delete(full);
        return store.delete(full);
      },
      async ttlMs(key) {
        const at = expires.get(prefix + key);
        if (at === undefined) return null;
        return Math.max(0, at - nowMs());
      },
      async list(listPrefix = "") {
        const full = prefix + listPrefix;
        return [...store.keys()]
          .filter((k) => k.startsWith(full))
          .map((k) => k.slice(prefix.length))
          .sort();
      },
      async eval<T = unknown>(
        script: string,
        keys: readonly string[],
        args: readonly string[] = [],
      ): Promise<T> {
        const run = evalChain.then(() =>
          lua.eval(
            script,
            keys.map((k) => prefix + k),
            args,
          ),
        );
        evalChain = run.then(
          () => undefined,
          () => undefined,
        );
        return run as Promise<T>;
      },
      async close() {
        store.clear();
        expires.clear();
      },
    };
  },
};

/** Memory files driver. */
export const memoryFilesDriver: FilesDriver = {
  id: "memory",
  facet: "files",
  async open(options: FilesOpenOptions): Promise<FilesBucket> {
    const objects = new Map<string, Uint8Array>();
    const prefix = `${options.name}/`;
    return {
      driverId: "memory",
      async put(key, data) {
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        objects.set(prefix + key, bytes);
      },
      async get(key) {
        return objects.get(prefix + key) ?? null;
      },
      async delete(key) {
        return objects.delete(prefix + key);
      },
      async list(listPrefix = "") {
        const full = prefix + listPrefix;
        return [...objects.keys()]
          .filter((k) => k.startsWith(full))
          .map((k) => k.slice(prefix.length));
      },
      async close() {
        objects.clear();
      },
    };
  },
};

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Memory index driver. */
export const memoryIndexDriver: VectorIndexDriver = {
  id: "memory",
  facet: "index",
  async open(options: IndexOpenOptions): Promise<VectorIndexStore> {
    const docs = new Map<string, { vector: number[]; meta?: Record<string, unknown> }>();
    return {
      driverId: "memory",
      async upsert(id, vector, meta) {
        if (vector.length !== options.dims) {
          throw new Error(`vector dims ${vector.length} !== index dims ${options.dims}`);
        }
        docs.set(id, { vector: [...vector], meta });
      },
      async search(vector, topK = 10): Promise<IndexHit[]> {
        const hits: IndexHit[] = [];
        for (const [id, doc] of docs) {
          hits.push({
            id,
            score: cosine(vector, doc.vector),
            meta: doc.meta,
          });
        }
        hits.sort((a, b) => b.score - a.score);
        return hits.slice(0, topK);
      },
      async delete(id) {
        return docs.delete(id);
      },
      async list(limit = 100) {
        const hits: IndexHit[] = [];
        for (const [id, doc] of docs) {
          hits.push({ id, score: 0, ...(doc.meta ? { meta: doc.meta } : {}) });
          if (hits.length >= limit) break;
        }
        return hits;
      },
      async close() {
        docs.clear();
      },
    };
  },
};

function ttlStringToMs(ttl: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(ttl.trim());
  if (!match) return 0;
  const n = Number(match[1]);
  switch (match[2]) {
    case "ms":
      return n;
    case "s":
      return n * 1000;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    case "d":
      return n * 86_400_000;
    default:
      return 0;
  }
}

/**
 * Convenience bundle of all memory facet drivers.
 */
export const memoryDrivers = {
  kv: memoryKvDriver,
  files: memoryFilesDriver,
  index: memoryIndexDriver,
} as const;
