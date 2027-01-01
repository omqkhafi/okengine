/**
 * Words of the Audit page and the History tab.
 */

/** The words. */
export const AUDIT_TEXT = {
  title: "Audit log",
  subtitle: "Who changed which row, and when. Newest first.",
  table: "Table",
  allTables: "All tables",
  row: "Row key",
  person: "Person",
  tenant: "Tenant",
  op: "Operation",
  allOps: "All operations",
  insert: "Insert",
  update: "Update",
  delete: "Delete",
  from: "From",
  to: "To",
  clear: "Clear filters",
  when: "When",
  column: "Column",
  before: "Before",
  after: "After",
  surface: "Surface",
  request: "Request",
  login: "Login",
  actingAs: "by",
  noContext: "no context",
  empty: "No changes match.",
  more: "Older changes",
  loading: "Loading…",
  offTitle: "The audit log is off",
  offText:
    "Add audit() from okengine/audit to your schema, then generate and apply a migration. See Store → Audit log in the docs.",
  rowOffTitle: "No history for this row",
  rowOffText: "This table is not in the audit() list, or it has no single primary key.",
};
