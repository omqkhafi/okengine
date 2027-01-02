/**
 * Console HTTP auth-posture gates — public sentinel vs operator policy.
 */

import { gate, type PolicyGateDecl } from "../../elements/gate.ts";
import { undeclared } from "../../kernel/element-registries.ts";

/** Operator must be present (Console plane). */
export const consoleOperatorGate: PolicyGateDecl = undeclared(() =>
  gate.policy("console:operator", ({ operator }) => operator.id !== null),
);

/** Gates registered on the Console app runtime. */
export const CONSOLE_GATES = [gate.public, consoleOperatorGate] as const;
