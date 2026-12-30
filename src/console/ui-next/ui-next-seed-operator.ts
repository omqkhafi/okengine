/**
 * Creates the fixed Console dev operator. Apart from `ui-next-dev-operator.ts`
 * because this one needs the engine, which the Vite config must not bundle.
 */

import { createOperator, createOperatorStore, type OperatorStore } from "../../auth/operator.ts";
import { CONSOLE_PASSWORD_POLICY } from "../password-policy.ts";
import {
  UI_NEXT_DEV_OPERATOR_EMAIL,
  UI_NEXT_DEV_OPERATOR_NAME,
  UI_NEXT_DEV_OPERATOR_PASSWORD,
} from "./ui-next-dev-operator.ts";

/**
 * Create an {@link OperatorStore} with the fixed Console dev operator.
 * Closing setup (`setupClosed`) follows from `operators.size > 0`.
 *
 * @param store - Optional existing store (defaults to a new empty store)
 */
export async function seedUiNextDevOperator(
  store: OperatorStore = createOperatorStore(),
): Promise<{ readonly store: OperatorStore; readonly operatorId: string }> {
  const op = await createOperator(store, {
    email: UI_NEXT_DEV_OPERATOR_EMAIL,
    name: UI_NEXT_DEV_OPERATOR_NAME,
    password: UI_NEXT_DEV_OPERATOR_PASSWORD,
    passwordPolicy: CONSOLE_PASSWORD_POLICY,
  });
  return { store, operatorId: op.id };
}
