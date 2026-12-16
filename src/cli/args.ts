// Tiny argv parser. `valueFlags` lists the flags that take a value; every other --flag is boolean.

export type Args = { positional: string[]; flags: Record<string, string | boolean> };

export function parseArgs(argv: string[], valueFlags: string[] = []): Args {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const name = arg.slice(2);
      if (valueFlags.includes(name) && i + 1 < argv.length) {
        flags[name] = argv[++i]!;
        continue;
      }
      flags[name] = true;
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

export function flagString(args: Args, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}
