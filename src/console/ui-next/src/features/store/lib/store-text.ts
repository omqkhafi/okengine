/**
 * Words of the Store page's view-only lists, refusals and view-as, in English and Arabic.
 */

/** Creates the statement statistics. Only a database administrator may run it. */
export const CREATE_STATEMENT_STATS = "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;";

/** Creates the index advisor. Only a database administrator may run it. */
export const CREATE_INDEX_ADVISOR = "CREATE EXTENSION IF NOT EXISTS index_advisor CASCADE;";

const EN = {
  policies: "View only. A policy is declared in the app's schema. Open one to copy its code.",
  extensions: "View only. A database administrator creates and upgrades extensions.",
  openPolicy: "Open policy",
  origin: "Origin",
  declared: "Declared",
  live: "Database only",
  available: "Not installed",
  enabled: "Enabled",
  yes: "Yes",
  no: "No",
  readOnlyHint: "View only · open a row for its details",
  extensionName: "Name",
  extensionSource: "Source",
  code: "OKModel code",
  copyCode: "Copy code",
  codeHelp:
    "Paste it in the table's options in your schema. okm generate writes the migration that applies it.",
  noCode: "No code to copy",
  // One per `NoPolicyCode` in `server/policy-code.ts`.
  noCodeReason: {
    engine: "This is an engine table. okengine/tables declares it.",
    undeclared: "The app's schema does not declare this table.",
    tenancy: "The schema's tenancy writes this policy itself.",
    access: "access() writes this policy from its scopes.",
    permissive:
      "Tenancy by row-level security refuses a permissive policy on a tenant table: it would open rows of other tenants.",
    text: "The expression holds a character that OKModel refuses.",
  } as Readonly<Record<string, string>>,
  catalogError: "Row-level security could not be read",
  // One per `StoreRefusalKind` in `server/store-refusal.ts`.
  refusal: {
    sqlWrite:
      "Writing from the SQL box needs OKModel 0.12.5. Edit the row in its table instead: that keeps the tenant and the audit log right.",
    sqlPglite:
      "The SQL box needs PostgreSQL: PGlite has no read-only login to run a statement on. Browse the table instead.",
    noDatabase:
      "No database is connected to this store: the Console has the app's Manifest, not a running app.",
  } as Readonly<Record<string, string>>,
  statsMissingTitle: "pg_stat_statements is not installed",
  statsMissing: "A database administrator creates it in this database:",
  advisorMissing: "Index Advisor is not installed. A database administrator creates it:",
  copyStatement: "Copy statement",
  asOperator: "The read is signed as you, the operator. Row policies apply.",
  asPublic: "The read is signed with no user and no scopes.",
  asGate: "The read is signed with this gate's scopes, and no user.",
  asUser: "The read is signed as this user, with their scopes.",
};

/** Every string of this list. */
export type StoreText = typeof EN;

const AR: StoreText = {
  policies: "للعرض فقط. تُعرَّف السياسة في مخطط التطبيق. افتح سياسة لنسخ شيفرتها.",
  extensions: "للعرض فقط. ينشئ مدير قاعدة البيانات الإضافات ويرقّيها.",
  openPolicy: "فتح السياسة",
  origin: "المصدر",
  declared: "معرَّف في المخطط",
  live: "في قاعدة البيانات فقط",
  available: "غير مثبّتة",
  enabled: "مفعّلة",
  yes: "نعم",
  no: "لا",
  readOnlyHint: "للعرض فقط · افتح صفاً لرؤية تفاصيله",
  extensionName: "الاسم",
  extensionSource: "النوع",
  code: "شيفرة OKModel",
  copyCode: "نسخ الشيفرة",
  codeHelp: "الصقها في خيارات الجدول داخل المخطط. يكتب okm generate الترحيل الذي يطبّقها.",
  noCode: "لا توجد شيفرة لنسخها",
  noCodeReason: {
    engine: "هذا جدول خاص بالمحرّك، ويعرّفه okengine/tables.",
    undeclared: "لا يعرّف مخطط التطبيق هذا الجدول.",
    tenancy: "تكتب إعدادات المستأجرين في المخطط هذه السياسة بنفسها.",
    access: "تكتب access() هذه السياسة من صلاحياتها.",
    permissive:
      "عزل المستأجرين بأمان الصفوف يرفض السياسة المتساهلة على جدول مستأجرين، لأنها تكشف صفوف مستأجرين آخرين.",
    text: "يحتوي التعبير على محرف يرفضه OKModel.",
  },
  catalogError: "تعذّرت قراءة أمان الصفوف",
  refusal: {
    sqlWrite:
      "الكتابة من مربع SQL تحتاج إلى OKModel 0.12.5. عدّل الصف في جدوله بدلاً من ذلك، فهذا يحافظ على صحة المستأجر وسجل التدقيق.",
    sqlPglite:
      "يحتاج مربع SQL إلى PostgreSQL، فليس في PGlite حساب للقراءة فقط لتشغيل العبارة. تصفّح الجدول بدلاً من ذلك.",
    noDatabase:
      "لا توجد قاعدة بيانات متصلة بهذا المخزن: لدى وحدة التحكم Manifest التطبيق، لا تطبيق يعمل.",
  },
  statsMissingTitle: "إضافة pg_stat_statements غير مثبّتة",
  statsMissing: "ينشئها مدير قاعدة البيانات في هذه القاعدة:",
  advisorMissing: "إضافة Index Advisor غير مثبّتة. ينشئها مدير قاعدة البيانات:",
  copyStatement: "نسخ العبارة",
  asOperator: "تُوقَّع القراءة باسمك أنت المشغّل، وتُطبَّق سياسات الصفوف.",
  asPublic: "تُوقَّع القراءة بلا مستخدم وبلا صلاحيات.",
  asGate: "تُوقَّع القراءة بصلاحيات هذه البوابة، وبلا مستخدم.",
  asUser: "تُوقَّع القراءة باسم هذا المستخدم وبصلاحياته.",
};

/** Language, direction and words. */
export interface StoreLocale {
  readonly lang: "en" | "ar";
  readonly dir: "ltr" | "rtl";
  readonly text: StoreText;
}

/**
 * Words in the browser's language.
 *
 * @param lang - Language tag. Default the browser's.
 */
export function storeLocale(
  lang: string = typeof navigator === "undefined" ? "en" : navigator.language,
): StoreLocale {
  return lang.startsWith("ar")
    ? { lang: "ar", dir: "rtl", text: AR }
    : { lang: "en", dir: "ltr", text: EN };
}

/**
 * The words of a Store failure: this page's own for a refusal it knows, else the server's.
 *
 * @param error - Failure of a Console call
 * @param text - Words
 */
export function storeErrorText(
  error: { readonly code: string; readonly message?: string; readonly data?: unknown },
  text: StoreText,
): string {
  const { kind, reason, ref } = (error.data ?? {}) as Readonly<Record<string, unknown>>;
  const known = typeof kind === "string" ? text.refusal[kind] : undefined;
  if (known !== undefined) return known;
  const said = [reason, ref, error.message].find((part) => typeof part === "string" && part !== "");
  return (said as string | undefined) ?? error.code;
}
