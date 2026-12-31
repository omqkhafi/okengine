/**
 * Where passkeys live: memory without a SQL store, `oke_passkeys` with one. A
 * credential id is registered once and its counter only goes up, on every
 * instance.
 */

/** Stored passkey credential. */
export interface PasskeyCredential {
  readonly credentialId: string;
  readonly userId: string;
  /** Base64url SPKI public key (ECDSA P-256). */
  readonly publicKey: string;
  readonly counter: number;
  readonly createdAt: number;
}

/** Passkeys by credential id. */
export interface PasskeyStore {
  find(credentialId: string): Promise<PasskeyCredential | undefined>;
  /** @returns False when the credential id is already registered */
  add(credential: PasskeyCredential): Promise<boolean>;
  /**
   * Move the sign counter up, atomically. A counter that stays at 0 (synced
   * passkeys) is accepted while the stored one is 0.
   *
   * @returns False when the counter would not go up, or the passkey is gone
   */
  advance(credentialId: string, counter: number): Promise<boolean>;
  remove(credentialId: string): Promise<void>;
  /** Forget every passkey of a user. */
  removeUser(userId: string): Promise<void>;
}

/**
 * Create an empty in-memory passkey store (tests, apps with no SQL store).
 */
export function createPasskeyStore(): PasskeyStore {
  const rows = new Map<string, PasskeyCredential>();
  return {
    async find(credentialId) {
      return rows.get(credentialId);
    },
    async add(credential) {
      if (rows.has(credential.credentialId)) return false;
      rows.set(credential.credentialId, { ...credential });
      return true;
    },
    async advance(credentialId, counter) {
      const row = rows.get(credentialId);
      if (!row || !(counter > row.counter || (row.counter === 0 && counter === 0))) return false;
      rows.set(credentialId, { ...row, counter });
      return true;
    },
    async remove(credentialId) {
      rows.delete(credentialId);
    },
    async removeUser(userId) {
      for (const [id, row] of rows) if (row.userId === userId) rows.delete(id);
    },
  };
}
