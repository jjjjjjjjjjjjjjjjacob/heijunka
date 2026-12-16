// Secrets for the scout connectors (and later features). Values never go in YAML.
//   1. HEIJUNKA_SECRET_<NAME> in the env wins (tests, CI, one-off runs).
//   2. Else the macOS login keychain: service "heijunka", account <name>.
// `heijunka secret ls` shows names only. The names live in <config>/secret-names.json, so ls never
// reads a value. HEIJUNKA_NO_KEYCHAIN turns the keychain off (tests never touch it).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";

type Env = Record<string, string | undefined>;

export type SecretRun = (cmd: string[]) => { code: number | null; stdout: string; stderr: string };

export const KEYCHAIN_SERVICE = "heijunka";

export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretError";
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function checkSecretName(name: string): string {
  if (!NAME_RE.test(name)) throw new SecretError(`Bad secret name "${name}". Use lowercase letters, digits, - or _.`);
  return name;
}

/** HEIJUNKA_SECRET_<NAME>: upper case, "-" becomes "_". */
export function secretEnvVar(name: string): string {
  return `HEIJUNKA_SECRET_${name.toUpperCase().replace(/-/g, "_")}`;
}

const spawnRun: SecretRun = (cmd) => {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

function keychainOff(env: Env): boolean {
  return Boolean(env.HEIJUNKA_NO_KEYCHAIN) || process.platform !== "darwin";
}

/** The secret's value, or null when no env override and no keychain item exist. */
export function getSecret(name: string, options: { env?: Env; run?: SecretRun } = {}): string | null {
  const env = options.env ?? process.env;
  checkSecretName(name);
  const fromEnv = env[secretEnvVar(name)];
  if (fromEnv) return fromEnv;
  if (keychainOff(env)) return null;
  const r = (options.run ?? spawnRun)(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
  if (r.code !== 0) return null;
  const value = r.stdout.replace(/\n$/, "");
  return value || null;
}

function namesFile(env: Env): string {
  return join(paths(env).config, "secret-names.json");
}

function readNames(env: Env): string[] {
  const file = namesFile(env);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

function writeNames(names: string[], env: Env): void {
  mkdirSync(paths(env).config, { recursive: true });
  writeFileSync(namesFile(env), `${JSON.stringify([...new Set(names)].sort(), null, 2)}\n`);
}

/** Store a value in the keychain (-U updates an existing item). The value goes as argv, never through a shell. */
export function setSecret(name: string, value: string, options: { env?: Env; run?: SecretRun } = {}): void {
  const env = options.env ?? process.env;
  checkSecretName(name);
  if (!value) throw new SecretError("The secret value is empty. Pipe the value on stdin.");
  if (keychainOff(env) && !options.run) throw new SecretError(`The keychain is off. Set ${secretEnvVar(name)} in the env instead.`);
  const r = (options.run ?? spawnRun)(["security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", name, "-w", value]);
  if (r.code !== 0) throw new SecretError(`security add-generic-password failed: ${(r.stderr || r.stdout).trim()}`);
  writeNames([...readNames(env), name], env);
}

/** Remove the keychain item and the name. Returns false when no keychain item existed. */
export function removeSecret(name: string, options: { env?: Env; run?: SecretRun } = {}): boolean {
  const env = options.env ?? process.env;
  checkSecretName(name);
  let removed = false;
  if (!keychainOff(env) || options.run) {
    const r = (options.run ?? spawnRun)(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]);
    removed = r.code === 0;
  }
  writeNames(readNames(env).filter((n) => n !== name), env);
  return removed;
}

/** Secret names only: the keychain names heijunka stored, plus env overrides. No values. */
export function listSecrets(env: Env = process.env): { name: string; source: "keychain" | "env" }[] {
  const rows = new Map<string, "keychain" | "env">();
  for (const name of readNames(env)) rows.set(name, "keychain");
  for (const key of Object.keys(env)) {
    if (!key.startsWith("HEIJUNKA_SECRET_") || !env[key]) continue;
    rows.set(key.slice("HEIJUNKA_SECRET_".length).toLowerCase(), "env");
  }
  return [...rows.entries()].map(([name, source]) => ({ name, source })).sort((a, b) => a.name.localeCompare(b.name));
}
