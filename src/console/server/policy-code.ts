/**
 * A row-level security policy as the OKModel source that declares it, in the form
 * `okm pull` writes: `` using: sql`…` `` in the table's `policies` option.
 */

/** Why a policy has no source to offer. The UI words each one. */
export type NoPolicyCode =
  /** An engine table: `okengine/tables` declares it. */
  | "engine"
  /** The store's schema does not declare the table. */
  | "undeclared"
  /** The schema's tenancy writes the policy itself. */
  | "tenancy"
  /** `access()` writes the policy. */
  | "access"
  /** Row-level security tenancy refuses a permissive policy on a tenant table. */
  | "permissive"
  /** The expression holds a control character, which OKModel refuses. */
  | "text";

/** A policy as `pg_policies` or the declared catalog holds it. */
export interface PolicyFacts {
  readonly name: string;
  readonly command: string;
  readonly permissive: boolean;
  readonly roles: readonly string[];
  readonly using: string | null;
  readonly check: string | null;
}

/**
 * The source to paste in the table's options, or `null` when the text cannot be declared.
 *
 * @param policy - Policy facts
 */
export function policyCode(policy: PolicyFacts): string | null {
  const command = policy.command.toLowerCase();
  const using = policy.using === null ? null : oneLine(policy.using);
  const check = policy.check === null ? null : oneLine(policy.check);
  if (using === undefined || check === undefined) return null;
  const roles = policy.roles.map((role) => JSON.stringify(role));
  const parts = [
    `for: ${JSON.stringify(command)}`,
    ...(policy.permissive ? [] : [`as: "restrictive"`]),
    `to: ${roles.length === 1 ? roles[0]! : `[${roles.join(", ")}]`}`,
    ...(using === null ? [] : [`using: ${sqlText(using)}`]),
    ...(check === null || check === using ? [] : [`check: ${sqlText(check)}`]),
  ];
  const key = /^[A-Za-z_$][\w$]*$/.test(policy.name) ? policy.name : JSON.stringify(policy.name);
  return [
    `import { sql } from "okmodel/pg";`,
    `import "okmodel/policy";`,
    ``,
    `policies: () => ({`,
    `  ${key}: {`,
    ...parts.map((part) => `    ${part},`),
    `  },`,
    `}),`,
  ].join("\n");
}

/** `text` as a `` sql`…` `` template. */
function sqlText(text: string): string {
  return `sql\`${text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${")}\``;
}

/**
 * PostgreSQL prints a subquery over several lines and OKModel takes one. A break inside a
 * literal or a quoted name is part of its value, so that text has no declaration.
 */
function oneLine(text: string): string | undefined {
  const joined = text.replace(/'[^']*'|"[^"]*"|\s*[\n\r\t]\s*/g, (part) =>
    /^['"]/.test(part) ? part : " ",
  );
  // oxlint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(joined) ? undefined : joined;
}
