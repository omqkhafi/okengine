import { describe, expect, test } from "bun:test";
import type { AccessKeyRow } from "@/client.ts";
import { accessKeyChange } from "./key-change.ts";

const key = {
  name: "ci",
  scopes: ["notes:read", "notes:write"],
  rateLimit: { max: 5, per: "1m" },
  ipAllowlist: [],
} as unknown as AccessKeyRow;

describe("accessKeyChange", () => {
  test("an untouched form sends nothing", () => {
    expect(
      accessKeyChange(key, {
        name: "ci",
        scopes: ["notes:write", "notes:read"],
        rateLimit: { max: 5, per: "1m" },
        ipAllowlist: [],
      }),
    ).toEqual({});
  });

  test("only what changed is sent", () => {
    expect(accessKeyChange(key, { name: "deploy", scopes: key.scopes, rateLimit: null })).toEqual({
      name: "deploy",
      rateLimit: null,
    });
    expect(accessKeyChange(key, { scopes: ["notes:read"], expiresAt: null })).toEqual({
      scopes: ["notes:read"],
      expiresAt: null,
    });
  });
});
