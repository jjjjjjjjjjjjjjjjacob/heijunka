// Fixture-backed scout effects, shared by the scout unit tests and the fake-harness integration
// test. The JSON files next to this one follow each API's documented response shape.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SCOUT, type ScoutConfig } from "../../../src/core/schema.ts";
import type { ScoutDeps } from "../../../src/scout/types.ts";

const FIXTURES = import.meta.dir;
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
export const NOW = new Date("2026-10-13T10:00:00Z");

export const FULL: ScoutConfig = {
  ...DEFAULT_SCOUT,
  github: { notifications: true, repos: ["acme/app"] },
  sentry: { host: "https://sentry.io", org: "acme", projects: [] },
  posthog: { host: "https://us.posthog.com", project_id: "123" },
  x: { user_id: "", username: "acmeapp" },
};

export type Call = { url: string; headers?: Record<string, string> };

/** Fixture-backed effects. `fail` makes one source's calls fail; `secrets` stands in for the keychain. */
export function fixtureDeps(options: { secrets?: Record<string, string>; fail?: string; calls?: Call[]; cmds?: string[][] } = {}): ScoutDeps {
  const secrets = options.secrets ?? { sentry: "s-token", posthog: "p-token", x: "x-token" };
  return {
    now: () => NOW,
    which: (bin) => (bin === "gh" ? "/usr/bin/gh" : null),
    secret: (name) => secrets[name] ?? null,
    run: async (cmd) => {
      options.cmds?.push(cmd);
      if (options.fail === "github") return { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
      if (cmd.includes("notifications")) return { code: 0, stdout: fixture("github-notifications.json"), stderr: "" };
      if (cmd.includes("run")) return { code: 0, stdout: fixture("github-runs.json"), stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected command" };
    },
    fetch: async (url, init) => {
      options.calls?.push({ url, headers: init?.headers });
      const u = new URL(url);
      const respond = (status: number, body: string) => ({ ok: status < 300, status, text: async () => body });
      if (options.fail && u.host.includes(options.fail)) return respond(500, "boom");
      if (u.host === "sentry.io") return respond(200, fixture(u.searchParams.get("query")!.includes("is:regressed") ? "sentry-regressed.json" : "sentry-new.json"));
      if (u.pathname.endsWith("/alerts/")) return respond(200, fixture("posthog-alerts.json"));
      if (u.pathname.includes("/error_tracking/issues/")) return respond(200, fixture("posthog-errors.json"));
      if (u.pathname.startsWith("/2/users/by/username/")) return respond(200, fixture("x-user.json"));
      if (u.pathname.endsWith("/mentions")) return respond(200, fixture("x-mentions.json"));
      return respond(404, "not found");
    },
  };
}
