/**
 * Pending 2FA challenges and step-up grants on the verification store.
 */

import { describe, expect, test } from "bun:test";
import {
  clearLoginGuesses,
  consumeStepUp,
  countLoginGuess,
  countStepUpGuess,
  getChallenge,
  grantStepUp,
  hasActiveChallenge,
  issueChallenge,
  twoFactorEmailOtpIdentifier,
} from "./two-factor-challenge.ts";
import { createVerificationStore } from "./verification.ts";

describe("two-factor challenges", () => {
  test("a new sign-in locks the method and replaces the earlier challenge", async () => {
    const store = createVerificationStore();
    const first = await issueChallenge(store, "u1", "email_otp", 1_000);
    expect(await hasActiveChallenge(store, "u1", 1_000)).toBe(true);
    const second = await issueChallenge(store, "u1", "totp", 2_000);
    expect(await getChallenge(store, first, 2_000)).toBeUndefined();
    expect(await getChallenge(store, second, 2_000)).toEqual({
      id: second,
      userId: "u1",
      method: "totp",
    });
  });

  test("a challenge ends after 10 minutes or once used", async () => {
    const store = createVerificationStore();
    const id = await issueChallenge(store, "u1", "totp", 1_000);
    expect(await getChallenge(store, id, 1_000 + 600_000)).toBeUndefined();
    await store.consume(id, 1_500);
    expect(await hasActiveChallenge(store, "u1", 1_500)).toBe(false);
  });

  test("a step-up grant is used once and only for its purpose", async () => {
    const store = createVerificationStore();
    await grantStepUp(store, "u1", "change", 1_000);
    expect(await consumeStepUp(store, "u1", ["enroll"], 1_100)).toBe(false);
    expect(await consumeStepUp(store, "u1", ["change", "enroll"], 1_100)).toBe(true);
    expect(await consumeStepUp(store, "u1", ["change"], 1_200)).toBe(false);
  });

  test("step-up guesses: five per window", async () => {
    const store = createVerificationStore();
    for (let i = 0; i < 5; i++) expect(await countStepUpGuess(store, "u1", 1_000 + i)).toBe(true);
    expect(await countStepUpGuess(store, "u1", 2_000)).toBe(false);
    expect(await countStepUpGuess(store, "u1", 1_000 + 600_000)).toBe(true);
  });

  test("sign-in guesses: twenty per hour, cleared by a right code", async () => {
    const store = createVerificationStore();
    for (let i = 0; i < 20; i++) expect(await countLoginGuess(store, "u1", 1_000 + i)).toBe(true);
    expect(await countLoginGuess(store, "u1", 1_000 + 3_599_999)).toBe(false);
    expect(await countLoginGuess(store, "u2", 2_000)).toBe(true);
    expect(await countLoginGuess(store, "u1", 1_000 + 3_600_000)).toBe(true);
    await clearLoginGuesses(store, "u1", 1_000 + 3_600_001);
    expect(await countLoginGuess(store, "u1", 1_000 + 3_600_002)).toBe(true);
  });

  test("twoFactorEmailOtpIdentifier namespaces by user", () => {
    expect(twoFactorEmailOtpIdentifier("abc")).toBe("2fa:abc");
  });
});
