// Layered config. Lowest to highest precedence:
//   1. built-in defaults
//   2. ~/.config/heijunka/fleet.yaml (or fleet.yml)
//   3. ~/.config/heijunka/policy.yaml (or policy.yml)
//   4. ~/.config/heijunka/local.yaml (or local.yml)
//   5. ~/.config/heijunka/roles/<role>.yaml        (roles only)
//   6. project config: heijunka.yml, heijunka.yaml, .heijunka.yml, .heijunka.yaml,
//      .agents/heijunka/heijunka.yml, .agents/heijunka/heijunka.yaml
//   7. CLI flags or task fields                    (passed in by the caller)
// Objects merge deeply. Named config arrays (hosts, capabilities.rules, queues, workloads) merge by
// key; other arrays and scalars replace. Every leaf remembers the layer that set it.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { z } from "zod";
import { DEFAULT_POLICY } from "./defaults.ts";
import { paths, type Project } from "./paths.ts";
import { type Host, type Policy, PolicySchema, type ProjectFile, ProjectFileSchema, type Role, RoleSchema } from "./schema.ts";

type Env = Record<string, string | undefined>;
type Plain = Record<string, unknown>;

export type Layer = { source: string; value: Plain };
export type Sources = Record<string, string>;
export type Resolved<T> = { value: T; sources: Sources };

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly issues: { path: string; message: string; source?: string }[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function isPlain(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Named config arrays that merge item-by-item by key instead of wholesale array replacement. */
const KEYED_ARRAYS: Record<string, string> = {
  hosts: "name",
  "capabilities.rules": "when",
  queues: "name",
  workloads: "name",
};

/** Normalize a workloads map `{ name: { ... } }` into `[{ name, ... }]` so map and list forms merge cleanly. */
function normalizeWorkloads(value: unknown): unknown {
  if (!isPlain(value)) return value;
  return Object.entries(value).map(([name, cfg]) => (isPlain(cfg) ? { name, ...cfg } : cfg));
}

function normalizeLayer(value: Plain): Plain {
  if (!("workloads" in value) || !isPlain(value.workloads)) return value;
  return { ...value, workloads: normalizeWorkloads(value.workloads) };
}

/** Deep-merge layers in order. Later layers win. */
export function mergeLayers(layers: Layer[]): { value: Plain; sources: Sources } {
  const value: Plain = {};
  const sources: Sources = {};
  for (const layer of layers) mergeInto(value, normalizeLayer(layer.value), layer.source, "", sources);
  return { value, sources };
}

function mergeKeyedArray(
  current: unknown[],
  incoming: unknown[],
  keyField: string,
  source: string,
  path: string,
  sources: Sources,
): unknown[] {
  const merged = current.map((item) => (isPlain(item) ? deepClonePlain(item) : item));
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    const item = merged[i];
    if (isPlain(item) && typeof item[keyField] === "string") indexByKey.set(item[keyField] as string, i);
  }
  for (const item of incoming) {
    if (!isPlain(item) || typeof item[keyField] !== "string") {
      merged.push(item);
      continue;
    }
    const key = item[keyField] as string;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined && isPlain(merged[existingIdx])) {
      mergeInto(merged[existingIdx] as Plain, item, source, `${path}.${existingIdx}`, sources);
    } else {
      const idx = merged.length;
      const copy: Plain = {};
      mergeInto(copy, item, source, `${path}.${idx}`, sources);
      merged.push(copy);
      indexByKey.set(key, idx);
    }
  }
  sources[path] = source;
  return merged;
}

function deepClonePlain(obj: Plain): Plain {
  const out: Plain = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isPlain(v)) out[k] = deepClonePlain(v);
    else if (Array.isArray(v)) out[k] = v.map((e) => (isPlain(e) ? deepClonePlain(e) : e));
    else out[k] = v;
  }
  return out;
}

function mergeInto(target: Plain, incoming: Plain, source: string, prefix: string, sources: Sources): void {
  for (const [key, next] of Object.entries(incoming)) {
    if (next === undefined) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const current = target[key];
    const keyField = KEYED_ARRAYS[path];
    if (keyField && Array.isArray(next)) {
      if (Array.isArray(current)) {
        target[key] = mergeKeyedArray(current, next, keyField, source, path, sources);
      } else {
        clearSources(sources, path);
        target[key] = mergeKeyedArray([], next, keyField, source, path, sources);
      }
      continue;
    }
    if (isPlain(next)) {
      const base: Plain = isPlain(current) ? current : {};
      if (!isPlain(current)) clearSources(sources, path);
      target[key] = base;
      mergeInto(base, next, source, path, sources);
      continue;
    }
    clearSources(sources, path);
    target[key] = next;
    sources[path] = source;
  }
}

function clearSources(sources: Sources, path: string): void {
  for (const key of Object.keys(sources)) {
    if (key === path || key.startsWith(`${path}.`)) delete sources[key];
  }
}

function validate<T>(schema: z.ZodType<T>, merged: { value: Plain; sources: Sources }, what: string): Resolved<T> {
  const result = schema.safeParse(merged.value);
  if (result.success) return { value: result.data, sources: merged.sources };
  const issues = result.error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    return { path, message: issue.message, source: sourceFor(merged.sources, path) };
  });
  const lines = issues.map((i) => `  ${i.path || "(root)"}: ${i.message}${i.source ? ` [from ${i.source}]` : ""}`);
  throw new ConfigError(`Invalid ${what}:\n${lines.join("\n")}`, issues);
}

function sourceFor(sources: Sources, path: string): string | undefined {
  if (sources[path]) return sources[path];
  const child = Object.keys(sources).find((key) => key.startsWith(`${path}.`));
  return child ? sources[child] : undefined;
}

export function readYamlFile(file: string): Plain | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ConfigError(`Cannot parse ${file}: ${(error as Error).message}`);
  }
  if (parsed == null) return {};
  if (!isPlain(parsed)) throw new ConfigError(`${file} must contain a YAML mapping`);
  return parsed;
}

/** First existing config file among `candidates` in `dir`, or null. */
function findConfigFile(candidates: string[]): string | null {
  return candidates.find((f) => existsSync(f)) ?? null;
}

/**
 * Project config candidates in precedence order:
 * heijunka.yml -> heijunka.yaml -> .heijunka.yml -> .heijunka.yaml ->
 * .agents/heijunka/heijunka.yml -> .agents/heijunka/heijunka.yaml
 */
export function projectConfigCandidates(project: Project): string[] {
  return [
    join(project.root, "heijunka.yml"),
    join(project.root, "heijunka.yaml"),
    join(project.root, ".heijunka.yml"),
    join(project.root, ".heijunka.yaml"),
    join(project.dir, "heijunka.yml"),
    join(project.dir, "heijunka.yaml"),
  ];
}

export function readProjectFile(project: Project | null): { file: string; value: ProjectFile; policy: Plain | null } | null {
  if (!project) return null;
  const file = findConfigFile(projectConfigCandidates(project));
  if (!file) return null;
  const raw = readYamlFile(file);
  if (!raw) return null;
  const result = ProjectFileSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.map(String).join(".")}: ${i.message}`);
    throw new ConfigError(`Invalid ${file}:\n${lines.join("\n")}`);
  }
  const topLevelPolicy: Plain = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "policy" || k === "roles") continue;
    topLevelPolicy[k] = v;
  }
  const nestedPolicy = isPlain(result.data.policy) ? result.data.policy : null;
  const hasTop = Object.keys(topLevelPolicy).length > 0;
  let policy: Plain | null = null;
  if (hasTop && nestedPolicy) {
    policy = mergeLayers([
      { source: file, value: topLevelPolicy },
      { source: file, value: nestedPolicy },
    ]).value;
  } else if (nestedPolicy) {
    policy = nestedPolicy;
  } else if (hasTop) {
    policy = topLevelPolicy;
  }
  return { file, value: result.data, policy };
}

function normalizeHostname(name: string): string {
  return name.trim().toLowerCase().replace(/\.local\.?$/, "");
}

function hostnameMatch(candidate: string, current: string): { kind: "exact" | "short" | "prefix"; len: number } | null {
  const c = normalizeHostname(candidate);
  if (!c || !current) return null;
  if (c === current) return { kind: "exact", len: c.length };
  const shortCurrent = current.split(".")[0] ?? current;
  if (c === shortCurrent) return { kind: "short", len: c.length };
  if (current.startsWith(`${c}.`) || current.startsWith(`${c}-`)) return { kind: "prefix", len: c.length };
  return null;
}

export type MachineInfo = { hostname?: string; platform?: string; arch?: string };

/**
 * Self-identify the local host in a shared fleet config so one identical fleet.yaml works on every
 * machine without hand-editing `ssh: null`. For the matched local host, `ssh` becomes `null`
 * locally while peers retain their `ssh` addresses intact.
 */
export function resolveLocalHosts(hosts: Host[], env: Env = process.env, machine?: MachineInfo): Host[] {
  if (!hosts.length) return hosts;
  const forcedRaw = env.HEIJUNKA_HOST?.trim();
  if (forcedRaw) {
    const forced = forcedRaw.toLowerCase();
    const idx = hosts.findIndex((h) => h.name.toLowerCase() === forced);
    if (idx < 0) {
      throw new ConfigError(
        `HEIJUNKA_HOST="${forcedRaw}" does not match any configured host (${hosts.map((h) => h.name).join(", ")}).`,
      );
    }
    const otherLocal = hosts.find((h, i) => i !== idx && h.ssh === null);
    if (otherLocal) {
      throw new ConfigError(
        `HEIJUNKA_HOST="${forcedRaw}" cannot mark "${hosts[idx]!.name}" as local because "${otherLocal.name}" already has ssh: null with no SSH target to fall back to. Give "${otherLocal.name}" an ssh alias (and use hostnames/match) instead of ssh: null.`,
      );
    }
    return hosts.map((h, i) => (i === idx ? { ...h, ssh: null } : h));
  }
  // Legacy config already specifies this machine explicitly.
  if (hosts.some((h) => h.ssh === null)) return hosts;

  const currentHost = normalizeHostname(machine?.hostname ?? osHostname());
  const currentOs = machine?.platform ?? process.platform;
  const currentArch = machine?.arch ?? process.arch;

  let bestIdx = -1;
  let bestTier = Number.POSITIVE_INFINITY;
  let bestLen = -1;
  const osArchOnlyMatches: number[] = [];

  const consider = (idx: number, tier: number, len = 0) => {
    if (tier < bestTier || (tier === bestTier && len > bestLen)) {
      bestTier = tier;
      bestLen = len;
      bestIdx = idx;
    }
  };

  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i]!;
    if (h.match) {
      const osOk = !h.match.os || h.match.os === currentOs;
      const archOk = !h.match.arch || h.match.arch === currentArch;
      if (osOk && archOk) {
        if (h.match.hostname !== undefined) {
          const patterns = Array.isArray(h.match.hostname) ? h.match.hostname : [h.match.hostname];
          for (const p of patterns) {
            const m = hostnameMatch(p, currentHost);
            if (m?.kind === "exact") consider(i, 1, m.len);
            else if (m?.kind === "short") consider(i, 2, m.len);
            else if (m?.kind === "prefix") consider(i, 5, m.len);
          }
        } else if (h.match.os || h.match.arch) {
          osArchOnlyMatches.push(i);
        }
      }
    }
    if (h.hostnames?.length) {
      for (const candidate of h.hostnames) {
        const m = hostnameMatch(candidate, currentHost);
        if (m?.kind === "exact") consider(i, 3, m.len);
        else if (m?.kind === "short") consider(i, 4, m.len);
        else if (m?.kind === "prefix") consider(i, 6, m.len);
      }
    }
    const nameMatch = hostnameMatch(h.name, currentHost);
    if (nameMatch?.kind === "exact" || nameMatch?.kind === "short") consider(i, 7, nameMatch.len);
  }

  if (bestIdx < 0) {
    if (osArchOnlyMatches.length === 1) {
      bestIdx = osArchOnlyMatches[0]!;
    } else if (osArchOnlyMatches.length > 1) {
      const names = osArchOnlyMatches.map((i) => hosts[i]!.name).join(", ");
      throw new ConfigError(
        `Ambiguous local host match: multiple hosts (${names}) match ${currentOs}/${currentArch} without a hostname match. Add match.hostname or hostnames to disambiguate, or set HEIJUNKA_HOST.`,
      );
    }
  }

  if (bestIdx < 0) return hosts;
  return hosts.map((h, i) => (i === bestIdx ? { ...h, ssh: null } : h));
}

export type LoadOptions = { env?: Env; project?: Project | null; overrides?: Plain; machine?: MachineInfo };

export function loadPolicy(options: LoadOptions = {}): Resolved<Policy> {
  const env = options.env ?? process.env;
  const p = paths(env);
  const layers: Layer[] = [{ source: "defaults", value: DEFAULT_POLICY as unknown as Plain }];
  const fleetFile = findConfigFile([join(p.config, "fleet.yaml"), join(p.config, "fleet.yml")]);
  if (fleetFile) {
    const fleet = readYamlFile(fleetFile);
    if (fleet) layers.push({ source: fleetFile, value: fleet });
  }
  const policyFile = findConfigFile([join(p.config, "policy.yaml"), join(p.config, "policy.yml")]);
  if (policyFile) {
    const global = readYamlFile(policyFile);
    if (global) layers.push({ source: policyFile, value: global });
  }
  const localFile = findConfigFile([join(p.config, "local.yaml"), join(p.config, "local.yml")]);
  if (localFile) {
    const local = readYamlFile(localFile);
    if (local) layers.push({ source: localFile, value: local });
  }
  const projectFile = readProjectFile(options.project ?? null);
  if (projectFile?.policy) layers.push({ source: projectFile.file, value: projectFile.policy });
  if (options.overrides) layers.push({ source: "cli", value: options.overrides });
  const resolved = validate(PolicySchema, mergeLayers(layers), "policy");
  resolved.value.hosts = resolveLocalHosts(resolved.value.hosts, env, options.machine);
  resolved.value.isolation.worktree_root = expandHome(resolved.value.isolation.worktree_root) || p.worktrees;
  return resolved;
}

export function roleFile(name: string, env: Env = process.env): string {
  return join(paths(env).roles, `${name}.yaml`);
}

export function loadRole(name: string, options: LoadOptions = {}): Resolved<Role> {
  const env = options.env ?? process.env;
  const file = roleFile(name, env);
  const layers: Layer[] = [];
  const global = readYamlFile(file);
  if (global) layers.push({ source: file, value: global });
  const projectFile = readProjectFile(options.project ?? null);
  const projectRole = projectFile?.value.roles?.[name];
  if (projectRole) layers.push({ source: `${projectFile!.file}#roles.${name}`, value: projectRole as Plain });
  if (layers.length === 0) throw new ConfigError(`Role "${name}" not found (looked for ${file})`);
  if (options.overrides) layers.push({ source: "cli", value: options.overrides });
  const merged = mergeLayers(layers);
  if (merged.value.name === undefined) merged.value.name = name;
  return validate(RoleSchema, merged, `role "${name}"`);
}

/** Role names known globally plus any the project defines on its own. */
export function listRoles(options: LoadOptions = {}): string[] {
  const env = options.env ?? process.env;
  const names = new Set<string>();
  const dir = paths(env).roles;
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir)) if (entry.endsWith(".yaml")) names.add(entry.slice(0, -5));
  }
  const projectFile = readProjectFile(options.project ?? null);
  for (const name of Object.keys(projectFile?.value.roles ?? {})) names.add(name);
  return [...names].sort();
}

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Flatten a resolved config into `path = value  [source]` lines for `heijunka config show`. */
export function explain(resolved: Resolved<unknown>): string[] {
  const lines: string[] = [];
  walk(resolved.value, "", (path, value) => {
    lines.push(`${path} = ${JSON.stringify(value)}  [${sourceFor(resolved.sources, path) ?? "defaults"}]`);
  });
  return lines;
}

function walk(value: unknown, prefix: string, visit: (path: string, value: unknown) => void): void {
  if (isPlain(value) && Object.keys(value).length > 0) {
    for (const [key, next] of Object.entries(value)) walk(next, prefix ? `${prefix}.${key}` : key, visit);
    return;
  }
  visit(prefix, value);
}
