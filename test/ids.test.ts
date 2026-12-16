import { describe, expect, test } from "bun:test";
import { adhocRole, formatInstanceId, parseInstanceId, ulid } from "../src/core/ids.ts";

describe("ulid", () => {
  test("is 26 Crockford characters", () => {
    expect(ulid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
  test("sorts by time", () => {
    const a = ulid(1_000);
    const b = ulid(2_000);
    expect(a < b).toBe(true);
  });
  test("is unique", () => {
    const set = new Set(Array.from({ length: 1000 }, () => ulid(5)));
    expect(set.size).toBe(1000);
  });
});

describe("instance ids", () => {
  test("parse and format round-trip", () => {
    expect(parseInstanceId("backend@acme-app")).toEqual({ role: "backend", project: "acme-app", n: 1 });
    expect(parseInstanceId("backend@acme-app#2")).toEqual({ role: "backend", project: "acme-app", n: 2 });
    expect(formatInstanceId({ role: "backend", project: "acme-app", n: 1 })).toBe("backend@acme-app");
    expect(formatInstanceId({ role: "backend", project: "acme-app", n: 3 })).toBe("backend@acme-app#3");
  });
  test("reject bad ids", () => {
    for (const bad of ["backend", "Backend@x", "a@b#0", "a@b#x", "@b", "a@"]) expect(parseInstanceId(bad)).toBeNull();
  });
  test("adhoc role names are valid role names", () => {
    const role = adhocRole("claude", "1f2e-3D4c-99");
    expect(role).toBe("adhoc-claude-1f2e3d4c");
    expect(parseInstanceId(`${role}@proj`)).not.toBeNull();
  });
});

describe("ulid monotonic", () => {
  test("ids made in one millisecond sort in creation order", () => {
    const ids = Array.from({ length: 200 }, () => ulid(1_800_000_000_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
