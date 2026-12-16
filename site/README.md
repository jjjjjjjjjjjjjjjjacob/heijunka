# heijunka.ai

The website for heijunka: a landing page, the docs, and `install.sh`. It is a Next.js App Router app with Tailwind CSS, managed with Bun, and every page is static.

## Commands

```bash
bun install
bun run dev          # http://localhost:3000
bunx tsc --noEmit
bun run build
sh -n public/install.sh
```

## Layout

| Path | Holds |
| --- | --- |
| `src/app/page.tsx` | The landing page |
| `src/app/docs/` | The docs: Quickstart, `placement`, `harnesses`, `cli`, with one shared layout |
| `src/lib/docs-nav.ts` | The docs registry. The sidebar, the in-page index and the pager read it |
| `src/lib/floor.ts` | A browser port of `src/hosts/admission.ts` and `place`, for the simulator |
| `src/lib/floor-scenarios.ts` | The simulator's sample hosts and dispatch buttons |
| `src/components/floor-sim.tsx` | The admission simulator (client component) |
| `public/install.sh` | The `curl \| sh` installer |
| `vercel.json` | Install and build commands, security headers, and `text/plain` for `/install.sh` |

When `src/hosts/admission.ts` changes its costs, limits, cause order or refusal text, update `src/lib/floor.ts` to match.

## Deploy on Vercel

1. Import the heijunka repository in Vercel.
2. Set **Root Directory** to `site`. Vercel detects Next.js and `bun.lock`, and `vercel.json` pins `bun install --frozen-lockfile` and `bun run build`.
3. Add the `heijunka.ai` domain to the project. Metadata, the sitemap and the Open Graph image use `https://heijunka.ai`.

The site needs no environment variables. Hosted floor telemetry can come later as route handlers under `src/app/api/` and pages under `src/app/`, next to the static pages.
