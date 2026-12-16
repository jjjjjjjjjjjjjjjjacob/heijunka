import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_ROLE_NAMES } from "../src/assets.ts";
import { loadRole } from "../src/core/config.ts";
import type { Project } from "../src/core/paths.ts";
import { launchProfile } from "../src/core/profile.ts";
import { DEFAULT_POLICY } from "../src/core/defaults.ts";
import {
  decideProposal,
  forgetMemory,
  listMemory,
  listProposals,
  MemoryError,
  promoteMemory,
  readMemory,
  writeMemory,
} from "../src/memory/memory.ts";
import { buildSystemPrompt, capMemoryIndex, MAX_MEMORY_INDEX_BYTES, memoryLayers } from "../src/runner/prompt.ts";
import { approveRole, installStarterRoles, newRole, removeRole, RoleError, setRole } from "../src/roles/roles.ts";
import { scaffoldProject, writePolicyChanges } from "../src/cli/init.ts";
import { openDb } from "../src/store/db.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
let market: Project;
let other: Project;

const proj = (slug: string): Project => {
  const root = join(home.dir, slug);
  mkdirSync(root, { recursive: true });
  return { key: `${slug}-0000abcd`, slug, root, dir: join(root, ".agents", "heijunka") };
};

beforeEach(() => {
  home = tempHome();
  market = proj("acme-app");
  other = proj("other");
});
afterEach(() => home.cleanup());

describe("starter roles", () => {
  test("every starter role installs, validates, and keep existing files on a second install", () => {
    const first = installStarterRoles(STARTER_ROLE_NAMES, { env: home.env });
    expect(first.map((r) => r.action)).toEqual(Array(STARTER_ROLE_NAMES.length).fill("installed"));
    for (const name of STARTER_ROLE_NAMES) {
      const role = loadRole(name, { env: home.env }).value;
      expect(role.job.length).toBeGreaterThan(10);
      expect(role.anti_jobs.length).toBeGreaterThan(0);
      expect(role.consumers.length).toBeGreaterThan(0);
      // Fable never appears in a starter role.
      expect(role.profiles.every((p) => p.model !== "fable")).toBe(true);
    }
    expect(loadRole("operator", { env: home.env }).value.profiles[0]!.harness).toBe("codex");
    expect(loadRole("orchestrator", { env: home.env }).value.profiles[0]).toMatchObject({ model: "opus", effort: "high" });
    const scout = loadRole("scout", { env: home.env }).value;
    expect(scout).toMatchObject({ sandbox: "read-only", isolation: "in-place", consumers: ["orchestrator"] });
    expect(scout.profiles[0]).toMatchObject({ harness: "claude", model: "opus", effort: "medium" });
    expect(installStarterRoles(STARTER_ROLE_NAMES, { env: home.env }).every((r) => r.action === "kept")).toBe(true);
  });
});

describe("role edits", () => {
  test("role set --project changes the next launch profile for that project only", () => {
    installStarterRoles(["reviewer"], { env: home.env });
    const before = launchProfile(loadRole("reviewer", { project: market, env: home.env }).value, DEFAULT_POLICY);
    expect(before).toMatchObject({ harness: "claude", model: "claude-opus-5-5" });
    setRole("reviewer", { model: "astra", harness: "codex" }, { project: market, env: home.env });
    const after = launchProfile(loadRole("reviewer", { project: market, env: home.env }).value, DEFAULT_POLICY);
    expect(after).toMatchObject({ harness: "codex", model: "gpt-6-astra" });
    // The second profile survives, and other projects keep the global role.
    expect(loadRole("reviewer", { project: market, env: home.env }).value.profiles).toHaveLength(2);
    expect(launchProfile(loadRole("reviewer", { project: other, env: home.env }).value, DEFAULT_POLICY).harness).toBe("claude");
    removeRole("reviewer", { project: market, env: home.env });
    expect(loadRole("reviewer", { project: market, env: home.env }).value.profiles[0]!.harness).toBe("claude");
  });

  test("global set keeps comments, validates, and reverts a bad edit", () => {
    installStarterRoles(["backend"], { env: home.env });
    setRole("backend", { effort: "low-high", primary: "convex, convex-migrations", deny: "deploy" }, { env: home.env });
    const role = loadRole("backend", { env: home.env }).value;
    expect(role.profiles[0]!.effort).toEqual(["low", "high"]);
    expect(role.skills).toEqual({ primary: ["convex", "convex-migrations"], deny: ["deploy"] });
    const text = readFileSync(join(home.dir, "config", "roles", "backend.yaml"), "utf8");
    expect(() => setRole("backend", { sandbox: "everything" }, { env: home.env })).toThrow();
    expect(readFileSync(join(home.dir, "config", "roles", "backend.yaml"), "utf8")).toBe(text);
    expect(() => setRole("backend", { colour: "red" }, { env: home.env })).toThrow(RoleError);
  });

  test("lean roster: a new role needs job, anti-jobs and a consumer; an agent's role waits for the owner", () => {
    const base = { name: "qa", job: "Run manual QA passes.", anti_jobs: ["change code"], consumers: ["orchestrator"] };
    expect(() => newRole({ ...base, consumers: [] }, { createdBy: "user", env: home.env })).toThrow(/consumer/);
    expect(() => newRole({ ...base, anti_jobs: [] }, { createdBy: "user", env: home.env })).toThrow(/anti-job/);
    const made = newRole(base, { createdBy: "orchestrator@acme-app", env: home.env });
    expect(made.status).toBe("pending");
    expect(() => approveRole("qa", "orchestrator@acme-app", home.env)).toThrow(/owner/);
    approveRole("qa", "user", home.env);
    expect(loadRole("qa", { env: home.env }).value.status).toBe("active");
    expect(() => newRole(base, { createdBy: "user", env: home.env })).toThrow(/exists/);
  });
});

describe("memory layers", () => {
  test("role_project memory is scoped to one role in one project, shared across instances", () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const one = { id: "backend@acme-app", role: "backend" };
    const two = { id: "backend@acme-app#2", role: "backend" };
    const result = writeMemory(db, one, market, { name: "Staging DB", description: "Where staging data lives.", body: "The staging database is db-stg-2." }, home.env);
    expect(result.file).toEndWith("staging-db.md");
    expect(readMemory(two.role, market, "staging-db", undefined, home.env)?.body).toBe("The staging database is db-stg-2.");
    expect(readMemory("backend", other, "staging-db", undefined, home.env)).toBeNull();
    expect(readMemory("frontend", market, "staging-db", undefined, home.env)).toBeNull();
    // The index lists it, and the run prompt shows the index.
    const prompt = buildSystemPrompt({ role: { ...loadStarter("backend") }, instanceId: two.id, project: market, sandbox: "write", env: home.env });
    expect(prompt).toContain("[staging-db](staging-db.md)");
    // Rewrite replaces the entry and its index line.
    writeMemory(db, one, market, { name: "staging-db", description: "Staging data.", body: "The staging database is db-stg-3." }, home.env);
    expect(listMemory("backend", market, home.env)).toHaveLength(1);
    expect(forgetMemory(one, market, "staging-db", home.env)).toBe(true);
    expect(listMemory("backend", market, home.env)).toHaveLength(0);
  });

  test("project and role writes become proposals with the right approvers", () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    const backend = { id: "backend@acme-app", role: "backend" };
    const projectProposal = writeMemory(db, backend, market, { layer: "project", name: "ports", description: "Agent ports.", body: "Agents use port 8090." }, home.env);
    expect(projectProposal.proposalId).toBeTruthy();
    expect(existsSync(join(market.dir, "memory", "ports.md"))).toBe(false);
    expect(() => decideProposal(db, projectProposal.proposalId!, "reviewer@acme-app", true)).toThrow(MemoryError);
    decideProposal(db, projectProposal.proposalId!, "orchestrator@acme-app", true);
    expect(readMemory("frontend", market, "ports", undefined, home.env)?.layer).toBe("project");

    writeMemory(db, backend, market, { name: "retry", description: "Retry rule.", body: "Retry a flaky test one time." }, home.env);
    const roleProposal = promoteMemory(db, backend, market, "retry", "role", home.env);
    expect(() => decideProposal(db, roleProposal, "orchestrator@acme-app", true)).toThrow(/owner/);
    decideProposal(db, roleProposal, "user", true);
    expect(readMemory("backend", other, "retry", undefined, home.env)?.layer).toBe("role");
    expect(listProposals(db)).toHaveLength(0);
    expect(() => decideProposal(db, roleProposal, "user", false)).toThrow(/already/);
  });

  test("STE block mode refuses a bad memory", () => {
    const db = openDb(join(home.dir, "state", "hub.db"));
    expect(() =>
      writeMemory(db, { id: "x@acme-app", role: "x" }, market, { name: "n", description: "d.", body: "The file was deleted.", steMode: "block" }, home.env),
    ).toThrow(MemoryError);
  });

  test("prompt injection caps oversized MEMORY.md indexes to 8 KB with a truncation notice", () => {
    const line = "- entry-line: keeps context bounded for heijunka system prompt injection.\n";
    const oversized = line.repeat(300);
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_MEMORY_INDEX_BYTES);
    const capped = capMemoryIndex(oversized);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(MAX_MEMORY_INDEX_BYTES);
    expect(capped).toContain("truncated to 8 KB; use memory_read");

    const dir = join(market.dir, "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), oversized);
    const projectLayer = memoryLayers("backend", market, home.env).find((l) => l.name === "project");
    expect(projectLayer?.index).toBe(capped);
  });
});

describe("init helpers", () => {
  test("policy changes write only what changed; project scaffold is idempotent", () => {
    expect(writePolicyChanges({}, home.env)).toEndWith("policy.yaml");
    expect(writePolicyChanges({}, home.env)).toBeNull();
    expect(writePolicyChanges({ "models.default.model": "fable" }, home.env)).toEndWith("policy.yaml");
    expect(readFileSync(join(home.dir, "config", "policy.yaml"), "utf8")).toContain("model: fable");
    expect(scaffoldProject(market)).toHaveLength(2);
    expect(scaffoldProject(market)).toHaveLength(0);
  });
});

function loadStarter(name: string) {
  installStarterRoles([name], { env: home.env });
  return loadRole(name, { env: home.env }).value;
}
