// `heijunka bridge imessage install|uninstall|setup|status|run`: the optional iMessage bridge.

import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { run } from "../adapters/exec.ts";
import { expandHome, loadPolicy } from "../core/config.ts";
import { paths, resolveProject } from "../core/paths.ts";
import { BRIDGE, formatTick, getCursor, runLoop } from "../bridge/bridge.ts";
import { BridgeError, chatDbPath, type ChatSummary, listChats, openChatDb } from "../bridge/imessage/chatdb.ts";
import {
  agentBinPath,
  agentHash,
  agentLogPath,
  agentSource,
  bridgePlistPath,
  FDA_PANE_URL,
  IMESSAGE_LABEL,
  installBridge,
  permissionSteps,
  uninstallBridge,
} from "../bridge/imessage/install.ts";
import { openDb } from "../store/db.ts";
import { flagString, parseArgs } from "./args.ts";
import { writePolicyChanges } from "./init.ts";

const out = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

const USAGE = `usage: heijunka bridge imessage <command>
  setup [--chat <id>] [--project <dir>]   Pick the chat and the project; turn the bridge on
  install [--open] [--rebuild]            Build the agent binary and install the launchd agent
  uninstall [--purge]                     Remove the launchd agent (--purge also removes the binary)
  status                                  Show the config, the agent and the last log lines
  run [--once]                            Run the bridge in this terminal (needs Full Disk Access)
`;

export async function bridgeCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, ["chat", "project"]);
  const [name, sub] = args.positional;
  if (name !== "imessage") {
    process.stderr.write(USAGE);
    return 2;
  }
  switch (sub) {
    case "install": {
      const { build, plist } = await installBridge({ force: Boolean(args.flags.rebuild) });
      out(`${build.built ? "built" : "kept "}  ${build.path}`);
      out(`installed ${plist} (KeepAlive). Remove it with heijunka bridge imessage uninstall.`);
      if (build.built) out("\nThe binary is new. If an older heijunka-imessage has Full Disk Access, remove that entry and add this one.");
      out(`\n${permissionSteps(build.path).join("\n")}`);
      if (args.flags.open) {
        const r = await run(["open", FDA_PANE_URL], { timeoutMs: 15_000 });
        if (r.code !== 0) out(`Could not open System Settings: ${(r.stderr || r.stdout).trim()}`);
      }
      const cfg = loadPolicy().value.bridge.imessage;
      if (!cfg.enabled || !cfg.chat) out("\nThe bridge is off until you pick a chat: heijunka bridge imessage setup");
      return 0;
    }
    case "uninstall": {
      const { removed, purged } = await uninstallBridge({ purge: Boolean(args.flags.purge) });
      out(removed ? "removed the iMessage bridge agent" : "no iMessage bridge agent installed");
      for (const f of purged) out(`removed ${f}`);
      if (!args.flags.purge && existsSync(agentBinPath())) out(`kept ${agentBinPath()} (remove it with --purge)`);
      return 0;
    }
    case "setup":
      return setup(flagString(args, "chat"), flagString(args, "project"));
    case "status":
      return status();
    case "run": {
      const report = await runLoop({ once: Boolean(args.flags.once), log: out });
      if (args.flags.once && report && !formatTick(report).length) out("nothing to do");
      return 0;
    }
  }
  process.stderr.write(USAGE);
  return 2;
}

function chatLine(c: ChatSummary): string {
  const when = c.lastAt ? new Date(c.lastAt).toISOString().replace("T", " ").slice(0, 16) : "-";
  return `${c.identifier}${c.displayName ? ` (${c.displayName})` : ""}  last ${when}${c.self ? "  <- your chat with yourself" : ""}`;
}

async function setup(chatFlag: string | undefined, projectFlag: string | undefined): Promise<number> {
  const project = resolveProject(expandHome(projectFlag ?? process.cwd()));
  let chat = chatFlag;
  if (!chat) {
    let chats: ChatSummary[];
    try {
      const db = openChatDb(chatDbPath());
      try {
        chats = listChats(db);
      } finally {
        db.close();
      }
    } catch (error) {
      if (error instanceof BridgeError && error.code === "no_access") {
        process.stderr.write(
          `This terminal cannot read ${chatDbPath()}.\n` +
            "Do one of these:\n" +
            "  - Give your terminal app Full Disk Access, then run setup again.\n" +
            "  - Pass the chat: heijunka bridge imessage setup --chat <id>. The id is a phone number (+15551234567), an email, or chat<digits> for a group.\n",
        );
        return 1;
      }
      throw error;
    }
    if (!chats.length) {
      process.stderr.write("chat.db has no chats. Send yourself an iMessage first.\n");
      return 1;
    }
    const suggested = chats.find((c) => c.self) ?? chats[0]!;
    if (process.stdin.isTTY) {
      const p = await import("@clack/prompts");
      const picked = await p.select({
        message: "Which chat is the bridge? Heijunka sends only to this chat.",
        options: chats.map((c) => ({ value: c.identifier, label: chatLine(c) })),
        initialValue: suggested.identifier,
      });
      if (p.isCancel(picked)) return 1;
      chat = String(picked);
    } else {
      out("Recent chats:");
      for (const c of chats) out(`  ${chatLine(c)}`);
      out(`\nRun again with --chat <id>. Suggested: --chat ${suggested.identifier}`);
      return 2;
    }
  }
  const file = writePolicyChanges({ "bridge.imessage.chat": chat, "bridge.imessage.project": project.root, "bridge.imessage.enabled": true });
  out(`${file ? "wrote" : "kept "}  ${file ?? paths().policy}`);
  out(`chat     ${chat}\nproject  ${project.root} (texts go to orchestrator@${project.slug})`);
  out(existsSync(bridgePlistPath()) ? "The agent reads the new config on its next poll." : "Next: heijunka bridge imessage install");
  return 0;
}

async function status(): Promise<number> {
  const cfg = loadPolicy().value.bridge.imessage;
  out(`enabled  ${cfg.enabled}`);
  out(`chat     ${cfg.chat || "(none) run heijunka bridge imessage setup"}`);
  out(`project  ${cfg.project || "(none)"}`);
  out(`forward  ${cfg.forward}; marker "${cfg.marker}"; poll ${cfg.poll_ms} ms`);
  const bin = agentBinPath();
  const plist = bridgePlistPath();
  out(`plist    ${existsSync(plist) ? plist : "not installed"}`);
  let binState = "not built";
  if (existsSync(bin)) {
    binState = "built";
    try {
      const stored = existsSync(`${bin}.hash`) ? readFileSync(`${bin}.hash`, "utf8").trim() : "";
      binState = stored === (await agentHash(agentSource())) ? "current" : "out of date (heijunka bridge imessage install rebuilds it)";
    } catch {
      // The source tree is not here; keep "built".
    }
  }
  out(`binary   ${bin} (${binState})`);
  if (existsSync(plist) && !process.env.HEIJUNKA_NO_LAUNCHCTL) {
    const r = await run(["launchctl", "print", `gui/${userInfo().uid}/${IMESSAGE_LABEL}`], { timeoutMs: 10_000 });
    const state = /^\s*state = (.+)$/m.exec(r.stdout)?.[1] ?? (r.code === 0 ? "loaded" : "not loaded");
    out(`agent    ${state}`);
  }
  if (cfg.chat) {
    const db = openDb(paths().db);
    const cursor = getCursor(db, cfg.chat);
    const counts = db
      .query<{ state: string; n: number }, [string, string]>("SELECT state, COUNT(*) AS n FROM bridge_forwards WHERE bridge = ?1 AND chat = ?2 GROUP BY state")
      .all(BRIDGE, cfg.chat);
    db.close();
    out(`cursor   ${cursor ? `ROWID ${cursor.last_rowid}, thread ${cursor.thread_id ?? "-"}` : "not started"}`);
    out(`sent     ${counts.map((c) => `${c.state} ${c.n}`).join(", ") || "none"}`);
  }
  const log = agentLogPath();
  if (existsSync(log)) {
    const lines = readFileSync(log, "utf8").trimEnd().split("\n").slice(-5);
    out(`\nLast log lines (${log}):`);
    for (const l of lines) out(`  ${l}`);
  }
  return 0;
}
