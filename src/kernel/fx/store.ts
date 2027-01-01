/**
 * `fx.store`: OKModel clients, gated driver handles and the tenant rules on them.
 *
 * @module
 */

import type { CreateFxOptions } from "./options.ts";
import type { EffectLedger, EffectExternal } from "../effects.ts";
import type { CapabilityToken } from "../capability.ts";
import type { Principal } from "../principal.ts";
import type { FxGated } from "./gate.ts";
import type { Fx } from "./interface.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import type { FxStubStoreHandle, FxStoreHandle } from "./handles.ts";
import { touchDryRunStore, isDryRun, DryRunWriteIsolationError } from "../dry-run.ts";
import { newId } from "../new-id.ts";
import type {
  StoreRuntime,
  SqlStoreDecl,
  KvStoreDecl,
  KvStoreFxHandle,
  FilesStoreDecl,
  FilesStoreFxHandle,
  IndexStoreDecl,
  IndexStoreFxHandle,
  StoreDecl,
  StoreHandle,
} from "../../elements/store.ts";
import { loadFxModelClient, loadPrincipalTenant } from "../fx-load.ts";
import { fail, throwOke } from "../errors.ts";
import type { OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import type { ModelFxClient } from "../../elements/store/okmodel-client.ts";
import { resolveStoreRef, type NamedRef } from "./refs.ts";

/**
 * The arguments are the run state `createFxContext` closes over; positional so
 * that no property names reach the edge bundle.
 *
 * @param stores - Rows of the in-memory stub, by resource ref
 */
export function createStoreSurface(
  options: CreateFxOptions,
  ledger: EffectLedger,
  capability: CapabilityToken,
  now: () => number,
  tenant: { id: string | null },
  identity: () => Principal,
  gated: FxGated,
  stores: Map<string, Map<string, unknown>>,
): Fx["store"] {
  const journal = options.journal;
  function stubStoreHandle(ref: ResourceRef): FxStubStoreHandle {
    const table = (): Map<string, unknown> => {
      let m = stores.get(ref);
      if (!m) {
        m = new Map();
        stores.set(ref, m);
      }
      // Snapshot before any dry-run touch so writes can be rolled back.
      touchDryRunStore(ref, m);
      return m;
    };

    return {
      ref,
      get(key: string): Promise<unknown> {
        return gated("read", ref, () => {
          const v = table().get(key);
          if (v === undefined || v === null) return null;
          // Clone during dry-run so in-place mutation cannot leak past rollback.
          return isDryRun() ? structuredClone(v) : v;
        });
      },
      set(key: string, value: unknown): Promise<void> {
        return gated("write", ref, () => {
          table().set(key, value);
        });
      },
      select(): Promise<unknown[]> {
        return gated("read", ref, () => {
          const values = [...table().values()];
          return isDryRun() ? values.map((v) => structuredClone(v)) : values;
        });
      },
      insert(row: Record<string, unknown>): Promise<{ id: string }> {
        return gated("write", ref, () => {
          const id = typeof row.id === "string" ? row.id : newId();
          table().set(id, { ...row, id });
          return { id };
        });
      },
      delete(key: string): Promise<boolean> {
        return gated("write", ref, () => table().delete(key));
      },
      /** Audit-plugin convenience (no-op on the stub). */
      async log(_ctx?: unknown): Promise<void> {
        /* stub */
      },
      /** Audit-plugin CLI convenience. */
      async exportCsv(): Promise<string> {
        return "";
      },
    };
  }

  /**
   * The OKModel client of a store for this run: derived (scoped, then guarded)
   * once, and again only when the caller's tenant changes. Building the table
   * APIs costs about 4 µs a table, so a run that calls `fx.store(db)` ten times
   * pays for one derivation.
   */
  const modelClients = new Map<string, { readonly who: string; readonly client: object }>();
  function modelClientFor(runtime: StoreRuntime, decl: SqlStoreDecl): object {
    const tenantNow = options.tenantEnabled === true ? tenant.id : null;
    const principal: Principal = { ...identity(), tenant: tenantNow };
    // A signed client says who it runs as, so a change of any of that derives again.
    const who =
      decl.schema.session !== undefined
        ? JSON.stringify([
            tenantNow,
            principal.kind,
            principal.id,
            principal.actor,
            principal.scopes,
          ])
        : String(tenantNow);
    const hit = modelClients.get(decl.name);
    if (hit !== undefined && hit.who === who) return hit.client;
    const chunk = loadFxModelClient();
    const refuse = tenantTableRefuser(decl);
    const guard = chunk.createModelGuard({
      flow: options.flow,
      ...(refuse !== undefined ? { refuseTenantTable: refuse } : {}),
      storeRef: decl.ref,
      capability,
      tenant: () => (options.tenantEnabled === true ? tenant.id : null),
      principal: identity,
      ledger,
      now,
      journal,
    });
    const txOptions = {
      beginSignal: async () => options.signalRuntime?.bus?.begin(),
      lostCommit: runtime.lostCommit(),
    };
    const client = runtime.modelClient(decl, principal, guard);
    chunk.wrapModelTx(client, txOptions);
    // `unscoped(reason)`: the explicit way across tenants. One call, a reason, the Principal
    // checked here and again on every call the returned client makes (the guard).
    Object.defineProperty(client, "unscoped", {
      configurable: true,
      enumerable: false,
      value: (reason: unknown): object => {
        const why = chunk.assertUnscopedAllowed(options.flow, identity(), reason);
        const across = runtime.modelClient(decl, principal, guard, why);
        chunk.wrapModelTx(across, txOptions);
        return across;
      },
    });
    // A tenant-less run has the global tables only; a call on a tenant table is refused.
    const served =
      refuse !== undefined && tenantNow === null
        ? chunk.refuseTenantTablesOf(client, tenantTablesOf(decl), refuse, {
            flow: options.flow,
            storeRef: decl.ref,
          })
        : client;
    modelClients.set(decl.name, { who, client: served });
    return served;
  }

  function tenantTablesOf(decl: SqlStoreDecl): ReadonlySet<string> {
    return loadPrincipalTenant().tenantTableNames(decl);
  }

  /**
   * Work with no tenant may use the global tables of a store and is refused on a
   * tenant table: a Signal worker, Clock, or CDC job with OKE1840, and a request
   * with the typed `403` `tenant_required` that `required: true` gives. The check
   * is per call and live: naming a table is not using it, and a tenant set by
   * `fx.auth.switchTenant` lifts the refusal.
   * Returns `undefined` when the run has no tenant check, so it pays nothing.
   *
   * @param decl - The `store.sql` the table belongs to
   * @returns Called with the table of each call (`undefined` for a statement with no known table)
   */
  function tenantTableRefuser(decl: SqlStoreDecl): ((table: unknown) => void) | undefined {
    if (options.tenantEnabled !== true || options.flowTenantScoped === false) return undefined;
    const surface = identity().surface;
    const job = surface === "worker" || surface === "clock";
    const chunk = () => loadPrincipalTenant();
    const tableLabel = (table: unknown): string | undefined => {
      if (typeof table === "string") return table;
      const t = table as { tableName?: unknown; name?: unknown } | null;
      const named = t?.tableName ?? t?.name;
      return typeof named === "string" ? named : undefined;
    };
    return (table) => {
      if (tenant.id !== null) return;
      // A request's statement with no known table is left to the store: it may read a global one.
      const touches =
        table === undefined
          ? job && chunk().hasTenantTables(decl)
          : chunk().isTenantTable(decl, table);
      if (!touches) return;
      if (!job) throw fail("Forbidden", { gate: "auth:tenants", reason: "tenant_required" });
      throwOke("TENANT_JOB_REQUIRED", {
        surface,
        handler: options.job?.handler ?? options.flow ?? "",
        table: tableLabel(table) ?? decl.name,
      });
    };
  }

  function storeHandle<S extends OkModelSchemaLike>(ref: SqlStoreDecl<S>): ModelFxClient<S>;
  function storeHandle(ref: KvStoreDecl): KvStoreFxHandle;
  function storeHandle(ref: FilesStoreDecl): FilesStoreFxHandle;
  function storeHandle(ref: IndexStoreDecl): IndexStoreFxHandle;
  function storeHandle(ref: NamedRef | { readonly ref: ResourceRef } | StoreDecl): FxStoreHandle;
  function storeHandle(
    ref: NamedRef | { readonly ref: ResourceRef } | StoreDecl,
  ): FxStoreHandle | object {
    const runtime = options.storeRuntime;
    if (typeof ref === "object" && ref !== null && "facet" in ref) {
      const decl = ref;
      // An OKModel client cannot run on the in-memory stub: without a runtime, fail loudly.
      if (!runtime) {
        if (decl.facet === "sql") {
          throw new Error(
            `fx.store("${decl.ref}"): no store runtime — boot the app (stores / flow effects) before using a SQL store`,
          );
        }
        return stubStoreHandle(decl.ref);
      }
      if (decl.facet === "sql") {
        return modelClientFor(runtime, decl) as unknown as FxStoreHandle;
      }
      const cache: { handle?: StoreHandle } = {};
      const open = async () => {
        if (!cache.handle) {
          cache.handle = await runtime.open(decl);
        }
        return cache.handle;
      };

      if (decl.facet === "files") {
        const ref = decl.ref;
        return runtime.openFilesFx(decl, {
          gate: gated,
          refuseDryRunWrite: () => {
            if (isDryRun()) {
              throw new DryRunWriteIsolationError(
                `Driver-backed store "${ref}" cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.`,
              );
            }
          },
        });
      }

      // KV / index — thin gated wrappers preserving driver methods.
      const baseRef = decl.ref;
      return new Proxy({} as StoreHandle, {
        get(_t, prop) {
          if (prop === "ref") return baseRef;
          if (prop === "then") return undefined;
          if (prop === "driverId") {
            const opened = cache.handle;
            if (opened && "driverId" in opened) return opened.driverId;
            if (decl.facet === "index") return runtime.indexDriverId ?? "memory";
            if (decl.facet === "kv") return runtime.kvDriverId ?? "memory";
            return "memory";
          }
          const isRead = prop === "get" || prop === "search" || prop === "list" || prop === "ttlMs";
          return (...args: unknown[]) =>
            gated(
              isRead ? "read" : "write",
              baseRef,
              async () => {
                if (!isRead && isDryRun()) {
                  throw new DryRunWriteIsolationError(
                    `Driver-backed store "${baseRef}" cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.`,
                  );
                }
                const h = await open();
                const fn = (h as unknown as Record<string | symbol, unknown>)[prop];
                if (typeof fn !== "function") return undefined;
                return (fn as (...a: unknown[]) => unknown).apply(h, args);
              },
              () => {
                const opened = cache.handle;
                if (opened && typeof opened === "object" && "external" in opened) {
                  return (opened as { external?: EffectExternal }).external;
                }
                return undefined;
              },
            );
        },
      });
    }
    return stubStoreHandle(resolveStoreRef(ref as NamedRef | { readonly ref: ResourceRef }));
  }

  return storeHandle;
}
