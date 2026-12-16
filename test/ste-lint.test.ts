import { describe, expect, test } from "bun:test";
import { lintSte, proseOnly, sentences } from "../src/core/ste-lint.ts";

const rules = (text: string) => lintSte(text).map((f) => f.rule);

describe("ste lint", () => {
  test("compliant text has no findings", () => {
    expect(rules("The answer is 5.")).toEqual([]);
    expect(rules("Run the tests. Send the log to the reviewer.")).toEqual([]);
    expect(rules("The build failed at step 3. The linker cannot find libfoo.")).toEqual([]);
  });

  test("long sentences and long instructions", () => {
    const long = Array.from({ length: 27 }, (_, i) => `word${i}`).join(" ");
    expect(rules(`${long}.`)).toContain("sentence-length");
    const instruction = `Run ${Array.from({ length: 21 }, (_, i) => `step${i}`).join(" ")}.`;
    expect(rules(instruction)).toContain("instruction-length");
  });

  test("passive voice and perfect tense", () => {
    expect(rules("The file was deleted.")).toContain("passive-voice");
    expect(rules("The config is not written.")).toContain("passive-voice");
    expect(rules("We have received the report.")).toContain("perfect-tense");
  });

  test("stacked hedges", () => {
    expect(rules("An error may have occurred which could be caused by the cache.")).toContain("stacked-hedges");
    expect(rules("The client version is probably out of date.")).not.toContain("stacked-hedges");
  });

  test("synonym rotation across a message", () => {
    expect(rules("Check the build. Then verify the tests.")).toContain("synonym-rotation");
    expect(rules("Check the build. Then check the tests.")).not.toContain("synonym-rotation");
  });

  test("code, quotes, paths and urls are exempt", () => {
    const text = [
      "Run the command below.",
      "```",
      "the file was deleted and we have verified and checked and confirmed it may possibly be lost",
      "```",
      "> The file was deleted by someone.",
      "See `it was removed` at /var/log/was/deleted.log and https://example.com/was-deleted.",
    ].join("\n");
    expect(rules(text)).toEqual([]);
    expect(proseOnly("a `b` c")).toBe("a CODE c");
  });

  test("list items are separate sentences", () => {
    expect(sentences("- one item\n- two item\n3. three item")).toEqual(["one item", "two item", "three item"]);
  });
});
