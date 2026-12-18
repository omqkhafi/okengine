import { on, flow, http, fail } from "okengine/http";

import { db, linksMutate, publicApiUrl, shapes } from "@/core";
import { isReservedCode, publicShortUrl, warmRedirectCache } from "./_shared";
import { Conflict } from "./shapes";
import { linkCreated } from "./signals";

/**
 * Create a short link (`POST /links`).
 *
 * 1. The insert shape checks `url` (http/https) and `code` (length, characters)
 * 2. A custom alias must not be reserved or taken (`Conflict`); without one the
 *    column default mints an 8-char `okid`
 * 3. Insert, cache the 302, emit `link-created`
 */
export const create = on(
  http
    .post({
      in: shapes.links.insert.pick("url", "code", "expiresAt"),
      out: shapes.links.row,
      errors: { Conflict },
    })
    .gate(linksMutate),
  flow({
    do: async (input, fx) => {
      const { links } = fx.store(db);

      if (input.code !== undefined) {
        const { code } = input;
        if (isReservedCode(code) || (await links.one({ where: { code } }))) {
          return fail("Conflict", { code });
        }
      }

      // `linksMutate` already verified the session.
      const row = await links.insert({ ...input, userId: fx.auth.userId! });

      await warmRedirectCache(fx, row.code, row.url, row.expiresAt);

      // Public origin is vault config — not a hardcoded host.
      const origin = await fx.vault.get(publicApiUrl);
      const shortUrl = publicShortUrl(origin.reveal(), row.code);
      await fx.emit(
        linkCreated,
        { id: row.id, code: row.code, url: row.url, shortUrl },
        { key: row.id },
      );
      return fx.json.create(row);
    },
  }),
);
