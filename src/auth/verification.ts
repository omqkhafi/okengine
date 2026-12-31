/**
 * Shared verification / challenge store for magic-link, OTP, phone, etc.
 */

import { constantTimeEqual } from "./constant-time.ts";

/** Delivery channel for Tier-2 OTP challenges. */
export type OtpChannel = "sms" | "whatsapp" | "email";

/** One pending challenge. */
export interface VerificationRow {
  id: string;
  identifier: string;
  value: string;
  expiresAt: number;
  createdAt: number;
  consumedAt: number | null;
  attempts: number;
  /**
   * Tier-2 sealed OTP (AES-GCM via HKDF `oke-otp-seal-v1`).
   * Wiped on consume / expire — never left after TTL.
   */
  sealedOtp?: string | null;
  /** Last successful delivery time (resend cooldown). */
  lastDeliveredAt?: number;
  /** Last channel used for delivery. */
  lastChannel?: OtpChannel;
  /** Email address captured at request (channel-neutral challenge). */
  email?: string | null;
  /** E.164 phone captured at request. */
  phone?: string | null;
  /**
   * Ceremony session id (passkey WebAuthn) — challenge is bound to this id.
   * Other auth methods leave it unset.
   */
  sessionId?: string | null;
}

/** Which challenge to use up by its secret. */
export interface VerificationMatch {
  /** Exact identifier, or give {@link identifierPrefix}. */
  readonly identifier?: string;
  readonly identifierPrefix?: string;
  /** Stored value (a hash). */
  readonly value: string;
  /** Ceremony session the challenge is bound to (passkey). */
  readonly sessionId?: string;
}

/** What a (re)delivery records on a challenge. */
export interface VerificationDelivery {
  readonly lastDeliveredAt: number;
  readonly lastChannel: OtpChannel;
  readonly email?: string | null;
  readonly phone?: string | null;
}

/**
 * Where challenges live. Memory without a SQL store, PostgreSQL with one.
 * A code is used once and wrong guesses are counted, on every instance.
 */
export interface VerificationStore {
  /** Store a new challenge (hashed value recommended). */
  add(row: VerificationRow): Promise<void>;
  /**
   * Store a challenge under a fixed id, atomically, unless an unused, unexpired
   * one already holds it: then that one stays, with its guesses.
   */
  renew(row: VerificationRow): Promise<void>;
  /** An unused, unexpired challenge by its id. */
  find(id: string, now: number): Promise<VerificationRow | undefined>;
  /** The newest unused, unexpired challenge for an identifier. */
  findActive(identifier: string, now: number): Promise<VerificationRow | undefined>;
  /** Use up every unused challenge of an identifier (a fresh request). */
  invalidate(identifier: string, now: number): Promise<void>;
  /**
   * Use up the active challenge that holds this secret, atomically.
   *
   * @returns It, to the one caller that used it
   */
  take(match: VerificationMatch, now: number): Promise<VerificationRow | undefined>;
  /**
   * One guess at a challenge, atomically: the right value uses it up, a wrong
   * one counts, and the `maxAttempts`th wrong one uses it up.
   *
   * @returns True to the one caller with the right value
   */
  redeem(id: string, value: string, maxAttempts: number, now: number): Promise<boolean>;
  /**
   * Count one guess that something else checks (a provider's verify).
   *
   * @returns Guesses counted so far, or `undefined` when none is left
   */
  attempt(id: string, maxAttempts: number, now: number): Promise<number | undefined>;
  /** Use a challenge up. False when another caller already had. */
  consume(id: string, now: number): Promise<boolean>;
  /** Record a delivery (resend cooldown, channel). */
  recordDelivery(id: string, delivery: VerificationDelivery): Promise<void>;
}

/**
 * Create an empty in-memory verification store (tests, apps with no SQL store).
 */
export function createVerificationStore(): VerificationStore {
  const rows = new Map<string, VerificationRow>();
  /** Unused and unexpired; an expired row loses its sealed code on the way. */
  const active = (row: VerificationRow, now: number): boolean => {
    if (row.consumedAt !== null) return false;
    if (row.expiresAt > now) return true;
    row.sealedOtp = null;
    return false;
  };
  const use = (row: VerificationRow, now: number): void => {
    row.consumedAt = now;
    row.sealedOtp = null;
  };
  return {
    async add(row) {
      for (const [id, old] of rows) if (old.expiresAt <= row.createdAt) rows.delete(id);
      rows.set(row.id, { ...row });
    },
    async renew(row) {
      const old = rows.get(row.id);
      if (!old || !active(old, row.createdAt)) rows.set(row.id, { ...row });
    },
    async find(id, now) {
      const row = rows.get(id);
      return row && active(row, now) ? { ...row } : undefined;
    },
    async findActive(identifier, now) {
      let newest: VerificationRow | undefined;
      for (const row of rows.values()) {
        if (row.identifier !== identifier || !active(row, now)) continue;
        if (newest === undefined || row.createdAt >= newest.createdAt) newest = row;
      }
      return newest === undefined ? undefined : { ...newest };
    },
    async invalidate(identifier, now) {
      for (const row of rows.values()) {
        if (row.identifier === identifier && row.consumedAt === null) use(row, now);
      }
    },
    async take(match, now) {
      for (const row of rows.values()) {
        if (match.identifier !== undefined && row.identifier !== match.identifier) continue;
        if (
          match.identifierPrefix !== undefined &&
          !row.identifier.startsWith(match.identifierPrefix)
        ) {
          continue;
        }
        if (match.sessionId !== undefined && row.sessionId !== match.sessionId) continue;
        if (!active(row, now) || !constantTimeEqual(row.value, match.value)) continue;
        use(row, now);
        return { ...row };
      }
      return undefined;
    },
    async redeem(id, value, maxAttempts, now) {
      const row = rows.get(id);
      if (!row || !active(row, now) || row.attempts >= maxAttempts) return false;
      if (constantTimeEqual(row.value, value)) {
        use(row, now);
        return true;
      }
      row.attempts += 1;
      if (row.attempts >= maxAttempts) use(row, now);
      return false;
    },
    async attempt(id, maxAttempts, now) {
      const row = rows.get(id);
      if (!row || !active(row, now) || row.attempts >= maxAttempts) return undefined;
      row.attempts += 1;
      return row.attempts;
    },
    async consume(id, now) {
      const row = rows.get(id);
      if (!row || !active(row, now)) return false;
      use(row, now);
      return true;
    },
    async recordDelivery(id, delivery) {
      const row = rows.get(id);
      if (row) Object.assign(row, delivery);
    },
  };
}

/**
 * SHA-256 hex hash for challenge secrets / OTPs.
 *
 * @param raw - Raw secret
 */
export async function hashChallenge(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Generate a numeric OTP of `digits` length.
 *
 * @param digits - Length (default 6)
 */
export function generateOtp(digits = 6): string {
  const max = 10 ** digits;
  const n = crypto.getRandomValues(new Uint32Array(1))[0]! % max;
  return n.toString().padStart(digits, "0");
}
