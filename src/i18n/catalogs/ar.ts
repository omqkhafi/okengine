/**
 * Built-in Arabic messages — framework OKE codes + typed failure messages.
 */

export const builtinAr = {
  oke: {
    "1001": {
      cause: 'التدفق "{flow}" يقرأ "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.reads لهذا التدفق.',
    },
    "1002": {
      cause: 'التدفق "{flow}" يكتب "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.writes لهذا التدفق.',
    },
    "1003": {
      cause: 'التدفق "{flow}" يُصدِر "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.emits لهذا التدفق.',
    },
    "1004": {
      cause: 'التدفق "{flow}" يرسل "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.sends لهذا التدفق.',
    },
    "1005": {
      cause: 'التدفق "{flow}" يستدعي النموذج "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.asks لهذا التدفق.',
    },
    "1006": {
      cause: 'التدفق "{flow}" يقرأ السر "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.secrets لهذا التدفق.',
    },
    "1007": {
      cause: 'التدفق "{flow}" يستدعي التدفق "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.calls لهذا التدفق.',
    },
    "1008": {
      cause: 'التدفق "{flow}" يجلب "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.fetches لهذا التدفق.',
    },
    "1009": {
      cause: 'التدفق "{flow}" يضمّن عبر "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.embeds لهذا التدفق.',
    },
    "1010": {
      cause: 'التدفق "{flow}" يقرر "{resource}" دون الإعلان عنه.',
      fix: 'أضف "{resource}" إلى effects.decides لهذا التدفق.',
    },
    "1240": {
      cause: 'التدفق "{flow}" يُصدِر الإشارة "{resource}" بلا مشترك.',
      fix: "أضف on({resource}, …) أو عيّن الإشارة '{'optional: true'}'.",
    },
    "1210": {
      cause: 'مؤشر البث "{afterId}" ليس على شريط "{signal}".',
      fix: "أعد الاتصال بدون Last-Event-ID لإعادة تشغيل الشريط المتبقي.",
    },
    "1810": {
      cause: "هذه العملية تحتاج مستأجراً، ولم يُحدَّد مستأجر لهذا الطلب.",
      fix: "استدعِ fx.auth.switchTenant(id) أو أرسل مطالبة tid موقّعة أو رأس المستأجر.",
    },
    "1820": {
      cause: 'المتصل ليس عضواً في المستأجر "{tenant}".',
      fix: "اختر مستأجراً من fx.auth.listTenants() أو أضف المستخدم كعضو.",
    },
    "1830": {
      cause: 'نطاق دور المستأجر "{scope}" ليس نطاقاً تطبيقياً معلناً.',
      fix: "استخدم اسماً من كتالوج البيان لهذا التطبيق (وليس console:*).",
    },
    "1840": {
      cause: 'مهمة {surface} "{handler}" بلا مستأجر ولمست جدول المستأجرين "{table}".',
      fix: "أصدر الإشارة من طلب له مستأجر، أو استخدم ساعة لكل مستأجر، أو اقتصر على الجداول العامة. اضبط flow('{ tenantScoped: false }') للعمل العام عن قصد.",
    },
    "1850": {
      cause: "{where} يستدعي unscoped() في شيفرة تعمل بصفة مستخدم ({surface}).",
      fix: 'استعلم عبر fx.store(db) فهو داخل مستأجر المتصل أصلاً. العمل عبر المستأجرين مكانه عامل إشارة أو مهمة ساعة أو تدفق CDC أو flow(\'{ plane: "operator" }\') مع unscoped("السبب").',
    },
    "1851": {
      cause: "{where} يستدعي unscoped() بلا سبب.",
      fix: 'مرّر سبباً نصياً صريحاً: unscoped("إعادة بناء فهرس البحث"). يُسجَّل في سجل التشغيل وفي البيان.',
    },
    "1852": {
      cause: "{where} يستدعي trusted() في شيفرة تعمل بصفة مستخدم ({surface}).",
      fix: 'trusted() يرفع فحص المستأجر عن SQL الخام. استخدم العميل المكتوب fx.store(db) فهو داخل مستأجر المتصل أصلاً. الـ SQL الخام بلا شرط مستأجر مكانه عامل إشارة أو مهمة ساعة أو تدفق CDC أو flow(\'{ plane: "operator" }\') مع trusted(client, "السبب").',
    },
    "1853": {
      cause: "{where} يستدعي trusted() بلا سبب نصي صريح.",
      fix: 'مرّر سبباً نصياً صريحاً: trusted(client, "ملء عمود البحث"). يُسجَّل في سجل التشغيل وفي البيان.',
    },
    "1110": {
      cause: "جدول النطاق غير موجود — لم تُطبَّق الترحيلات.",
      fix: "شغّل `oke db migrate` على هذه البيئة.",
    },
    "1111": {
      cause: 'التدفق "{flow}" لا يستطيع {action} "{resource}" عبر fx.store: {reason}.',
      fix: "{fix}",
    },
    "1112": {
      cause: 'فقد التدفق "{flow}" ردّ عملية كتابة ({okm})؛ ربما طُبّقت وربما لم تُطبّق.',
      fix: "أعد المحاولة بالمفتاح Idempotency-Key نفسه: أُفرج عن الحجز، فيعمل التدفق من جديد تحته.",
    },
    "1113": {
      cause:
        'فقد التدفق "{flow}" ردّ عملية كتابة ({okm})؛ ربما طُبّقت وربما لم تُطبّق، ولم يحمل الطلب Idempotency-Key.',
      fix: "تحقّق هل وقعت الكتابة قبل إعادة المحاولة: قد تُنفَّذ مرتين. أرسل Idempotency-Key لتكون إعادة المحاولة آمنة.",
    },
    "1114": {
      cause: "{url} يتصل بصفته {login}، وهو {reason}: لن تُطبَّق سياسات أمان الصفوف.",
      fix: "اجعل {url} حساب {app} (لا المالك ولا superuser ولا BYPASSRLS). الترحيلات تستخدم {migrate}، وأداة بيانات الـ Console تستخدم {console}. أنشئ الأدوار بـ `okm roles apply --admin-env '<NAME>' --transfer-schema-ownership` (الخيار يجعل `oke_migrate` مالك المخطط `public`).",
    },
    "1510": {
      cause: "{count} أسرار بلا قيمة في أي طبقة حل.",
      fix: "عيّن كل اسم (`oke vault set '<name>'` أو `.env.local`).",
    },
  },
  errors: {
    Unauthorized: "المصادقة مطلوبة.",
    Forbidden: "غير مسموح لك بتنفيذ هذا الإجراء.",
    RateLimited: "طلبات كثيرة جداً. حاول لاحقاً.",
    ValidationError: "فشل التحقق من الطلب.",
    NotFound: "المورد المطلوب غير موجود.",
    Conflict: "هذه القيمة مستخدمة بالفعل.",
    ForeignKey: "السجل المرتبط غير موجود.",
    DatabaseError: "رفضت قاعدة البيانات هذا التغيير.",
    "DatabaseError.not_null": "حقل مطلوب مفقود.",
    "DatabaseError.check": "قيمة لم تستوفِ قيداً في قاعدة البيانات.",
    "DatabaseError.invalid": "قيمة غير صالحة لهذا العمود.",
    "DatabaseError.too_long": "القيمة أطول من المسموح لهذا العمود.",
    "DatabaseError.out_of_range": "القيمة خارج النطاق المسموح.",
    "DatabaseError.retryable": "قاعدة البيانات مشغولة. حاول بعد قليل.",
    ServiceUnavailable: "الخدمة غير متاحة مؤقتاً.",
    InternalError: "حدث خطأ. حاول مرة أخرى.",
    IdempotencyKeyMissing: "هذا الاستدعاء يتطلب ترويسة Idempotency-Key.",
    IdempotencyKeyInvalid: "يجب أن يكون Idempotency-Key من 16 إلى 255 حرفًا ASCII قابلًا للطباعة.",
    IdempotencyKeyReused: "استُخدم Idempotency-Key هذا من قبل مع طلب مختلف.",
    IdempotencyInProgress: "ما زال Idempotency-Key هذا قيد التنفيذ. أعد المحاولة بعد المهلة.",
    JournalLeaseBusy: "هذا التشغيل مقفل لدى عامل آخر. أعد المحاولة بعد المهلة.",
    OutcomeUnknown:
      "نتيجة هذا الطلب مجهولة: ربما طُبّقت الكتابة وربما لم تُطبّق. أعد المحاولة بالمفتاح Idempotency-Key نفسه.",
    OutcomeUnknownUnkeyed:
      "نتيجة هذا الطلب مجهولة: ربما طُبّقت الكتابة وربما لم تُطبّق. قد تؤدي إعادة المحاولة إلى تنفيذ الكتابة مرتين.",
    InvalidQuery: "الاستعلام غير صالح.",
    UnsupportedMediaType: "نوع المحتوى هذا غير مدعوم.",
    AuthFailed: "فشلت المصادقة.",
    AuthRateLimited: "محاولات مصادقة كثيرة جداً. حاول لاحقاً.",
    "AuthFailed.invalid_credentials": "بيانات الاعتماد غير صحيحة.",
    "AuthFailed.invalid_refresh": "رمز التحديث غير صالح أو منتهٍ.",
    "AuthFailed.invalid_email": "أدخل بريداً إلكترونياً صالحاً.",
    "AuthFailed.invalid_phone": "أدخل رقم هاتف صالحاً.",
    "AuthFailed.unauthenticated": "سجّل الدخول للمتابعة.",
    "AuthFailed.password_breached": "اختر كلمة مرور أخرى — هذه تظهر في قائمة اختراق.",
    "AuthFailed.username_policy": "اسم المستخدم لا يستوفي متطلبات السياسة.",
    "AuthFailed.password_policy": "كلمة المرور لا تستوفي متطلبات السياسة.",
    "AuthFailed.invalid_origin": "تم رفض أصل مفتاح المرور.",
    "Forbidden.csrf": "تم حظر الطلب عبر المواقع.",
    "Forbidden.invalid_key": "مفتاح الكائن هذا غير مسموح.",
    "Forbidden.ip_denied": "عنوان IP الخاص بك محظور.",
    "Forbidden.ip_not_allowed": "عنوان IP الخاص بك غير مسموح.",
    "Forbidden.policy_denied": "رفضت السياسة هذا الطلب.",
    "Forbidden.tenant_required": "هذا الطلب يحتاج مستأجراً.",
    "Forbidden.not_member": "لست عضواً في ذلك المستأجر.",
    "Forbidden.unknown_scope": "نطاق دور المستأجر هذا ليس نطاقاً تطبيقياً معلناً.",
    "AuthRateLimited.rate_limited": "محاولات مصادقة كثيرة جداً. حاول لاحقاً.",
  },
} as const;
