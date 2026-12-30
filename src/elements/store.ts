/**
 * Store element — data at rest.
 *
 * Facets: `sql` · `kv` · `files` · `index`.
 * Drivers are protocol-named and live under `src/drivers/*`.
 * All world access still goes through `fx`; this module only declares
 * resources and provides runtime helpers (cache, PII).
 * @module
 */

export { store, sql, kv, files, index } from "./store/declare.ts";
export type {
  StoreDecl,
  SqlStoreDecl,
  StoreTableCdc,
  KvStoreDecl,
  FilesStoreDecl,
  IndexStoreDecl,
  SqlStoreOptions,
  KvStoreOptions,
  FilesStoreOptions,
  IndexStoreOptions,
} from "./store/declare.ts";

export {
  classify,
  buildClassificationMap,
  maskRows,
  isPiiColumn,
  piiNameAliases,
  addPiiFieldName,
  expandPiiNames,
  piiLogicalCount,
  tableFromSql,
  PII_MASK,
} from "./store/classify.ts";
export type { MaskRowsOptions } from "./store/classify.ts";

export {
  createStoreCache,
  computedCacheKey,
  tier1KeysForReads,
  tier1FlowDims,
  tier1DimsByResource,
  autoCacheEligible,
  resourcesTouchedByWrites,
  isInvalidatedByWrite,
  parseTtlMs,
} from "./store/cache.ts";
export type { CacheTier, CacheEntry, InvalidationEvent, StoreCache } from "./store/cache.ts";

export {
  defineSeed,
  normalizeSeedFns,
  resolveSeedCategory,
  resolveSeedIdentity,
  seedPromptMessage,
} from "./store/seed.ts";
export type { SeedCategory, SeedDef, SeedFn, SeedFns, SeedIdentity } from "./store/seed.ts";

export { createStoreRuntime, putTier2 } from "./store/runtime.ts";
export type {
  StoreRuntime,
  StoreDriverBundle,
  StoreHandle,
  CreateStoreRuntimeOptions,
  SqlRuntimeBinding,
  KvStoreFxHandle,
  FilesStoreFxHandle,
  IndexStoreFxHandle,
  VectorIndexStoreFxHandle,
  TextIndexStoreFxHandle,
} from "./store/runtime.ts";

export {
  fileKeyWarnings,
  contentAddressedKey,
  projectFileKeys,
  inferFileContentType,
  isAsciiObjectKey,
  slugFileSegment,
  safeFilePrefix,
  safeFileObjectKey,
  coerceSafeFileObjectKey,
} from "./store/files-policy.ts";
export type { FileKeyWarning } from "./store/files-policy.ts";

export {
  createFilesImagePipeline,
  putImageToBucket,
  variantObjectKey,
  resolveFilesImageCtorOptions,
  DEFAULT_FILES_IMAGE_MAX_PIXELS,
} from "./store/files-image.ts";
export type {
  FilesImageMeta,
  FilesImageOptions,
  FilesImageResizeOptions,
  FilesImageModulateOptions,
  FilesImageJpegOptions,
  FilesImagePngOptions,
  FilesImageWebpOptions,
  FilesImageQualityOptions,
  FilesImageFormat,
  FilesImagePipeline,
  FilesImageBucketAccess,
  ImageVariantSpec,
  PutImageOptions,
  PutImageResult,
} from "./store/files-image.ts";
