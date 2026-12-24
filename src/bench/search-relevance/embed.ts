/**
 * Deterministic fake embedder: character trigrams of the folded text, hashed
 * into a signed bag and L2-normalised. It checks that hybrid search is wired
 * up. It says nothing about the quality of any embedding model.
 */
import { fold } from "./fold.ts";

export const EMBED_DIMS = 64;

/** Same text, same vector, on every machine. */
export function fakeEmbed(text: string): number[] {
  const v = Array.from({ length: EMBED_DIMS }, () => 0);
  for (const word of fold(text.toLowerCase()).split(/[^\p{L}\p{N}]+/u)) {
    if (word === "") continue;
    const padded = ` ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) {
      const h = Bun.hash.crc32(padded.slice(i, i + 3));
      v[h % EMBED_DIMS]! += h & 0x80_00 ? 1 : -1;
    }
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
