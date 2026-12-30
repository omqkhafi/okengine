/**
 * Fixed Console operator for local DX — seeded on every
 * `dev:console` / `:seed` boot unless `OKE_CONSOLE_FRESH=1`.
 *
 * Credentials are intentional and public for local/dev only; never use in prod.
 *
 * `vite.config.ts` bundles this file, so it imports no engine code
 * (`vite-config-graph.test.ts`). `ui-next-seed-operator.ts` creates the operator.
 */

import { CONSOLE_PORT } from "../../runtime/types.ts";

/** Stable email for the console-next dev operator. */
export const UI_NEXT_DEV_OPERATOR_EMAIL = "dev@oke.dev";

/** Display name for the console-next dev operator. */
export const UI_NEXT_DEV_OPERATOR_NAME = "Ali Alnaghmoush";

/** Password for the console-next dev operator (meets Console policy). */
export const UI_NEXT_DEV_OPERATOR_PASSWORD = "Okengine123!";

/** Public shape injected into the Vite SPA for login prefill. */
export type UiNextDevOperatorCreds = {
  readonly email: string;
  readonly password: string;
};

/**
 * Credentials object shared by the Vite banner, `define`, and login prefill.
 */
export const UI_NEXT_DEV_OPERATOR: UiNextDevOperatorCreds = {
  email: UI_NEXT_DEV_OPERATOR_EMAIL,
  password: UI_NEXT_DEV_OPERATOR_PASSWORD,
};

/**
 * True when `OKE_CONSOLE_FRESH=1` — skip the fixed operator and keep claim open.
 */
export function isConsoleFresh(): boolean {
  return process.env["OKE_CONSOLE_FRESH"] === "1";
}

/**
 * True when `OKE_CONSOLE_SEEDED=1` (seeded `dev:console:seed` mode).
 */
export function isConsoleSeeded(): boolean {
  return process.env["OKE_CONSOLE_SEEDED"] === "1";
}

/**
 * Port of the Console kernel that `dev:console` boots, and that Vite proxies to.
 *
 * @returns `OKE_CONSOLE_KERNEL_PORT`, else 6533
 */
export function consoleKernelPort(): number {
  return Number(process.env["OKE_CONSOLE_KERNEL_PORT"] ?? CONSOLE_PORT);
}

/**
 * True when `OKE_CONSOLE_KERNEL=0` — Vite is SPA-only because `oke dev`
 * already owns the Console kernel on :6533.
 */
export function isConsoleKernelSkipped(): boolean {
  return process.env["OKE_CONSOLE_KERNEL"] === "0";
}

/**
 * Prefill `dev@oke.dev` only on standalone `dev:console` / `:seed`.
 * `oke dev` (kernel skipped) and production builds stay empty.
 *
 * @param options.serve - Vite `command === "serve"`
 * @param options.fresh - `OKE_CONSOLE_FRESH=1` (claim open)
 * @param options.kernelSkipped - Vite is HMR beside `oke dev`
 */
export function shouldPrefillDevOperator(options: {
  readonly serve: boolean;
  readonly fresh: boolean;
  readonly kernelSkipped: boolean;
}): boolean {
  return options.serve && !options.fresh && !options.kernelSkipped;
}
