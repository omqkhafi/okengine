/** A consent the plugged `mcpOauth` parks is the one `mcpOauthConsentFlows` sees. */

import { beforeEach, describe, expect, test } from "bun:test";

import { oke } from "../kernel/app.ts";
import { resetBindings } from "../kernel/on.ts";
import { resetFlowSeq } from "../kernel/flow.ts";
import { mcpOauth, mcpOauthConsentFlows } from "./mcp-oauth.ts";

const RESOURCE = "https://api.example.com/mcp";
const CLIENT_ID = "https://client.example.com/oauth.json";
const REDIRECT = "https://client.example.com/callback";

function server() {
  return mcpOauth({
    issuer: "https://api.example.com",
    resource: RESOURCE,
    userFromRequest: async () => "user-1",
    fetchDoc: async () => ({
      client_id: CLIENT_ID,
      client_name: "Test Agent",
      redirect_uris: [REDIRECT],
    }),
  });
}

/** GET /oauth/authorize through the app, and the pending consent id it redirects with. */
async function startConsent(app: { fetch(request: Request): Promise<Response> }) {
  const url = new URL("http://localhost/oauth/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
    scope: "mcp:tools",
    state: "s1",
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
  }).toString();
  const response = await app.fetch(new Request(url.href));
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location")!);
  expect(location.pathname).toBe("/oauth/consent");
  return location.searchParams.get("consent")!;
}

describe("mcpOauth consent flows", () => {
  beforeEach(() => {
    resetBindings();
    resetFlowSeq();
  });

  test("view and approve a consent the plugin parked", async () => {
    const plugin = server();
    const app = oke({ name: "consent" }).plug(plugin);
    const flows = mcpOauthConsentFlows(plugin);
    const pendingId = await startConsent(app);

    expect(await flows.view({ pendingId, userId: "user-1" })).toEqual({
      clientId: CLIENT_ID,
      clientName: "Test Agent",
      scope: ["mcp:tools"],
      resource: RESOURCE,
    });
    const approved = await flows.approve({ pendingId, userId: "user-1" });
    expect(new URL(approved.redirectTo).searchParams.get("code")).toBeTruthy();
    await expect(flows.view({ pendingId, userId: "user-1" })).rejects.toThrow("unknown or expired");
  });

  test("deny one, and another user cannot approve it", async () => {
    const plugin = server();
    const app = oke({ name: "consent" }).plug(plugin);
    const flows = mcpOauthConsentFlows(plugin);
    const pendingId = await startConsent(app);

    await expect(flows.approve({ pendingId, userId: "user-2" })).rejects.toThrow("mismatch");
    const denied = await flows.deny({ pendingId, userId: "user-1" });
    expect(new URL(denied.redirectTo).searchParams.get("error")).toBe("access_denied");
  });
});
