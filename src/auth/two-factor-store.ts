/**
 * Where second factors live: memory without a SQL store, `oke_two_factor` with
 * one. Secrets arrive sealed and recovery codes hashed; a time step and a
 * recovery code are used once, on every instance.
 */

import type { TwoFactorMethod } from "./two-factor-challenge.ts";

/** A method the user has been offered and has not confirmed yet. */
export interface TwoFactorPending {
  readonly method: TwoFactorMethod;
  /** Sealed TOTP secret; empty for `email_otp`. */
  readonly secret: string;
  /** SHA-256 hex of the recovery codes. */
  readonly recoveryHashes: readonly string[];
  /** Address of an `email_otp` offer. */
  readonly email?: string;
}

/** One user's second factor. */
export interface TwoFactorRow {
  readonly userId: string;
  readonly method: TwoFactorMethod;
  /** Sealed TOTP secret; empty when the method is `email_otp`. */
  readonly secret: string;
  /** False until the first offer is confirmed. */
  readonly enabled: boolean;
  /** SHA-256 hex of the unused recovery codes. */
  readonly recoveryHashes: readonly string[];
  /** Address for `email_otp` (else the identity's email). */
  readonly email?: string;
  /** Last TOTP time step used. */
  readonly lastStep?: number;
  /** Offer awaiting confirmation. */
  readonly pending?: TwoFactorPending;
}

/** Second factors by user. */
export interface TwoFactorStore {
  find(userId: string): Promise<TwoFactorRow | undefined>;
  /**
   * Keep an offer on the user's row, replacing an earlier one. What is active
   * stays active.
   */
  offer(userId: string, pending: TwoFactorPending, now: number): Promise<void>;
  /**
   * Make the offer that was checked the active factor, atomically.
   *
   * @param step - TOTP time step the confirming code used
   * @returns False when the offer is no longer the one on the row
   */
  confirm(
    userId: string,
    pending: TwoFactorPending,
    step: number | null,
    now: number,
  ): Promise<boolean>;
  /**
   * Use a TOTP time step, atomically.
   *
   * @returns False when this step or a later one was already used
   */
  useStep(userId: string, step: number): Promise<boolean>;
  /**
   * Use a recovery code, atomically.
   *
   * @returns False when the user has no such unused code
   */
  useRecovery(userId: string, hash: string): Promise<boolean>;
  /** Forget the user's factor and offer. */
  remove(userId: string): Promise<void>;
}

/**
 * Create an empty in-memory two-factor store (tests, apps with no SQL store).
 */
export function createTwoFactorStore(): TwoFactorStore {
  const rows = new Map<string, TwoFactorRow>();
  return {
    async find(userId) {
      return rows.get(userId);
    },
    async offer(userId, pending) {
      const row = rows.get(userId) ?? {
        userId,
        method: pending.method,
        secret: "",
        enabled: false,
        recoveryHashes: [],
      };
      rows.set(userId, { ...row, pending });
    },
    async confirm(userId, pending, step) {
      const offered = rows.get(userId)?.pending;
      if (
        offered?.method !== pending.method ||
        offered.secret !== pending.secret ||
        offered.email !== pending.email
      ) {
        return false;
      }
      rows.set(userId, {
        userId,
        method: offered.method,
        secret: offered.secret,
        enabled: true,
        recoveryHashes: offered.recoveryHashes,
        ...(offered.email !== undefined ? { email: offered.email } : {}),
        ...(step !== null ? { lastStep: step } : {}),
      });
      return true;
    },
    async useStep(userId, step) {
      const row = rows.get(userId);
      if (!row?.enabled || (row.lastStep !== undefined && step <= row.lastStep)) return false;
      rows.set(userId, { ...row, lastStep: step });
      return true;
    },
    async useRecovery(userId, hash) {
      const row = rows.get(userId);
      if (!row?.enabled || !row.recoveryHashes.includes(hash)) return false;
      rows.set(userId, { ...row, recoveryHashes: row.recoveryHashes.filter((h) => h !== hash) });
      return true;
    },
    async remove(userId) {
      rows.delete(userId);
    },
  };
}
