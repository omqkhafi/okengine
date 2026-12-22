/**
 * Cookie mirroring of auth tokens when `gate.auth.cookies.enabled`.
 *
 * @module
 */

import type { ResolvedGateConfig } from "../../elements/gate/config.ts";
import type { HookMap } from "../hooks.ts";

/**
 * Append the `afterHandle` hook that mirrors tokens into Set-Cookie.
 *
 * @param gateConfig - Resolved gate config
 * @param appHooks - App-level hook map
 */
export function mirrorAuthCookies(gateConfig: ResolvedGateConfig, appHooks: HookMap): void {
  // Phase 1a: mirror tokens into Set-Cookie when gate.auth.cookies.enabled.
  if (gateConfig.auth?.cookies.enabled) {
    const cookieCfg = gateConfig.auth.cookies;
    const basePath = gateConfig.auth.basePath;
    const list = appHooks.afterHandle ?? (appHooks.afterHandle = []);
    list.push(async (ctx) => {
      const res = ctx.response;
      if (!(res instanceof Response) || !ctx.request) return;
      const url = new URL(ctx.request.url);
      const path = url.pathname;
      const underAuth = path === basePath || path.startsWith(`${basePath}/`);
      const isRevoke = path === `${basePath}/revoke` || path.endsWith("/revoke");
      const isIssue = underAuth && !isRevoke;
      if (!isIssue && !isRevoke) return;
      const { buildAuthSetCookies, clearAuthSetCookies } = await import("../../auth/cookies.ts");
      const { ACCESS_TTL_MS, REFRESH_TTL_MS } = await import("../../auth/sessions.ts");
      if (isRevoke || res.status >= 400) {
        if (isRevoke) {
          const headers = new Headers(res.headers);
          for (const c of clearAuthSetCookies(cookieCfg)) headers.append("Set-Cookie", c);
          ctx.response = new Response(res.body, { status: res.status, headers });
        }
        return;
      }
      try {
        const body = (await res.clone().json()) as {
          data?: { accessToken?: string; refreshToken?: string };
        };
        if (!body.data?.accessToken || !body.data?.refreshToken) return;
        const headers = new Headers(res.headers);
        const accessTtl = gateConfig.auth!.session.accessTtlMs ?? ACCESS_TTL_MS;
        const refreshTtl = gateConfig.auth!.session.refreshTtlMs ?? REFRESH_TTL_MS;
        for (const c of buildAuthSetCookies(
          cookieCfg,
          { accessToken: body.data.accessToken, refreshToken: body.data.refreshToken },
          { access: Math.floor(accessTtl / 1000), refresh: Math.floor(refreshTtl / 1000) },
        )) {
          headers.append("Set-Cookie", c);
        }
        ctx.response = new Response(res.body, { status: res.status, headers });
      } catch {
        /* ignore non-JSON */
      }
    });
  }
}
