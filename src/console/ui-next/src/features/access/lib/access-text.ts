/**
 * Words of the Access page's users and roles, in English and Arabic.
 */

const EN = {
  users: "Users",
  roles: "Roles",
  searchUsers: "Search by email, name or id",
  searchTenants: "Search tenants",
  noSignIn: "This app has no sign-in, so it has no users.",
  noUsers: "No users found.",
  noRoles: "This app declares no tenant roles. Roles come from roles() in code.",
  rolesReadOnly: "Declared with roles() in code. Read only.",
  disabled: "disabled",
  noScopes: "No scopes",
  members: "members",
  nextPage: "Next page",
  firstPage: "First page",
  noTenants: "No tenants yet.",
  moreUsers: "More users match. Type to narrow the list.",
  noIssuer: "No user of this app can be picked.",
  outsideTenant: "Outside any tenant",
};

const AR: typeof EN = {
  users: "المستخدمون",
  roles: "الأدوار",
  searchUsers: "ابحث بالبريد أو الاسم أو المعرّف",
  searchTenants: "ابحث في المستأجرين",
  noSignIn: "لا يوجد تسجيل دخول في هذا التطبيق، فلا مستخدمين له.",
  noUsers: "لا يوجد مستخدمون مطابقون.",
  noRoles: "لا يعلن هذا التطبيق أدوارًا للمستأجرين. الأدوار تأتي من roles()‎ في الشيفرة.",
  rolesReadOnly: "معلنة بـ roles()‎ في الشيفرة. للقراءة فقط.",
  disabled: "معطّل",
  noScopes: "بلا صلاحيات",
  members: "الأعضاء",
  nextPage: "الصفحة التالية",
  firstPage: "الصفحة الأولى",
  noTenants: "لا مستأجرين بعد.",
  moreUsers: "هناك مستخدمون آخرون مطابقون. اكتب لتضييق القائمة.",
  noIssuer: "لا يوجد في هذا التطبيق مستخدم يمكن اختياره.",
  outsideTenant: "خارج أي مستأجر",
};

/** The words and their direction. */
export function accessLocale(
  lang: string = typeof navigator === "undefined" ? "en" : navigator.language,
): { readonly lang: "en" | "ar"; readonly dir: "ltr" | "rtl"; readonly text: typeof EN } {
  return lang.startsWith("ar")
    ? { lang: "ar", dir: "rtl", text: AR }
    : { lang: "en", dir: "ltr", text: EN };
}
