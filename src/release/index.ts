/**
 * Release engineering — budgets, snapshots, published numbers.
 */

export {
  exportBudgetGroup,
  exportBudgetLabel,
  isMeasurableDriverFile,
  listDriverModules,
  OFFICIAL_PLUGIN_BUDGETS,
  PLUGIN_BUDGET_CATEGORIES,
  resolveExportBudgetTargets,
  resolvePluginBudgetTargets,
  type BudgetGroup,
  type ExportBudgetTarget,
  type OfficialPluginBudget,
  type PluginBudgetCategory,
} from "./exports.ts";

export {
  ABSOLUTE_REGRESSION_RATIO,
  CLIENT_BUDGET_BYTES,
  COLD_START_BUDGET_MS,
  CONSOLE_BUDGET_BYTES,
  EXPORT_REGRESSION_TOLERANCE_FLOOR_BYTES,
  EXPORT_REGRESSION_TOLERANCE_RATIO,
  KERNEL_EDGE_BUDGET_BYTES,
  ROUTING_P99_BUDGET_MS,
} from "./limits.ts";

export {
  absoluteBudgetFlagged,
  absoluteBudgetOk,
  absoluteRegressionCeiling,
  budgetsPass,
  exportRegressionLimitBytes,
  formatBudgetsMarkdown,
  formatBudgetsReport,
  loadPreviousBudgetValues,
  measureAllBudgets,
  measureClientGzipBytes,
  measureColdStartMedianMs,
  measureConsoleInitialGzipBytes,
  measureEntryGraph,
  measureEntryGzipBytes,
  measureExportGraph,
  measureExportGzipBytes,
  measureKernelEdgeGzipBytes,
  measureRoutingP99Ms,
  type BudgetGate,
  type BudgetSample,
  type EntryGraphSample,
  type BudgetsSnapshot,
} from "./measure.ts";

export {
  BUDGETS_JSON,
  BUDGETS_MARKDOWN,
  publishBudgets,
  type PublishBudgetsOptions,
} from "./publish.ts";

export { BUDGETS_MD } from "./readme.ts";
