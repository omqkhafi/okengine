/**
 * `okid({ … })` options path — sortable, prefix, and alphabet toggles.
 *
 * Kept off the kernel edge profile. `okid()` and `okid(length)` never load it.
 */

import { decodeScratch, pool, scratch, takeBytes } from "./okid-pool.ts";
import {
  assertLength,
  OKID_ALPHABET,
  OKID_DEFAULT_LENGTH,
  OKID_LOOKALIKE_CHARS,
  OKID_MAX_PREFIX_LENGTH,
  OKID_MIN_LENGTH,
  OKID_SORTABLE_ALPHABET,
  OKID_SORTABLE_MIN_LENGTH,
  type OkidOptions,
} from "./okid-shared.ts";

/** Character groups addressable through {@link OkidOptions} toggles. */
const GROUPS = {
  numbers: "0123456789",
  lowercase: "abcdefghijklmnopqrstuvwxyz",
  uppercase: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  symbols: "-_",
} as const;

/** Resolved alphabet + encoding metadata for one options combination. */
interface ResolvedAlphabet {
  /** Char codes of the alphabet, in order. */
  readonly codes: Uint8Array;
  readonly size: number;
  /** Bitmask covering `size` values (rounded up to a power of two). */
  readonly mask: number;
}

/** Memoized resolutions keyed by the toggle bitmask (32 combinations max). */
const ALPHABET_CACHE: (ResolvedAlphabet | undefined)[] = new Array(32);

/** Sortable timestamp alphabet as char codes (codepoint order). */
const SORTABLE_CODES = Uint8Array.from(OKID_SORTABLE_ALPHABET, (c) => c.charCodeAt(0));

/**
 * Resolve a toggle combination to an alphabet and rejection-sampling mask.
 *
 * @param numbers - Include `0-9`
 * @param lowercase - Include `a-z`
 * @param uppercase - Include `A-Z`
 * @param symbols - Include `-` and `_`
 * @param lookAlikes - Include visually confusable characters
 */
function resolveAlphabet(
  numbers: boolean,
  lowercase: boolean,
  uppercase: boolean,
  symbols: boolean,
  lookAlikes: boolean,
): ResolvedAlphabet {
  const key =
    (numbers ? 1 : 0) |
    (lowercase ? 2 : 0) |
    (uppercase ? 4 : 0) |
    (symbols ? 8 : 0) |
    (lookAlikes ? 0 : 16);
  const cached = ALPHABET_CACHE[key];
  if (cached) return cached;

  let chars = "";
  if (numbers) chars += GROUPS.numbers;
  if (lowercase) chars += GROUPS.lowercase;
  if (uppercase) chars += GROUPS.uppercase;
  if (symbols) chars += GROUPS.symbols;
  if (!chars) {
    throw new RangeError("okid: alphabet is empty — enable at least one character group");
  }
  if (!lookAlikes) {
    chars = [...chars].filter((c) => !OKID_LOOKALIKE_CHARS.includes(c)).join("");
  }

  // Round up to a power of two for mask-based rejection sampling: bytes whose
  // masked value is below `size` map uniformly, the rest are discarded and
  // re-drawn — unbiased at every alphabet size, unlike naive modulo.
  const resolved: ResolvedAlphabet = {
    codes: Uint8Array.from(chars, (c) => c.charCodeAt(0)),
    size: chars.length,
    mask: (1 << Math.ceil(Math.log2(chars.length))) - 1,
  };
  ALPHABET_CACHE[key] = resolved;
  return resolved;
}

/**
 * Write `count` random chars of `alphabet` into `scratch[at, at + count)`.
 * Rejection sampling draws from the shared pool; a draw is sized to the
 * expected need (plus slack) and topped up only if rejections outrun it.
 *
 * @param alphabet - Resolved charset
 * @param at - First scratch index to write
 * @param count - Chars to generate
 */
function fillRandom(alphabet: ResolvedAlphabet, at: number, count: number): void {
  const { codes, size, mask } = alphabet;
  const end = at + count;
  let w = at;
  while (w < end) {
    // Expected draws per char = (mask + 1) / size (< 2); +25% slack, min 4.
    const draw = Math.min(((end - w) * (mask + 1) * 1.25) / size + 4, 512) | 0;
    const start = takeBytes(draw);
    for (let i = 0; i < draw && w < end; i++) {
      const v = pool[start + i]! & mask;
      if (v < size) scratch[w++] = codes[v]!;
    }
  }
}

/**
 * Pack epoch-ms into exactly 8 codepoint-ordered chars (48 bits) at
 * `scratch[at, at + 8)`, without allocating.
 *
 * @param at - First scratch index to write
 * @param nowMs - Epoch milliseconds
 */
function writeTimestamp(at: number, nowMs: number): void {
  let t = nowMs % 2 ** 48;
  for (let i = at + 7; i >= at; i--) {
    scratch[i] = SORTABLE_CODES[t % 64]!;
    t = Math.floor(t / 64);
  }
}

/**
 * Assert a semantic prefix is within bounds and stays on the URL-safe alphabet.
 *
 * @param prefix - Caller-supplied label
 */
function assertPrefix(prefix: string): void {
  if (prefix.length > OKID_MAX_PREFIX_LENGTH) {
    throw new RangeError(
      `okid: prefix length ${prefix.length} exceeds max ${OKID_MAX_PREFIX_LENGTH}`,
    );
  }
  for (const char of prefix) {
    if (!OKID_ALPHABET.includes(char)) {
      throw new RangeError(
        `okid: prefix contains invalid character ${JSON.stringify(char)} — use characters from OKID_ALPHABET`,
      );
    }
  }
}

/**
 * Generate an id from an options object.
 *
 * @param options - Length, prefix, sortable, and alphabet toggles
 */
export function okidWithOptions(options: OkidOptions): string {
  const {
    length = OKID_DEFAULT_LENGTH,
    prefix = "",
    sortable = false,
    lowercase = true,
    uppercase = true,
    numbers = true,
    symbols = true,
    lookAlikes = true,
  } = options;

  if (prefix) assertPrefix(prefix);

  const p = prefix.length;
  for (let i = 0; i < p; i++) scratch[i] = prefix.charCodeAt(i);

  if (sortable) {
    assertLength(length, OKID_SORTABLE_MIN_LENGTH, "length");
    // Time ordering requires lexicographic encoding, which requires the full
    // codepoint-ordered alphabet — partial subsets cannot preserve both the
    // caller's charset choice AND cross-ms ordering, so toggles are ignored.
    writeTimestamp(p, Date.now());
    fillRandom(resolveAlphabet(true, true, true, true, true), p + 8, length - 8);
  } else {
    assertLength(length, OKID_MIN_LENGTH, "length");
    fillRandom(resolveAlphabet(numbers, lowercase, uppercase, symbols, lookAlikes), p, length);
  }
  return decodeScratch(p + length);
}
