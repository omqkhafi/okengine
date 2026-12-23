import { describe, expect, test } from "bun:test";
import * as okmodel from "okmodel/ids";

import { okid, uuidv4, uuidv7 } from "okengine/okid";
import { mintInstanceId } from "./instance-id.ts";
import { newId } from "./new-id.ts";

const OKID = /^[0-9A-Za-z_-]{21}$/;

describe("okengine/okid", () => {
  test("is okmodel/ids, not a copy", () => {
    expect(okid).toBe(okmodel.okid);
    expect(uuidv4).toBe(okmodel.uuidv4);
    expect(uuidv7).toBe(okmodel.uuidv7);
  });

  test("the engine mints a distinct 21-character OKID per call", () => {
    const ids = new Set(Array.from({ length: 1_000 }, newId));
    expect(ids.size).toBe(1_000);
    for (const id of ids) expect(id).toMatch(OKID);
  });

  test("a process instance id keeps its prefix", () => {
    expect(mintInstanceId()).toMatch(/^inst-[0-9A-Za-z_-]{21}$/);
  });
});
