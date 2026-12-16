import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, explain, listRoles, loadPolicy, loadRole, mergeLayers } from "../src/core/config.ts";
import type { Project } from "../src/core/paths.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let project: Project;

beforeEach(() => {
  home = tempHome();
  const root = join(home.dir, "repo");
  project = { key: "repo-00000000", slug: "repo", root, dir: join(root, ".agents", "heijunka") };
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  mkdirSync(project.dir, { recursive: true });
});
afterEach(() => home.cleanup());

const write = (file: string, text: string) => writeFileSync(file, text);

const REVIEWER = `
name: reviewer
job: Verify one change against its completion condition.
anti_jobs: [write fixes]
sandbox: read-only
isolation: in-place
profiles:
  - { harness: claude, model: opus, effort: [medium, xhigh] }
skills: { primary: [code-review] }
consumers: [orchestrator]
`;

describe("mergeLayers", () => {
  test("later layers win, objects merge deeply, arrays replace", () => {
    const merged = mergeLayers([
      { source: "a", value: { x: { y: 1, z: 2 }, list: [1, 2] } },
      { source: "b", value: { x: { y: 9 }, list: [3] } },
    ]);
    expect(merged.value).toEqual({ x: { y: 9, z: 2 }, list: [3] });
    expect(merged.sources).toEqual({ "x.y": "b", "x.z": "a", list: "b" });
  });
  test("a scalar replacing an object drops the object's sources", () => {
    const merged = mergeLayers([
      { source: "a", value: { x: { y: 1 } } },
      { source: "b", value: { x: 5 } },
    ]);
    expect(merged.sources).toEqual({ x: "b" });
  });
});

describe("loadPolicy", () => {
  test("defaults alone are valid", () => {
    const policy = loadPolicy({ env: home.env, project });
    expect(policy.value.models.default).toEqual({ harness: "claude", model: "opus", effort: "high" });
    expect(policy.value.models.fable).toBe("explicit_only");
    expect(policy.value.isolation.worktree_root).toBe(join(home.dir, "state", "worktrees"));
  });

  test("precedence: defaults < global < project < cli", () => {
    write(join(home.dir, "config", "policy.yaml"), "limits: { max_hops: 20, max_depth: 5 }\nmessaging: { ste: block }\n");
    write(join(project.dir, "heijunka.yaml"), "policy:\n  limits: { max_hops: 8 }\n");
    const policy = loadPolicy({ env: home.env, project, overrides: { messaging: { ste: "off" } } });
    expect(policy.value.limits.max_hops).toBe(8);
    expect(policy.value.limits.max_depth).toBe(5);
    expect(policy.value.messaging.ste).toBe("off");
    expect(policy.sources["limits.max_hops"]).toBe(join(project.dir, "heijunka.yaml"));
    expect(policy.sources["limits.max_depth"]).toBe(join(home.dir, "config", "policy.yaml"));
    expect(policy.sources["messaging.ste"]).toBe("cli");
    expect(policy.sources["limits.concurrency.global"]).toBe("defaults");
  });

  test("invalid values name the layer that set them", () => {
    write(join(home.dir, "config", "policy.yaml"), "models: { default: { effort: extreme } }\n");
    try {
      loadPolicy({ env: home.env, project });
      throw new Error("expected ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issue = (error as ConfigError).issues[0]!;
      expect(issue.path).toBe("models.default.effort");
      expect(issue.source).toBe(join(home.dir, "config", "policy.yaml"));
    }
  });

  test("explain lists every leaf with its source", () => {
    const lines = explain(loadPolicy({ env: home.env, project }));
    expect(lines).toContain('limits.max_hops = 12  [defaults]');
  });
});

describe("loadRole", () => {
  test("global role plus project override", () => {
    write(join(home.dir, "config", "roles", "reviewer.yaml"), REVIEWER);
    write(
      join(project.dir, "heijunka.yaml"),
      "roles:\n  reviewer:\n    profiles:\n      - { harness: codex, model: astra, effort: xhigh }\n",
    );
    const role = loadRole("reviewer", { env: home.env, project });
    expect(role.value.profiles).toEqual([{ harness: "codex", model: "astra", effort: "xhigh" }]);
    expect(role.value.skills.primary).toEqual(["code-review"]);
    expect(role.value.mode).toBe("ephemeral");
    expect(role.sources["profiles"]).toBe(`${join(project.dir, "heijunka.yaml")}#roles.reviewer`);
  });

  test("a project can define a role of its own", () => {
    write(join(project.dir, "heijunka.yaml"), `roles:\n  scout:\n${REVIEWER.replace("name: reviewer", "name: scout").replace(/^/gm, "    ")}`);
    expect(listRoles({ env: home.env, project })).toEqual(["scout"]);
    expect(loadRole("scout", { env: home.env, project }).value.name).toBe("scout");
  });

  test("missing role is a ConfigError", () => {
    expect(() => loadRole("nobody", { env: home.env, project })).toThrow(ConfigError);
  });

  test("missing required fields fail validation", () => {
    write(join(home.dir, "config", "roles", "broken.yaml"), "name: broken\nsandbox: read-only\n");
    expect(() => loadRole("broken", { env: home.env, project })).toThrow(/job/);
  });
});
