/** The client metadata fetch: public addresses only, no redirects, bounded. */

import { describe, expect, test } from "bun:test";

import { fetchClientDocument, type ClientDocumentNet } from "./cimd.ts";

const URL_ = "https://client.example.com/oauth.json";
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

function net(respond: () => Response, addresses = PUBLIC) {
  const calls: Array<{ url: string; init: BunFetchRequestInit }> = [];
  const seam: ClientDocumentNet = {
    lookup: async () => addresses,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond();
    },
  };
  return { seam, calls };
}

describe("fetchClientDocument", () => {
  test.each([
    "127.0.0.1",
    "10.0.0.5",
    "172.16.9.9",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[fd00::1]",
    "[::ffff:127.0.0.1]",
    "[64:ff9b::a9fe:a9fe]",
  ])("refuses the address %s without connecting", async (host) => {
    const { seam, calls } = net(() => Response.json({}));
    await expect(fetchClientDocument(`https://${host}/latest`, seam)).rejects.toThrow(
      "not a public address",
    );
    expect(calls).toEqual([]);
  });

  test("refuses a name with any address that is not public", async () => {
    const { seam, calls } = net(
      () => Response.json({}),
      [...PUBLIC, { address: "127.0.0.1", family: 4 }],
    );
    await expect(fetchClientDocument(URL_, seam)).rejects.toThrow("not a public address");
    expect(calls).toEqual([]);
  });

  test("refuses localhost by the system resolver", async () => {
    await expect(fetchClientDocument("https://localhost/x")).rejects.toThrow(
      "not a public address",
    );
  });

  test("connects to the address it checked, naming the host, without redirects", async () => {
    const { seam, calls } = net(() => Response.json({ client_id: URL_ }));
    await expect(fetchClientDocument(URL_, seam)).resolves.toEqual({ client_id: URL_ });
    expect(calls[0]!.url).toBe("https://93.184.216.34/oauth.json");
    expect(calls[0]!.init).toMatchObject({
      headers: { host: "client.example.com" },
      tls: { serverName: "client.example.com" },
      redirect: "manual",
    });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a redirect is not followed", async () => {
    const { seam } = net(() => Response.redirect("https://169.254.169.254/latest", 302));
    await expect(fetchClientDocument(URL_, seam)).rejects.toThrow("302");
  });

  test("a document over 64 KB is refused", async () => {
    const { seam } = net(() => new Response(`"${"x".repeat(70_000)}"`));
    await expect(fetchClientDocument(URL_, seam)).rejects.toThrow("too large");
  });
});
