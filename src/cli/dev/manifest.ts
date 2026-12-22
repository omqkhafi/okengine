/**
 * Manifest loading for a dev session.
 *
 * @module
 */

import { resolve } from "node:path";
import type { Manifest } from "../../manifest/types.ts";
import { loadManifest } from "../load-config.ts";

/**
 * True when a Manifest has no declared flows (scaffold / empty extract).
 *
 * @param manifest - Candidate
 */
function isSparseManifest(manifest: Manifest): boolean {
  const flows = manifest.flows;
  if (!flows || typeof flows !== "object") return true;
  return Object.keys(flows).length === 0;
}

/**
 * Load Manifest — prefer AoT extract from `src/` when it has flows;
 * otherwise on-disk JSON snapshots; otherwise a sparse extract.
 *
 * @param cwd - Project root
 */
export async function tryLoadProjectManifest(cwd: string): Promise<Manifest | null | undefined> {
  let extracted: Manifest | undefined;
  try {
    const { extractManifest } = await import("../../compiler/extract.ts");
    extracted = await extractManifest({ rootDir: cwd });
  } catch {
    // Inconsequential here: extract is one of two sources — fall through to on-disk JSON
    // snapshots. A broken source tree still boots Console with the last good Manifest file.
  }

  let fromDisk: Manifest | undefined;
  for (const name of ["oke.manifest.json", "manifest.oke.json"]) {
    const path = resolve(cwd, name);
    if (await Bun.file(path).exists()) {
      fromDisk = await loadManifest(path);
      break;
    }
  }

  if (extracted && !isSparseManifest(extracted)) return extracted;
  if (fromDisk) return fromDisk;
  return extracted;
}
