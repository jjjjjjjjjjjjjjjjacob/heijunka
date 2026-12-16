// `heijunka secret set|rm|ls`. Set reads the value from stdin, so it never sits in shell history.

import { listSecrets, removeSecret, secretEnvVar, setSecret } from "../core/secrets.ts";
import { parseArgs } from "./args.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const USAGE = `usage: printf %s "$TOKEN" | heijunka secret set <name>
       heijunka secret rm <name>
       heijunka secret ls
`;

export async function secretCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const [sub, name] = args.positional;
  switch (sub) {
    case "set": {
      if (!name) break;
      if (process.stdin.isTTY) process.stderr.write(`Paste the value for "${name}", then press Ctrl-D.\n`);
      const value = (await Bun.stdin.text()).replace(/\r?\n$/, "");
      setSecret(name, value);
      out(`stored secret ${name} in the keychain (service heijunka). ${secretEnvVar(name)} in the env overrides it.`);
      return 0;
    }
    case "rm": {
      if (!name) break;
      out(removeSecret(name) ? `removed secret ${name}` : `No keychain item for ${name}.`);
      return 0;
    }
    case "ls":
    case undefined: {
      const rows = listSecrets();
      out(rows.length ? rows.map((r) => `${r.name.padEnd(16)} ${r.source}`).join("\n") : "No secrets.");
      return 0;
    }
  }
  process.stderr.write(USAGE);
  return 2;
}
