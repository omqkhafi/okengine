/**
 * A refusal the Console words in the operator's language. Its own module, so a flow does not
 * load the data browser to recognize one.
 */

/** What the UI has its own words for. */
export type StoreRefusalKind = "sqlWrite" | "sqlPglite" | "noDatabase";

/** A Store request the Console refuses before it reaches a database. */
export class StoreRefusal extends Error {
  readonly kind: StoreRefusalKind;

  /**
   * @param kind - What the UI has its own words for
   * @param message - The refusal in English
   */
  constructor(kind: StoreRefusalKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = "StoreRefusal";
  }
}
