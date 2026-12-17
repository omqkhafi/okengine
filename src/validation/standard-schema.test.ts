import { describe, expect, test } from "bun:test";
import { type } from "arktype";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import * as v from "valibot";
import { z } from "zod";
import {
  fromTypeBox,
  isStandardSchema,
  validate,
  validateRequest,
  VALIDATION_ERROR_CODE,
} from "./standard-schema.ts";

describe("Standard Schema — four libraries", () => {
  test("Zod 4 validates and fails with typed ValidationError", async () => {
    const schema = z.object({
      flightId: z.string().min(1),
      seats: z.number().int().min(1),
    });
    expect(isStandardSchema(schema)).toBe(true);

    const ok = await validate(schema, { flightId: "SK1", seats: 2 });
    expect(ok).toEqual({
      ok: true,
      value: { flightId: "SK1", seats: 2 },
    });

    const bad = await validate(schema, { flightId: "", seats: 0 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.data).toBeNull();
      expect(bad.failure.error.code).toBe(VALIDATION_ERROR_CODE);
      expect(bad.failure.error.data.issues.length).toBeGreaterThan(0);
      expect(bad.failure.error.data.issues[0]?.message.length).toBeGreaterThan(0);
    }
  });

  test("Valibot works via ~standard", async () => {
    const schema = v.object({
      code: v.pipe(v.string(), v.minLength(2)),
    });
    expect(isStandardSchema(schema)).toBe(true);
    const ok = await validate(schema, { code: "sa" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value).toEqual({ code: "sa" });

    const bad = await validate(schema, { code: "x" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.error.code).toBe(VALIDATION_ERROR_CODE);
    }
  });

  test("ArkType works via ~standard", async () => {
    const schema = type({
      email: "string.email",
    });
    expect(isStandardSchema(schema)).toBe(true);
    const ok = await validate(schema, { email: "a@b.co" });
    expect(ok.ok).toBe(true);

    const bad = await validate(schema, { email: "nope" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.error.code).toBe(VALIDATION_ERROR_CODE);
    }
  });

  test("TypeBox works via fromTypeBox adapter", async () => {
    const schematic = Type.Object({
      seats: Type.Integer({ minimum: 1 }),
    });
    const schema = fromTypeBox<{ seats: number }>(schematic, Value);
    expect(isStandardSchema(schema)).toBe(true);

    const ok = await validate(schema, { seats: 3 });
    expect(ok).toEqual({ ok: true, value: { seats: 3 } });

    const bad = await validate(schema, { seats: 0 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.error.code).toBe(VALIDATION_ERROR_CODE);
      expect(bad.failure.error.data.issues.some((i) => i.path.includes("seats"))).toBe(true);
    }
  });

  test("non-schema values pass through without throwing", async () => {
    const result = await validate({ not: "a schema" }, { x: 1 });
    expect(result).toEqual({ ok: true, value: { x: 1 } });
    const empty = await validate(undefined, 42);
    expect(empty).toEqual({ ok: true, value: 42 });
  });
});

describe("validateRequest — transport slots", () => {
  const closed = (properties: string[]) => ({
    "~standard": {
      version: 1 as const,
      vendor: "closed",
      jsonSchema: {
        input: () => ({
          type: "object",
          properties: Object.fromEntries(properties.map((k) => [k, {}])),
          additionalProperties: false,
        }),
      },
      validate(value: unknown) {
        const keys = Object.keys(value as object).filter((k) => !properties.includes(k));
        return keys.length > 0
          ? { issues: keys.map((k) => ({ message: "unknown_key", path: [k] })) }
          : { value };
      },
    },
  });

  test("a closed contract does not see headers or cookie it does not list", async () => {
    const result = await validateRequest(closed(["title"]), {
      title: "a",
      headers: { a: "b" },
      cookie: { s: "1" },
    });
    expect(result).toEqual({ ok: true, value: { title: "a" } });
  });

  test("a closed contract that lists headers keeps them", async () => {
    const input = { title: "a", headers: { a: "b" } };
    expect(await validateRequest(closed(["title", "headers"]), input)).toEqual({
      ok: true,
      value: input,
    });
  });

  test("other unknown keys are still reported", async () => {
    const result = await validateRequest(closed(["title"]), { title: "a", bogus: 1, headers: {} });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.failure.error.data).toEqual({
      issues: [{ message: "unknown_key", path: ["bogus"] }],
    });
  });

  test("an open schema (Zod's default object) and a schema with no JSON Schema see the input as is", async () => {
    const seen: unknown[] = [];
    const plain = {
      "~standard": {
        version: 1 as const,
        vendor: "plain",
        validate(value: unknown) {
          seen.push(value);
          return { value };
        },
      },
    };
    const input = { title: "a", headers: { a: "b" } };
    await validateRequest(plain, input);
    expect(seen).toEqual([input]);
    const open = z.object({ title: z.string() });
    const parsed = await validateRequest(open, input);
    expect(parsed).toEqual({ ok: true, value: { title: "a" } });
    const wantsHeaders = z.object({ title: z.string(), headers: z.object({ a: z.string() }) });
    expect(await validateRequest(wantsHeaders, input)).toEqual({ ok: true, value: input });
  });

  test("no schema, and input without transport slots, pass straight through", async () => {
    expect(await validateRequest(undefined, { headers: 1 })).toEqual({
      ok: true,
      value: { headers: 1 },
    });
    expect(await validateRequest(closed(["title"]), { title: "a" })).toEqual({
      ok: true,
      value: { title: "a" },
    });
  });
});
