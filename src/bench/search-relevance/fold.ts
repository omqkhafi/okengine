/**
 * Arabic folding, once in TypeScript (for the query) and once as SQL (for the
 * generated column). `quality.ts` checks the two agree on every text it folds.
 */

/** Harakat, superscript alef and tatweel: removed. */
const DROP = /[\u064B-\u065F\u0670\u0640]/g;

const FROM = "أإآٱةىؤئ٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹";
const TO = "ااااهيوي01234567890123456789";

/** Fold hamza forms, ta marbuta, alef maqsura, diacritics, tatweel and Arabic digits. */
export function fold(text: string): string {
  return text.replace(DROP, "").replace(/./gu, (c) => {
    const at = FROM.indexOf(c);
    return at < 0 ? c : TO[at]!;
  });
}

/** The same fold as a PostgreSQL expression over `column`. Built-ins only, so it is immutable. */
export function foldSql(column: string): string {
  return `translate(regexp_replace(${column}, '[\\u064B-\\u065F\\u0670\\u0640]', '', 'g'), '${FROM}', '${TO}')`;
}
