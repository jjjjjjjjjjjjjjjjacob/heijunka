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
import { collectDashboardData, type DashboardCollection } from "./snapshot.ts";
import type { ProjectSelection } from "./project-snapshot.ts";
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
  collect?: () => Promise<FleetDashboardSnapshot | DashboardCollection>;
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
      collectDashboardData({
        cwd: opts.cwd,
        env: opts.env,
        hours: opts.hours ?? 24,
        version: opts.version ?? "0.1.3",
        includeCi: opts.includeCi ?? true,
      }));

  let latest = await collect();
  const dashboard = () => "dashboard" in latest ? latest.dashboard : latest;
  const snapshot = (selection: ProjectSelection | null) => {
    if (!selection) return dashboard();
    if ("readProject" in latest) return latest.readProject(selection);
    return { project_key: selection.project, at: latest.at, instances: [], tasks: [], hosts: [] };
  };
  const subscribers = new Map<(payload: string) => void, { selection: ProjectSelection | null; close: () => void }>();
  const frames = new Map<string, string>();
  const frame = (selection: ProjectSelection | null) => {
    const key = JSON.stringify(selection);
    let result = frames.get(key);
    if (result === undefined) {
      result = `data: ${JSON.stringify(snapshot(selection))}\n\n`;
      frames.set(key, result);
    }
    return result;
  };
  let inflight = false;

  const refresh = async () => {
    if (inflight) return;
    inflight = true;
    try {
      latest = await collect();
      frames.clear();
      for (const [send, { selection }] of subscribers) send(frame(selection));
    } catch {
      // Keep serving last known snapshot if a transient probe fails.
    } finally {
      inflight = false;
    }
  };

  const timer = setInterval(refresh, pollMs);
  timer.unref?.();
  const keepalive = setInterval(() => {
    for (const send of subscribers.keys()) send(`: keepalive ${Date.now()}\n\n`);
  }, 20_000);
  keepalive.unref?.();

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
        const current = dashboard();
        return Response.json({ ok: true, at: current.at, hostsOnline: current.fleet.hostsOnline, hostsTotal: current.fleet.hostsTotal });
      }
      const project = url.searchParams.get("project");
      let selection: ProjectSelection | null = null;
      if (project !== null && ["/api/events", "/api/snapshot"].includes(url.pathname)) {
        if (!/^[a-z0-9-]+-[a-f0-9]{8}$/.test(project) || project.length > 264 || url.searchParams.getAll("project").length !== 1) {
          return new Response("Invalid project key", { status: 400 });
        }
        selection = { project, details: url.searchParams.get("details") === "1", capacity: url.searchParams.get("capacity") === "1" };
      }
      if (url.pathname === "/api/snapshot") {
        if (url.searchParams.get("refresh") === "1") await refresh();
        return Response.json(snapshot(selection), { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/diagnose") {
        return Response.json(dashboard().diagnose, { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/events") {
        if (subscribers.size >= 256) return new Response("Too many live viewers", { status: 429 });
        const encoder = new TextEncoder();
        let remove: () => boolean;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const close = () => {
              if (remove()) controller.close();
            };
            const send = (payload: string) => {
              if ((controller.desiredSize ?? 0) <= 0) close();
              else controller.enqueue(encoder.encode(payload));
            };
            remove = () => {
              if (!subscribers.delete(send)) return false;
              frames.delete(JSON.stringify(selection));
              req.signal.removeEventListener("abort", close);
              return true;
            };
            subscribers.set(send, { selection, close });
            req.signal.addEventListener("abort", close, { once: true });
            if (req.signal.aborted) close();
            else send(frame(selection));
          },
          cancel() { remove(); },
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
      clearInterval(keepalive);
      for (const viewer of subscribers.values()) viewer.close();
      server.stop(true);
    },
  };
}

export async function uiCommand(argv: string[], version = "0.1.3"): Promise<number> {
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
