// `heijunka ui`: zero-dependency localhost mission-control server (Bun.serve + SSE).
// Polls the fleet in one shared background loop so multiple browser tabs share one SSH mux
// sweep and stream live FleetDashboardSnapshot updates over `/api/events`.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { flagString, parseArgs } from "../cli/args.ts";
import { paths } from "../core/paths.ts";
import { selfCommand } from "../core/self.ts";
import { installAgent, jobEnv, removeAgent } from "../launchd/launchd.ts";
import { installSystemdService, removeSystemdService } from "../launchd/systemd.ts";
import { renderDashboardHtml } from "./dashboard-html.ts";
import { collectDashboardSnapshot } from "./snapshot.ts";
import type { FleetDashboardSnapshot } from "./types.ts";

export const UI_LABEL = "ai.heijunka.ui";
export const DEFAULT_UI_PORT = 4820;
export const DEFAULT_UI_HOST = "127.0.0.1";
const DEFAULT_POLL_MS = 3000;

export type UiServerOptions = {
  port?: number;
  hostname?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  pollMs?: number;
  hours?: number;
  version?: string;
  includeCi?: boolean;
  /** Optional snapshot provider override for deterministic unit tests. */
  collect?: () => Promise<FleetDashboardSnapshot>;
};

export type RunningUiServer = {
  url: string;
  port: number;
  stop: () => void;
};

export async function startUiServer(opts: UiServerOptions = {}): Promise<RunningUiServer> {
  const port = opts.port ?? DEFAULT_UI_PORT;
  const hostname = opts.hostname ?? DEFAULT_UI_HOST;
  const pollMs = Math.max(500, opts.pollMs ?? DEFAULT_POLL_MS);
  const collect =
    opts.collect ??
    (() =>
      collectDashboardSnapshot({
        cwd: opts.cwd,
        env: opts.env,
        hours: opts.hours ?? 24,
        version: opts.version ?? "0.1.1",
        includeCi: opts.includeCi ?? true,
      }));

  let latest: FleetDashboardSnapshot = await collect();
  const subscribers = new Set<(payload: string) => void>();
  let inflight = false;

  const refresh = async () => {
    if (inflight) return;
    inflight = true;
    try {
      latest = await collect();
      const frame = `data: ${JSON.stringify(latest)}\n\n`;
      for (const send of subscribers) send(frame);
    } catch {
      // Keep serving last known snapshot if a transient probe fails.
    } finally {
      inflight = false;
    }
  };

  const timer = setInterval(refresh, pollMs);
  timer.unref?.();

  const html = renderDashboardHtml({ title: "heijunka · Floor & Flow Control" });

  const server = Bun.serve({
    port,
    hostname,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/health") {
        return Response.json({ ok: true, at: latest.at, hostsOnline: latest.fleet.hostsOnline, hostsTotal: latest.fleet.hostsTotal });
      }
      if (url.pathname === "/api/snapshot") {
        if (url.searchParams.get("refresh") === "1") await refresh();
        return Response.json(latest, { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/diagnose") {
        return Response.json(latest.diagnose, { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/events") {
        const encoder = new TextEncoder();
        let cleanup: (() => void) | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (frame: string) => {
              try {
                controller.enqueue(encoder.encode(frame));
              } catch {
                cleanup?.();
              }
            };
            subscribers.add(send);
            cleanup = () => {
              subscribers.delete(send);
              clearInterval(keepalive);
            };
            send(`data: ${JSON.stringify(latest)}\n\n`);
            const keepalive = setInterval(() => send(`: keepalive ${Date.now()}\n\n`), 20_000);
            req.signal.addEventListener("abort", () => {
              cleanup?.();
              try {
                controller.close();
              } catch {}
            });
          },
          cancel() {
            cleanup?.();
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const actualPort = server.port ?? port;
  return {
    url: `http://${hostname}:${actualPort}`,
    port: actualPort,
    stop: () => {
      clearInterval(timer);
      subscribers.clear();
      server.stop(true);
    },
  };
}

export async function uiCommand(argv: string[], version = "0.1.1"): Promise<number> {
  const args = parseArgs(argv, ["port", "host", "dir", "hours", "interval"]);
  const port = Number(flagString(args, "port") ?? DEFAULT_UI_PORT) || DEFAULT_UI_PORT;
  const hostname = flagString(args, "host") ?? DEFAULT_UI_HOST;

  if (args.flags.install) {
    const log = join(paths(process.env).state, "ui.log");
    const spec = {
      label: UI_LABEL,
      program: [...selfCommand(), "ui", "--port", String(port), "--host", hostname],
      env: jobEnv(process.env),
      keepAlive: true,
      stdout: log,
      stderr: log,
    };
    const file = process.platform === "linux" ? await installSystemdService(spec, process.env) : await installAgent(spec, process.env);
    process.stdout.write(`installed ${file} (http://${hostname}:${port}). Remove with heijunka ui --uninstall.\n`);
    return 0;
  }
  if (args.flags.uninstall) {
    const removed = process.platform === "linux" ? await removeSystemdService(UI_LABEL, process.env) : await removeAgent(UI_LABEL, process.env);
    process.stdout.write(removed ? "removed heijunka ui service.\n" : "heijunka ui service was not installed.\n");
    return 0;
  }

  const url = `http://${hostname}:${port}`;
  let running: Awaited<ReturnType<typeof startUiServer>>;
  try {
    running = await startUiServer({
      port,
      hostname,
      cwd: flagString(args, "dir"),
      hours: Number(flagString(args, "hours") ?? "24") || 24,
      pollMs: Math.max(1000, (Number(flagString(args, "interval") ?? "3") || 3) * 1000),
      version,
    });
  } catch (err) {
    // If heijunka ui is already running on this host:port (e.g. via launchd/systemd),
    // report it cleanly and open the browser when --open was requested instead of crashing.
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body?.ok) {
          process.stdout.write(`heijunka ui is already running on ${url} (stop background service with: heijunka ui --uninstall)\n`);
          if (args.flags.open) {
            const opener = process.platform === "darwin" ? "open" : "xdg-open";
            spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
          }
          return 0;
        }
      }
    } catch {}
    process.stderr.write(`heijunka ui: port ${port} is already in use (${(err as Error).message}). Pass --port <other> to bind a different port.\n`);
    return 1;
  }
  process.stdout.write(`heijunka ui listening on ${running.url}\n`);
  if (args.flags.open) {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    spawn(opener, [running.url], { stdio: "ignore", detached: true }).unref();
  }
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      running.stop();
      resolve();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}
