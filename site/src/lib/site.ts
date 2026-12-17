export const SITE = {
  url: "https://heijunka.ai",
  name: "heijunka",
  version: "0.1.0",
  /** The date the docs, llms.txt and the Markdown twins last changed. The sitemap and JSON-LD read it. */
  updated: "2026-12-16",
  tagline: "Production leveling for AI coding agents.",
  description:
    "A headless, harness-agnostic CLI for multi-harness orchestration, cross-provider messaging, and live compute placement across machines. No daemon, no control plane.",
  github: "https://github.com/jjjjjjjjjjjjjjjjacob/heijunka",
  npm: "https://www.npmjs.com/package/heijunka",
  pstack: "https://github.com/cursor/plugins/tree/main/pstack",
} as const;

export const INSTALL = [
  { id: "npx", label: "npx", command: "npx heijunka init" },
  { id: "npm", label: "npm", command: "npm i -g heijunka" },
  { id: "bun", label: "bun", command: "bun add -g heijunka" },
  { id: "curl", label: "curl", command: `curl -fsSL ${SITE.url}/install.sh | sh` },
] as const;
