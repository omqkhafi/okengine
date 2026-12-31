/**
 * Words of the Audit page and the History tab, in English and Arabic.
 */

const EN = {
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
  redacted: "[redacted]",
  empty: "No changes match.",
  more: "Older changes",
  loading: "Loading…",
  offTitle: "The audit log is off",
  offText:
    "Add audit() from okengine/audit to your schema, then generate and apply a migration. See Store → Audit log in the docs.",
  rowOffTitle: "No history for this row",
  rowOffText: "This table is not in the audit() list, or it has no single primary key.",
};

/** Every string the audit views print. */
export type AuditText = typeof EN;

const AR: AuditText = {
  title: "سجل التدقيق",
  subtitle: "من غيّر أي صف، ومتى. الأحدث أولاً.",
  table: "الجدول",
  allTables: "كل الجداول",
  row: "مفتاح الصف",
  person: "الشخص",
  tenant: "المستأجر",
  op: "العملية",
  allOps: "كل العمليات",
  insert: "إضافة",
  update: "تعديل",
  delete: "حذف",
  from: "من",
  to: "إلى",
  clear: "مسح عوامل التصفية",
  when: "الوقت",
  column: "العمود",
  before: "قبل",
  after: "بعد",
  surface: "الواجهة",
  request: "الطلب",
  login: "حساب قاعدة البيانات",
  actingAs: "بواسطة",
  noContext: "بلا سياق",
  redacted: "[محجوب]",
  empty: "لا توجد تغييرات مطابقة.",
  more: "تغييرات أقدم",
  loading: "جارٍ التحميل…",
  offTitle: "سجل التدقيق غير مفعّل",
  offText:
    "أضف audit() من okengine/audit إلى المخطط، ثم أنشئ ترحيلاً وطبّقه. راجع Store ← Audit log في التوثيق.",
  rowOffTitle: "لا سجل لهذا الصف",
  rowOffText: "هذا الجدول ليس في قائمة audit()، أو ليس له مفتاح أساسي واحد.",
};

/** Language, direction and words. */
export interface AuditLocale {
  readonly lang: "en" | "ar";
  readonly dir: "ltr" | "rtl";
  readonly text: AuditText;
}

/**
 * The requested language, else the browser's.
 *
 * @param lang - `?lang=` of the page, when given
 */
export function auditLocale(lang?: string): AuditLocale {
  const chosen = lang ?? (typeof navigator === "undefined" ? "en" : navigator.language);
  return chosen.startsWith("ar")
    ? { lang: "ar", dir: "rtl", text: AR }
    : { lang: "en", dir: "ltr", text: EN };
}
