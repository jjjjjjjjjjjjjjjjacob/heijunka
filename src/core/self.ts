// How to run this same heijunka build again: the compiled binary, or bun plus the entry script.
// HEIJUNKA_BIN overrides both (tests, and installs where heijunka runs through a wrapper).

export function selfCommand(...args: string[]): string[] {
  const override = process.env.HEIJUNKA_BIN;
  if (override) return [...override.split(" ").filter(Boolean), ...args];
  const compiled = Bun.main.startsWith("/$bunfs") || Bun.main.includes("~BUN");
  return compiled ? [process.execPath, ...args] : [process.execPath, Bun.main, ...args];
}
