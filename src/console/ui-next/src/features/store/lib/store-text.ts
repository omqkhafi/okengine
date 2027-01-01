/**
 * Words of the Store page's view-only lists, refusals, typed writes and view-as, in English and
 * Arabic.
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
    writeScope: "A write needs console:store.sql:write.",
    sqlPglite:
      "The SQL box needs PostgreSQL: PGlite has no login of its own to run a statement on. Browse the table instead.",
    sqlOther:
      "The SQL box runs reads, INSERT, UPDATE, DELETE and MERGE. Change the database in the app's schema and a migration.",
    sqlBatch:
      "Run one statement at a time when one of them writes: each statement commits on its own.",
    sqlTenant: "Select a tenant: a write changes one tenant.",
    sqlTenancy:
      "With column or composite tenancy a typed write would change every tenant. Edit the row in its table instead.",
    sqlViewAs: "The SQL box writes as you, the operator. Turn view as off to write.",
    sqlEngine: "This is an engine table: the Console only reads it.",
    sqlHidden: "RETURNING could show hidden columns. Run the write without it. Hidden:",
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
  noSignIn: "This app has no sign-in, so it has no users. Pick a Gate instead.",
  noUsers: "No users found.",
  moreUsers: "More users match. Type to narrow the list.",
  searchUsers: "Search by email, name or id",
  readOnlyBox: "This box only reads: writing needs console:store.sql:write.",
  wouldChange: (rows: number) => `${rows} ${rows === 1 ? "row" : "rows"} would change`,
  changed: (rows: number) => `${rows} ${rows === 1 ? "row" : "rows"} changed`,
  notSaved: "Nothing is saved yet.",
  changedDiffers: (previewed: number) =>
    `Rows changed in between: the preview showed ${previewed}.`,
  noRows: "A row policy, the tenant or the scope can hide the rows.",
  noReturnedRows: "No rows returned. Add RETURNING to see the rows this write changes.",
  apply: "Apply",
  applying: "Applying…",
  discard: "Discard",
  applyTitle: "Apply this write",
  applyDescription: "It changes rows directly. It is not a flow execution.",
  copySql: "Copy SQL",
  copied: "Copied",
  sqlNotRun: "The Console does not run this. Put it in the app's schema and a migration.",
  editableBeforeCopy: "Editable before you copy it",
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
    writeScope: "تحتاج الكتابة إلى الصلاحية console:store.sql:write.",
    sqlPglite:
      "يحتاج مربع SQL إلى PostgreSQL، فليس في PGlite حساب خاص لتشغيل العبارة. تصفّح الجدول بدلاً من ذلك.",
    sqlOther:
      "يشغّل مربع SQL القراءة وINSERT وUPDATE وDELETE وMERGE. غيّر قاعدة البيانات في مخطط التطبيق ثم بترحيل.",
    sqlBatch: "شغّل عبارة واحدة في كل مرة إذا كانت إحداها تكتب، فكل عبارة تُثبَّت وحدها.",
    sqlTenant: "اختر مستأجراً، فالكتابة تغيّر مستأجراً واحداً.",
    sqlTenancy:
      "مع عزل المستأجرين بالأعمدة أو المركّب تغيّر العبارة المكتوبة كل المستأجرين. عدّل الصف في جدوله بدلاً من ذلك.",
    sqlViewAs: "يكتب مربع SQL باسمك أنت المشغّل. أوقف «العرض كـ» لتكتب.",
    sqlEngine: "هذا جدول خاص بالمحرّك، ووحدة التحكم تقرؤه فقط.",
    sqlHidden: "قد تكشف RETURNING أعمدة مخفية. شغّل الكتابة من دونها. المخفي:",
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
  noSignIn: "لا يوجد تسجيل دخول في هذا التطبيق، فلا مستخدمين له. اختر بوابة بدلًا من ذلك.",
  noUsers: "لا يوجد مستخدمون مطابقون.",
  moreUsers: "هناك مستخدمون آخرون مطابقون. اكتب لتضييق القائمة.",
  searchUsers: "ابحث بالبريد أو الاسم أو المعرّف",
  readOnlyBox: "هذا المربع للقراءة فقط: تحتاج الكتابة إلى الصلاحية console:store.sql:write.",
  wouldChange: (rows: number) => `سيتغيّر ${arabicRows(rows)}`,
  changed: (rows: number) => `تغيّر ${arabicRows(rows)}`,
  notSaved: "لم يُحفَظ شيء بعد.",
  changedDiffers: (previewed: number) =>
    `تغيّرت الصفوف في الأثناء: أظهرت المعاينة ${arabicRows(previewed)}.`,
  noReturnedRows: "لم تُرجَع صفوف. أضف RETURNING لرؤية الصفوف التي تغيّرها هذه الكتابة.",
  noRows: "قد تخفي الصفوفَ سياسةُ صفوف أو المستأجرُ أو الصلاحية.",
  apply: "تطبيق",
  applying: "يجري التطبيق…",
  discard: "تجاهل",
  applyTitle: "تطبيق هذه الكتابة",
  applyDescription: "تغيّر الصفوف مباشرة، وليست تشغيلاً لتدفّق.",
  copySql: "نسخ SQL",
  copied: "نُسخ",
  sqlNotRun: "لا تشغّل وحدة التحكم هذا. ضعه في مخطط التطبيق ثم بترحيل.",
  editableBeforeCopy: "يمكن تعديله قبل نسخه",
};

/** A count of rows with its Arabic plural. */
function arabicRows(rows: number): string {
  if (rows === 0) return "0 صف";
  if (rows === 1) return "صف واحد";
  if (rows === 2) return "صفّان";
  const tens = rows % 100;
  return `${rows} ${tens >= 3 && tens <= 10 ? "صفوف" : "صفاً"}`;
}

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
  const { kind, reason, ref, detail } = (error.data ?? {}) as Readonly<Record<string, unknown>>;
  const known = typeof kind === "string" ? text.refusal[kind] : undefined;
  if (known !== undefined) return typeof detail === "string" ? `${known} ${detail}` : known;
  const said = [reason, ref, error.message].find((part) => typeof part === "string" && part !== "");
  return (said as string | undefined) ?? error.code;
}
