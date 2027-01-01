/**
 * The two messages between `oke dev` and its `bun --hot` app child.
 *
 * On a soft reload the child asks before it boots the new code, so the parent
 * can push a changed schema first.
 */

/** Child → parent: new code is loaded and about to boot. */
export const DEV_BEFORE_BOOT = "oke:dev:before-boot";

/** Parent → child: the database is ready, boot. */
export const DEV_BOOT = "oke:dev:boot";
