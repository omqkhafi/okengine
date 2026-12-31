/**
 * Pending login 2FA challenges and short-lived step-up grants, both kept in the
 * {@link VerificationStore}: each is used once, on every instance.
 *
 * One login challenge per user; the method is locked at issue time so
 * enrolment or a method switch cannot bypass the configured factor.
 */

import { newId } from "../kernel/new-id.ts";
import type { VerificationRow, VerificationStore } from "./verification.ts";

/** Locked second-factor method for a login challenge. */
export type TwoFactorMethod = "totp" | "email_otp";

/** Default login-challenge TTL (align with OTP). */
export const DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS = 10 * 60 * 1000;

/** Default step-up grant TTL for privileged 2FA ops. */
export const DEFAULT_STEP_UP_TTL_MS = 5 * 60 * 1000;

/** Wrong codes one challenge, or one window of step-ups, allows. */
export const MAX_TWO_FACTOR_ATTEMPTS = 5;

/** Wrong sign-in codes one user may send in {@link TWO_FACTOR_USER_WINDOW_MS}. */
export const MAX_TWO_FACTOR_USER_ATTEMPTS = 20;

/** The window {@link MAX_TWO_FACTOR_USER_ATTEMPTS} counts in, from the first wrong code. */
export const TWO_FACTOR_USER_WINDOW_MS = 60 * 60 * 1000;

/** What a privileged step-up was asked for. */
export type StepUpPurpose = "enroll" | "change" | "disable";

/** One pending login 2FA challenge. */
export interface PendingTwoFactorChallenge {
  readonly id: string;
  readonly userId: string;
  readonly method: TwoFactorMethod;
}

/** Sign-in response when 2FA must complete before session issue. */
export interface TwoFactorRequiredOut {
  readonly twoFactorRequired: true;
  readonly challengeId: string;
  readonly method: TwoFactorMethod;
  readonly userId: string;
  readonly devOtp?: string;
}

/**
 * Verification-store identifier for email OTP used as a second factor.
 *
 * @param userId - User id
 */
export function twoFactorEmailOtpIdentifier(userId: string): string {
  return `2fa:${userId}`;
}

/**
 * Verification-store identifier for the code that confirms an emailed method.
 *
 * @param userId - User id
 */
export function twoFactorConfirmIdentifier(userId: string): string {
  return `2fa-confirm:${userId}`;
}

const LOGIN = "2fa-login:";
const GRANT = "2fa-grant:";

function row(id: string, identifier: string, value: string, now: number, ttlMs: number) {
  const made: VerificationRow = {
    id,
    identifier,
    value,
    createdAt: now,
    expiresAt: now + ttlMs,
    consumedAt: null,
    attempts: 0,
  };
  return made;
}

/**
 * Replace the user's login challenge with a new locked one.
 *
 * @param store - Verification store
 * @param userId - User
 * @param method - Locked method
 * @param now - Clock
 * @returns The challenge id
 */
export async function issueChallenge(
  store: VerificationStore,
  userId: string,
  method: TwoFactorMethod,
  now: number,
): Promise<string> {
  const id = newId();
  await store.invalidate(`${LOGIN}${userId}`, now);
  await store.add(row(id, `${LOGIN}${userId}`, method, now, DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS));
  return id;
}

/**
 * A login challenge that can still be answered: unused, unexpired and not
 * replaced by a later sign-in.
 *
 * @param store - Verification store
 * @param challengeId - Challenge id
 * @param now - Clock
 */
export async function getChallenge(
  store: VerificationStore,
  challengeId: string,
  now: number,
): Promise<PendingTwoFactorChallenge | undefined> {
  const held = await store.find(challengeId, now);
  if (!held?.identifier.startsWith(LOGIN)) return undefined;
  if ((await store.findActive(held.identifier, now))?.id !== held.id) return undefined;
  return {
    id: held.id,
    userId: held.identifier.slice(LOGIN.length),
    method: held.value as TwoFactorMethod,
  };
}

/**
 * True when the user has an unanswered login challenge.
 *
 * @param store - Verification store
 * @param userId - User
 * @param now - Clock
 */
export async function hasActiveChallenge(
  store: VerificationStore,
  userId: string,
  now: number,
): Promise<boolean> {
  return (await store.findActive(`${LOGIN}${userId}`, now)) !== undefined;
}

/**
 * Record a short-lived step-up grant, replacing an earlier one.
 *
 * @param store - Verification store
 * @param userId - User
 * @param purpose - Intended privileged op
 * @param now - Clock
 */
export async function grantStepUp(
  store: VerificationStore,
  userId: string,
  purpose: StepUpPurpose,
  now: number,
): Promise<void> {
  await store.invalidate(`${GRANT}${userId}`, now);
  await store.add(row(newId(), `${GRANT}${userId}`, purpose, now, DEFAULT_STEP_UP_TTL_MS));
}

/**
 * The user's unused grant for one of `purposes`.
 *
 * @param store - Verification store
 * @param userId - User
 * @param purposes - Accepted purposes
 * @param now - Clock
 * @returns The grant id, to {@link VerificationStore.consume}
 */
export async function findStepUp(
  store: VerificationStore,
  userId: string,
  purposes: readonly StepUpPurpose[],
  now: number,
): Promise<string | undefined> {
  const held = await store.findActive(`${GRANT}${userId}`, now);
  return held && purposes.includes(held.value as StepUpPurpose) ? held.id : undefined;
}

/**
 * Use a step-up grant. One caller gets it.
 *
 * @param store - Verification store
 * @param userId - User
 * @param purposes - Accepted purposes
 * @param now - Clock
 */
export async function consumeStepUp(
  store: VerificationStore,
  userId: string,
  purposes: readonly StepUpPurpose[],
  now: number,
): Promise<boolean> {
  const id = await findStepUp(store, userId, purposes, now);
  return id !== undefined && (await store.consume(id, now));
}

/** Count one guess on a counter of the user that lasts `ttlMs`. */
async function countGuess(
  store: VerificationStore,
  id: string,
  max: number,
  ttlMs: number,
  now: number,
): Promise<boolean> {
  await store.renew(row(id, id, "", now, ttlMs));
  return (await store.attempt(id, max, now)) !== undefined;
}

const stepUpGuesses = (userId: string) => `2fa-step-up:${userId}`;
const loginGuesses = (userId: string) => `2fa-guess:${userId}`;

/**
 * Count one step-up guess of the user, on every instance.
 *
 * @param store - Verification store
 * @param userId - User
 * @param now - Clock
 * @returns False when the window has no guess left
 */
export function countStepUpGuess(
  store: VerificationStore,
  userId: string,
  now: number,
): Promise<boolean> {
  return countGuess(
    store,
    stepUpGuesses(userId),
    MAX_TWO_FACTOR_ATTEMPTS,
    DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS,
    now,
  );
}

/**
 * Forget the counted step-up guesses after a right code.
 *
 * @param store - Verification store
 * @param userId - User
 * @param now - Clock
 */
export async function clearStepUpGuesses(
  store: VerificationStore,
  userId: string,
  now: number,
): Promise<void> {
  await store.consume(stepUpGuesses(userId), now);
}

/**
 * Count one sign-in code of the user, across every challenge and instance: a new
 * challenge does not give new guesses.
 *
 * @param store - Verification store
 * @param userId - User
 * @param now - Clock
 * @returns False after {@link MAX_TWO_FACTOR_USER_ATTEMPTS} wrong ones in an hour
 */
export function countLoginGuess(
  store: VerificationStore,
  userId: string,
  now: number,
): Promise<boolean> {
  return countGuess(
    store,
    loginGuesses(userId),
    MAX_TWO_FACTOR_USER_ATTEMPTS,
    TWO_FACTOR_USER_WINDOW_MS,
    now,
  );
}

/**
 * Forget the counted sign-in guesses after a right code.
 *
 * @param store - Verification store
 * @param userId - User
 * @param now - Clock
 */
export async function clearLoginGuesses(
  store: VerificationStore,
  userId: string,
  now: number,
): Promise<void> {
  await store.consume(loginGuesses(userId), now);
}
