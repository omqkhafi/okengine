/**
 * Test helper for the engine-state suites — not shipped.
 *
 * Wraps an OKModel driver so every statement, atomic batch, and reserved
 * connection (a transaction) it is asked for lands in a log the test reads.
 */

/** One thing the driver was asked to do. */
export interface Seen {
  readonly kind: "statement" | "batch" | "reserve";
  readonly text: string;
}

/** Wrap a driver so every call it receives is recorded in `log`. */
export function counting<D extends object>(driver: D, log: Seen[]): D {
  const wrapPool = (pool: Record<string, unknown>) =>
    new Proxy(pool, {
      get(target, name, receiver) {
        const member = Reflect.get(target, name, receiver) as unknown;
        if (typeof member !== "function") return member;
        const fn = member as (...args: unknown[]) => unknown;
        if (name === "execute") {
          return (text: string, ...rest: unknown[]) => {
            log.push({ kind: "statement", text });
            return fn.call(target, text, ...rest);
          };
        }
        if (name === "batch") {
          return (statements: readonly { text: string }[], ...rest: unknown[]) => {
            for (const s of statements) log.push({ kind: "batch", text: s.text });
            return fn.call(target, statements, ...rest);
          };
        }
        if (name === "reserve") {
          return async (...args: unknown[]) => {
            log.push({ kind: "reserve", text: "" });
            const conn = (await fn.apply(target, args)) as Record<string, unknown>;
            return new Proxy(conn, {
              get(c, key, r) {
                const m = Reflect.get(c, key, r) as unknown;
                if (key === "execute" && typeof m === "function") {
                  return (text: string, ...rest: unknown[]) => {
                    log.push({ kind: "statement", text });
                    return (m as (...a: unknown[]) => unknown).call(c, text, ...rest);
                  };
                }
                return typeof m === "function" ? m.bind(c) : m;
              },
            });
          };
        }
        return fn.bind(target);
      },
    });
  // The driver is a factory or a pool; wrap whichever it is.
  if (typeof driver === "function") {
    return ((...args: unknown[]) => {
      const made = (driver as (...a: unknown[]) => unknown)(...args);
      return made instanceof Promise
        ? made.then((p) => wrapPool(p as Record<string, unknown>))
        : wrapPool(made as Record<string, unknown>);
    }) as unknown as D;
  }
  return wrapPool(driver as Record<string, unknown>) as unknown as D;
}
