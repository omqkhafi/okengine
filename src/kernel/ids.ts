/**
 * `okengine/okid` — the id generators of `okmodel/ids`, re-exported.
 *
 * `okid()`, `uuidv7()` and `uuidv4()` return a generator: give it to a column
 * (`t.text().default(okid({ prefix: "usr_" }))`), or call it to mint one id
 * (`const newUserId = okid(); newUserId()`).
 *
 * @module
 */

export { okid, type OkidOptions, uuidv4, uuidv7 } from "okmodel/ids";
