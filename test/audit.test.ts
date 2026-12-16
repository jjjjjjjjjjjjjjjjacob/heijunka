import { afterEach, beforeEach, expect, test } from "bun:test";
import { audit, readAudit } from "../src/core/audit.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

test("audit appends JSONL records in order", () => {
  audit("tester", "message.send", { message: "m1" }, { body: "hi" }, home.env);
  audit("tester", "lock.acquire", { instance: "x@p" }, undefined, home.env);
  const records = readAudit({ env: home.env });
  expect(records.map((r) => r.action)).toEqual(["message.send", "lock.acquire"]);
  expect(records[0]!.refs).toEqual({ message: "m1" });
  expect(records[1]!.data).toBeUndefined();
});
