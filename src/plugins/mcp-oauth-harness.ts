/** An app with `mcpOauth` plugged and a client that speaks to it, for its suites. */

import { createDpopSigner } from "../auth/oauth-as/crypto.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { gate } from "../elements/gate.ts";
import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { http } from "../kernel/triggers.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { mcpOauth, mcpOauthConsentFlows } from "./mcp-oauth.ts";

export const ISSUER = "https://api.example.com";
export const RESOURCE = "https://api.example.com/mcp";
export const CLIENT_ID = "https://client.example.com/oauth.json";
export const REDIRECT = "https://client.example.com/callback";
export const SECRET = "mcp-oauth-suite-secret";

const CLIENT_DOC = {
  client_id: CLIENT_ID,
  client_name: "Test Agent",
  redirect_uris: [REDIRECT],
};

export interface HarnessOptions {
  /** Keep the grants in this database; in memory without it. */
  readonly conn?: SqlConnection;
  readonly secret?: string;
  readonly resource?: string;
  readonly now?: () => number;
  /** More of the app: its SQL store, and how it boots. */
  readonly stores?: Parameters<typeof oke>[0]["stores"];
  readonly emailAndPassword?: boolean;
  readonly plugins?: ReadonlyArray<Parameters<ReturnType<typeof oke>["plug"]>[0]>;
  readonly env?: "test" | "dev";
  readonly config?: NonNullable<Parameters<ReturnType<typeof oke>["boot"]>[0]>["config"];
  /** The client metadata loader. */
  readonly fetchDoc?: (url: string) => Promise<unknown>;
  /** Who is signed in at the browser. */
  readonly user?: () => string | undefined;
}

/** Boot one instance: the plugin, `gate.auth`, and a `/mcp` route behind it. */
export async function instance(options: HarnessOptions = {}) {
  const resource = options.resource ?? RESOURCE;
  const secret = options.secret ?? SECRET;
  const now = options.now ?? (() => Date.now());
  const user = options.user ?? (() => "user-1");
  resetBindings();
  resetFlowSeq();
  const member = gate.policy("member", ({ auth }) => !!auth.verified);
  on(
    http.get("/mcp").gate(member),
    flow("mcp.call", { do: (_input, fx) => ({ id: fx.identity.id }) }),
  );
  const plugin = mcpOauth({
    issuer: ISSUER,
    resource,
    now,
    userFromRequest: async () => user(),
    fetchDoc: options.fetchDoc ?? (async () => CLIENT_DOC),
  });
  const env = options.env ?? "test";
  let app = oke({
    name: `mcp-oauth-${crypto.randomUUID()}`,
    env,
    startScheduler: false,
    ...(options.stores ? { stores: options.stores } : {}),
    gate: {
      auth: {
        secret,
        scopes: () => ["mcp:tools", "profile"],
        now,
        ...(options.emailAndPassword
          ? { emailAndPassword: { enabled: true } }
          : { http: false as const }),
      },
      policies: [member],
    },
  }).plug(plugin);
  for (const extra of options.plugins ?? []) app = app.plug(extra);
  await app.boot({
    env,
    gates: [member],
    startScheduler: false,
    ...(options.config ? { config: options.config, docker: false } : {}),
  });
  if (options.conn) await plugin.oauthResource!.bind({ conn: options.conn, secret });
  const flows = mcpOauthConsentFlows(plugin);
  return { app, plugin, flows, resource, now, user };
}

export type Instance = Awaited<ReturnType<typeof instance>>;

export async function pkce() {
  const verifier = `v-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

/** GET /oauth/authorize, as the browser does. */
export function authorize(
  at: Instance,
  challenge: string,
  over: Record<string, string> = {},
  origin = ISSUER,
) {
  const url = new URL("/oauth/authorize", origin);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    resource: at.resource,
    scope: "mcp:tools",
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...over,
  }).toString();
  return at.app.fetch(new Request(url.href));
}

/** An authorization code, approving the consent if it is asked for. */
export async function grant(at: Instance) {
  const { verifier, challenge } = await pkce();
  const response = await authorize(at, challenge);
  let location = new URL(response.headers.get("location")!);
  const pendingId = location.searchParams.get("consent");
  if (pendingId !== null) {
    const approved = await at.flows.approve({ pendingId, userId: at.user()! });
    location = new URL(approved.redirectTo);
  }
  return { code: location.searchParams.get("code")!, verifier };
}

export type Client = Awaited<ReturnType<typeof client>>;

/** One MCP client, with its DPoP key. */
export async function client() {
  const signer = await createDpopSigner();

  async function token(at: Instance, form: Record<string, string>) {
    const proof = await signer.prove({
      htm: "POST",
      htu: `${ISSUER}/oauth/token`,
      now: at.now(),
    });
    const response = await at.app.fetch(
      new Request(`${ISSUER}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: proof },
        body: new URLSearchParams(form),
      }),
    );
    const body = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      error?: string;
    };
    return {
      status: response.status,
      error: body.error,
      access: body.access_token ?? "",
      refresh: body.refresh_token ?? "",
    };
  }

  const exchange = (
    at: Instance,
    held: { code: string; verifier: string },
    over: Record<string, string> = {},
  ) =>
    token(at, {
      grant_type: "authorization_code",
      code: held.code,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      code_verifier: held.verifier,
      resource: at.resource,
      ...over,
    });

  const refresh = (at: Instance, refreshToken: string) =>
    token(at, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      resource: at.resource,
    });

  /** Call the protected route; `url` is what the app sees, `htu` what the client signed. */
  async function call(at: Instance, access: string, url = RESOURCE, htu = url) {
    const proof = await signer.prove({ htm: "GET", htu, now: at.now(), accessToken: access });
    const response = await at.app.fetch(
      new Request(url, { headers: { authorization: `Bearer ${access}`, dpop: proof } }),
    );
    await response.arrayBuffer();
    return response.status;
  }

  /** Authorize and exchange: a fresh token pair. */
  async function signIn(at: Instance) {
    const tokens = await exchange(at, await grant(at));
    if (tokens.status !== 200) throw new Error(`sign-in failed: ${tokens.error}`);
    return tokens;
  }

  return { signer, token, exchange, refresh, call, signIn };
}

/** The published signing keys. */
export async function jwks(at: Instance) {
  const response = await at.app.fetch(new Request(`${ISSUER}/oauth/jwks`));
  const body = (await response.json()) as { keys?: Array<{ kid: string; d?: string }> };
  return { status: response.status, keys: body.keys ?? [] };
}
