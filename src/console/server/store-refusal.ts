/**
 * A refusal the Console words in the operator's language. Its own module, so a flow does not
 * load the data browser to recognize one.
 */

/** What the UI has its own words for. */
export type StoreRefusalKind =
  | "writeScope"
  | "sqlPglite"
  | "sqlOther"
  | "sqlBatch"
  | "sqlTenant"
  | "sqlTenancy"
  | "sqlViewAs"
  | "sqlEngine"
  | "sqlHidden"
  | "noDatabase";

/** A Store request the Console refuses before it reaches a database. */
export class StoreRefusal extends Error {
  readonly kind: StoreRefusalKind;
  /** The names the words are about, which the UI puts after its own. */
  readonly detail: string | undefined;

  /**
   * @param kind - What the UI has its own words for
   * @param message - The refusal in English
   * @param detail - The names the words are about
   */
  constructor(kind: StoreRefusalKind, message: string, detail?: string) {
    super(message);
    this.kind = kind;
    this.detail = detail;
    this.name = "StoreRefusal";
  }
}

/** The operator scope a write needs, on every surface of the Store. */
export const STORE_WRITE_SCOPE = "console:store.sql:write";

/**
 * True when the operator may write.
 *
 * @param scopes - What the operator's session holds
 */
export function holdsStoreWrite(scopes: readonly string[] | undefined): boolean {
  return scopes?.includes(STORE_WRITE_SCOPE) === true || scopes?.includes("console:*") === true;
}

/**
 * Refuse a write of an operator without the scope. Every write of the Store calls this before
 * it reaches a database, a preview too.
 *
 * @param scopes - What the operator's session holds (`fx.auth.scopes`)
 */
export function requireStoreWrite(scopes: readonly string[] | undefined): void {
  if (holdsStoreWrite(scopes)) return;
  throw new StoreRefusal("writeScope", `A write needs ${STORE_WRITE_SCOPE}.`);
}
