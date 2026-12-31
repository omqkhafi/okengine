/**
 * Keel's people: what each workspace role may do.
 *
 * `gate.auth.scopes` reads it, and `oke db seed` (dev) gives the featured members a user
 * each. A user's id is their email, as Keel's rows name who did what.
 */

import { FEATURED_MEMBERS } from "@/db/seed/featured";

const ALL = [
  "member",
  "tasks:write",
  "comments:write",
  "file_objects:write",
  "projects:write",
  "members:write",
  "webhooks:create",
] as const;

/** Workspace role to scopes, owner → guest. */
export const ROLE_SCOPES: Readonly<Record<string, readonly string[]>> = {
  owner: ALL,
  admin: ALL,
  project_manager: [
    "member",
    "tasks:write",
    "comments:write",
    "file_objects:write",
    "projects:write",
  ],
  lead: ["member", "tasks:write", "comments:write", "projects:write"],
  developer: ["member", "tasks:write", "comments:write", "file_objects:write"],
  contributor: ["member", "tasks:write", "comments:write"],
  member: ["member"],
  commenter: ["member", "comments:write"],
  guest: [],
};

/**
 * The scopes of a signed-in user.
 *
 * @param userId - The user's id, which is their email
 */
export function scopesOf(userId: string): readonly string[] {
  const role = FEATURED_MEMBERS.find((person) => person.email === userId)?.role;
  return role ? (ROLE_SCOPES[role] ?? []) : [];
}
