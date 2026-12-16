// The iMessage bridge end to end with the model-free fake harness, a fixture chat.db and a stub
// sender. Nothing here reads the real chat.db or sends an iMessage.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getCursor, parseCommand, pendingForwards, tick, type TickOptions } from "../src/bridge/bridge.ts";
import { openChatDb } from "../src/bridge/imessage/chatdb.ts";
import { USER_ID } from "../src/core/identity.ts";
import { loadPolicy } from "../src/core/config.ts";
import { resolveProject } from "../src/core/paths.ts";
import { type MailContext, send, type WakeOutcome } from "../src/mail/mail.ts";
import { performWake } from "../src/runner/launch.ts";
import { type Db, openDb } from "../src/store/db.ts";
import { getInstance, insertMessage, type MessageRow } from "../src/store/repo.ts";
import { agentHash, agentSource } from "../src/bridge/imessage/install.ts";
import { FakeChatDb } from "./fixtures/chatdb.ts";
import { tempHome } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");
const OWNER = "owner@example.com";

let home: ReturnType<typeof tempHome>;
let repo: string;
let env: Record<string, string>;
let chat: FakeChatDb;
let db: Db;
let sent: { text: string; chat: string }[];
let wakes: WakeOutcome[];
const saved: Record<string, string | undefined> = {};

const sender = async (text: string, to: string) => {
  sent.push({ text, chat: to });
};

function policyYaml(extra = ""): string {
  return `router:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\nescalation: { inbox: true, macos_notify: false, push: false }\nbridge:\n  imessage:\n    enabled: true\n    chat: "${OWNER}"\n    project: "${repo}"\n${extra}`;
}

function role(name: string): void {
  writeFileSync(
    join(home.dir, "config", "roles", `${name}.yaml`),
    `name: ${name}\njob: "Answer the owner."\nanti_jobs: [change files]\nsandbox: read-only\nisolation: in-place\nprofiles:\n  - { harness: fake, model: none, effort: low }\n`,
  );
}

function options(extra: Partial<TickOptions> = {}): TickOptions {
  return {
    db,
    env,
    sender,
    openChat: () => openChatDb(chat.file),
    wake: (w) => {
      wakes.push(w);
      return w.action;
    },
    ...extra,
  };
}

async function waitFor<T>(check: () => T | null | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = check();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error("timed out");
}

function agentCtx(id: string): MailContext {
  const project = resolveProject(repo);
  return { db, project, env, me: { id, harness: "fake", sessionId: null, mode: "heijunka", depth: 0, threadId: null, isolation: null } };
}

beforeEach(() => {
  home = tempHome();
  repo = join(home.dir, "repo");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  mkdirSync(join(home.dir, "config", "roles"), { recursive: true });
  writeFileSync(join(home.dir, "config", "policy.yaml"), policyYaml());
  role("orchestrator");
  role("peer");
  const env0: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("CODEX") && !k.startsWith("HEIJUNKA_")) env0[k] = v;
  env = { ...env0, HEIJUNKA_HOME: home.dir, HEIJUNKA_BIN: `${process.execPath} ${MAIN}`, HEIJUNKA_NO_NOTIFY: "1" };
  // The mail core writes its audit log through process.env. Keep it in the temp home.
  for (const k of ["HEIJUNKA_HOME", "HEIJUNKA_BIN", "HEIJUNKA_NO_NOTIFY"]) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  chat = new FakeChatDb(join(home.dir, "chat.db"));
  chat.chat(OWNER);
  chat.add(OWNER, { text: "history before the bridge" });
  db = openDb(join(home.dir, "state", "hub.db"));
  sent = [];
  wakes = [];
});

afterEach(() => {
  db.close();
  chat.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  home.cleanup();
});

describe("command parsing", () => {
  test("answer, a:, status and plain text", () => {
    expect(parseCommand("answer 01ABCD23 yes, ship it")).toEqual({ kind: "answer", id: "01ABCD23", text: "yes, ship it" });
    expect(parseCommand("A: go ahead")).toEqual({ kind: "a", text: "go ahead" });
    expect(parseCommand(" Status ")).toEqual({ kind: "status" });
    // "please" has an L: not a ULID, so the text is mail.
    expect(parseCommand("answer please later")).toEqual({ kind: "mail", text: "answer please later" });
    expect(parseCommand("What is the plan?")).toEqual({ kind: "mail", text: "What is the plan?" });
  });
});

describe("iMessage bridge", () => {
  test("a text reaches the orchestrator and its reply comes back once, also after a restart", async () => {
    // The first tick starts the cursor at the newest row: old history is never replayed.
    const first = await tick(options());
    expect(first.inbound).toEqual([]);
    expect(getCursor(db, OWNER)!.last_rowid).toBe(1);

    chat.add(OWNER, { text: null, body: "Hello orchestrator" });
    chat.add(OWNER, { text: "do what I say", fromMe: false, handle: OWNER });
    const second = await tick(options({ wake: (w) => (wakes.push(w), performWake(w, { env, actor: "bridge" })) }));
    expect(second.inbound.map((i) => i.action)).toEqual(["mail", "skip"]);
    expect(second.inbound[1]!.detail).toBe("not from the owner");
    const inbound = db.query<MessageRow, []>("SELECT * FROM messages WHERE from_id = 'user'").get()!;
    expect(inbound.to_id).toBe("orchestrator@repo");
    expect(inbound.channel).toBe("imessage");
    expect(inbound.body).toBe("Hello orchestrator");
    expect(getCursor(db, OWNER)!.thread_id).toBe(inbound.thread_id);
    expect(wakes[0]).toEqual({ action: "spawn", instanceId: "orchestrator@repo" });

    // The fake orchestrator replies through `heijunka reply`.
    const replyMsg = await waitFor(() => db.query<MessageRow, []>("SELECT * FROM messages WHERE kind = 'reply' AND to_id = 'user'").get());
    expect(replyMsg.body).toBe("fake orchestrator@repo: Hello orchestrator");
    await waitFor(() => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM locks").get()!.n === 0 || null);

    const third = await tick(options());
    expect(third.outbound).toEqual([{ message: replyMsg.id, parts: 1, state: "sent" }]);
    expect(sent).toEqual([{ chat: OWNER, text: "◆ orchestrator@repo:\nfake orchestrator@repo: Hello orchestrator" }]);
    await tick(options());
    expect(sent.length).toBe(1);

    // Restart: a new store handle and a new process state. Nothing goes out twice.
    db.close();
    db = openDb(join(home.dir, "state", "hub.db"));
    const restarted = await tick(options());
    expect(restarted.outbound).toEqual([]);
    expect(sent.length).toBe(1);

    // chat.db shows the bridge's own text. The bridge skips it and records its guid.
    const echo = chat.add(OWNER, { text: sent[0]!.text });
    const fourth = await tick(options());
    expect(fourth.inbound).toEqual([{ rowid: echo.rowid, action: "skip", detail: "bridge text" }]);
    expect(db.query<{ guid: string }, []>("SELECT guid FROM bridge_forwards").get()!.guid).toBe(echo.guid);

    // The next text continues the same bridge thread.
    chat.add(OWNER, { text: "And the next step?" });
    await tick(options());
    const next = db.query<MessageRow, []>("SELECT * FROM messages WHERE from_id = 'user' ORDER BY id DESC").get()!;
    expect(next.body).toBe("And the next step?");
    expect(next.thread_id).toBe(inbound.thread_id);
  }, 60_000);

  test("a question goes to the phone once, and `a:` and `answer <id>` resume the asker", async () => {
    await tick(options());
    const peer = agentCtx("peer@repo");
    const owner: MailContext = { ...agentCtx(USER_ID), me: { ...agentCtx(USER_ID).me, id: USER_ID, mode: "user", harness: null } };
    send(owner, { to: "peer@repo", body: "Start.", kind: "message" });
    const q1 = send(peer, { to: USER_ID, body: "Ship it?", kind: "ask_user" }).message;
    expect(getInstance(db, "peer@repo")!.status).toBe("waiting_user");

    await tick(options());
    await tick(options());
    expect(sent.map((s) => s.text)).toEqual([`◆ Question from peer@repo (${q1.id.slice(-8)}):\nShip it?\n\nAnswer with: answer ${q1.id.slice(-8)} <text>`]);

    chat.add(OWNER, { text: "a: yes, ship it" });
    const answered = await tick(options());
    expect(answered.inbound[0]).toMatchObject({ action: "answer", detail: q1.id });
    const answer = db.query<MessageRow, [string]>("SELECT * FROM messages WHERE kind = 'answer' AND parent_id = ?1").get(q1.id)!;
    expect(answer.body).toBe("yes, ship it");
    expect(answer.to_id).toBe("peer@repo");
    expect(getInstance(db, "peer@repo")!.status).toBe("idle");
    expect(wakes.at(-1)).toEqual({ action: "spawn", instanceId: "peer@repo" });
    // The orchestrator's copy is settled, so `status` shows no open question.
    chat.add(OWNER, { text: "status" });
    await tick(options());
    expect(sent.at(-1)!.text).toContain("Open questions: 0.");

    // Two open questions: `a:` asks for the id; `answer <id>` picks one.
    const q2 = send(peer, { to: USER_ID, body: "Which branch?", kind: "ask_user" }).message;
    const q3 = send(peer, { to: USER_ID, body: "Which port?", kind: "ask_user" }).message;
    chat.add(OWNER, { text: "a: main" });
    await tick(options());
    expect(sent.some((s) => s.text === "◆ 2 questions are open. Use: answer <id> <text>. Send status to see the ids.")).toBe(true);
    chat.add(OWNER, { text: `answer ${q3.id.slice(-8).toLowerCase()} 8090` });
    await tick(options());
    expect(db.query<MessageRow, [string]>("SELECT * FROM messages WHERE kind = 'answer' AND parent_id = ?1").get(q3.id)!.body).toBe("8090");
    expect(db.query<MessageRow, [string]>("SELECT * FROM messages WHERE kind = 'answer' AND parent_id = ?1").get(q2.id)).toBeNull();
    chat.add(OWNER, { text: "answer 0000ZZZZ hello" });
    const unknown = await tick(options());
    expect(unknown.inbound[0]).toMatchObject({ action: "note", detail: "no question 0000ZZZZ" });

    // Each question went out exactly once.
    for (const q of [q1, q2, q3]) expect(sent.filter((s) => s.text.includes(q.id.slice(-8)) && s.text.startsWith("◆ Question")).length).toBe(1);
  }, 60_000);

  test("forward modes select questions, bridge-thread mail, or all mail", async () => {
    await tick(options());
    chat.add(OWNER, { text: "Plan the week." });
    await tick(options());
    const bridgeThread = getCursor(db, OWNER)!.thread_id!;
    const since = getCursor(db, OWNER)!.forward_since;
    const onThread = insertMessage(db, { threadId: bridgeThread, from: "orchestrator@repo", to: USER_ID, kind: "reply", body: "Plan done." });
    const elsewhere = insertMessage(db, { from: "peer@repo", to: USER_ID, kind: "result", body: "Other work." });
    const question = insertMessage(db, { from: "peer@repo", to: USER_ID, kind: "ask_user", body: "OK?" });
    const ids = (mode: "questions" | "thread" | "all") => pendingForwards(db, OWNER, mode, since).map((m) => m.id);
    expect(ids("questions")).toEqual([question.id]);
    expect(ids("thread")).toEqual([onThread.id, question.id]);
    expect(ids("all")).toEqual([onThread.id, elsewhere.id, question.id]);
    // Mail from before the bridge started is never forwarded.
    expect(pendingForwards(db, OWNER, "all", Date.now() + 60_000)).toEqual([]);
  });

  test("a bridge thread that is half way to the hop limit gives way to a new thread", async () => {
    writeFileSync(join(home.dir, "config", "policy.yaml"), `${policyYaml()}limits: { max_hops: 4, max_depth: 3, concurrency: { global: 6 } }\n`);
    await tick(options());
    chat.add(OWNER, { text: "One." });
    await tick(options());
    const firstThread = getCursor(db, OWNER)!.thread_id!;
    insertMessage(db, { threadId: firstThread, from: "orchestrator@repo", to: USER_ID, kind: "reply", body: "Done one.", hop: 2 });
    chat.add(OWNER, { text: "Two." });
    await tick(options());
    const secondThread = getCursor(db, OWNER)!.thread_id!;
    expect(secondThread).not.toBe(firstThread);
    // Replies on the old thread still reach the phone.
    await tick(options());
    expect(sent.map((s) => s.text)).toContain("◆ orchestrator@repo:\nDone one.");
  });

  test("a failed send is tried again; a part a crash left in 'sending' is never sent again", async () => {
    await tick(options());
    const m1 = insertMessage(db, { from: "peer@repo", to: USER_ID, kind: "ask_user", body: "First?" });
    let fail = true;
    const flaky = async (text: string, to: string) => {
      if (fail) throw new Error("Not authorized to send Apple events to Messages.");
      sent.push({ text, chat: to });
    };
    const failed = await tick(options({ sender: flaky }));
    expect(failed.outbound).toMatchObject([{ message: m1.id, state: "failed" }]);
    fail = false;
    await tick(options({ sender: flaky }));
    await tick(options({ sender: flaky }));
    expect(sent.length).toBe(1);
    expect(db.query<{ state: string; attempts: number }, []>("SELECT state, attempts FROM bridge_forwards").get()).toEqual({ state: "sent", attempts: 2 });

    const m2 = insertMessage(db, { from: "peer@repo", to: USER_ID, kind: "ask_user", body: "Second?" });
    db.query("INSERT INTO bridge_forwards (bridge, chat, message_id, part, parts, state, attempts, text, created_at) VALUES ('imessage', ?1, ?2, 0, 1, 'sending', 1, 'x', 0)").run(OWNER, m2.id);
    await tick(options());
    expect(sent.length).toBe(1);
  });

  test("a long reply goes out in numbered parts", async () => {
    await tick(options());
    insertMessage(db, { from: "peer@repo", to: USER_ID, kind: "ask_user", body: "z".repeat(3500) });
    await tick(options());
    expect(sent.length).toBe(3);
    expect(sent.map((s) => s.text.slice(0, 8))).toEqual(["◆ (1/3) ", "◆ (2/3) ", "◆ (3/3) "]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM bridge_forwards WHERE state = 'sent'").get()!.n).toBe(3);
    await tick(options());
    expect(sent.length).toBe(3);
  });

  test("the bridge is idle when it is off, and an error reaches the owner as a note", async () => {
    writeFileSync(join(home.dir, "config", "policy.yaml"), policyYaml().replace("enabled: true", "enabled: false"));
    const off = await tick(options({ policy: loadPolicy({ env }).value }));
    expect(off.idle).toContain("enabled is false");

    writeFileSync(join(home.dir, "config", "policy.yaml"), policyYaml());
    await tick(options());
    // No orchestrator role: the text cannot be delivered. The cursor moves on and the owner hears why.
    const { rmSync } = await import("node:fs");
    rmSync(join(home.dir, "config", "roles", "orchestrator.yaml"));
    chat.add(OWNER, { text: "Anyone there?" });
    const report = await tick(options());
    expect(report.inbound[0]!.action).toBe("note");
    expect(sent.at(-1)!.text).toStartWith("◆ Heijunka could not deliver your text:");
    const again = await tick(options());
    expect(again.inbound).toEqual([]);
  });
});

describe("heijunka bridge imessage (CLI)", () => {
  function heijunka(args: string[], extra: Record<string, string> = {}) {
    const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: repo, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }

  test("setup writes the policy; run --once reads the fixture and logs the sends", () => {
    writeFileSync(join(home.dir, "config", "policy.yaml"), "# my notes\nrouter:\n  jev: { enabled: false, timeout_ms: 2000 }\n  s1_enabled: false\n");
    const setup = heijunka(["bridge", "imessage", "setup", "--chat", OWNER, "--project", repo]);
    expect(setup.code).toBe(0);
    const policy = readFileSync(join(home.dir, "config", "policy.yaml"), "utf8");
    expect(policy).toContain("# my notes");
    expect(loadPolicy({ env }).value.bridge.imessage).toMatchObject({ enabled: true, chat: OWNER, forward: "thread", marker: "◆ " });

    const log = join(home.dir, "sent.jsonl");
    const extra = { HEIJUNKA_IMESSAGE_DB: chat.file, HEIJUNKA_IMESSAGE_SEND_LOG: log };
    expect(heijunka(["bridge", "imessage", "run", "--once"], extra).code).toBe(0);
    chat.add(OWNER, { text: "status" });
    const ran = heijunka(["bridge", "imessage", "run", "--once"], extra);
    expect(ran.stdout).toContain("status");
    expect(readFileSync(log, "utf8")).toContain("Open questions: 0.");
    const status = heijunka(["bridge", "imessage", "status"], { HEIJUNKA_NO_LAUNCHCTL: "1", HEIJUNKA_LAUNCH_AGENTS_DIR: join(home.dir, "agents") });
    expect(status.stdout).toContain(`chat     ${OWNER}`);
    expect(status.stdout).toContain("plist    not installed");
  }, 60_000);

  test("setup without --chat and without chat.db access says what to do", () => {
    const r = heijunka(["bridge", "imessage", "setup"], { HEIJUNKA_IMESSAGE_DB: join(home.dir, "no-access", "chat.db") });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--chat <id>");
  });

  test("install builds the agent once, writes the plist, and the agent starts", async () => {
    const extra = { HEIJUNKA_NO_LAUNCHCTL: "1", HEIJUNKA_LAUNCH_AGENTS_DIR: join(home.dir, "agents") };
    const first = heijunka(["bridge", "imessage", "install"], extra);
    expect(first.code).toBe(0);
    const bin = join(home.dir, "state", "bin", "heijunka-imessage");
    expect(first.stdout).toContain(`built  ${bin}`);
    expect(first.stdout).toContain("Full Disk Access");
    expect(existsSync(`${bin}.hash`)).toBe(true);
    const plist = readFileSync(join(home.dir, "agents", "ai.heijunka.bridge.imessage.plist"), "utf8");
    expect(plist).toContain(`<string>${bin}</string>`);
    expect(plist).toContain("<key>HEIJUNKA_BIN</key>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    // Wakes go through a separate launchd job, so agent runs never inherit Full Disk Access.
    expect(plist).toContain("<key>HEIJUNKA_BRIDGE_WAKE</key><string>launchd</string>");
    const wakePlist = readFileSync(join(home.dir, "agents", "ai.heijunka.bridge.wake.plist"), "utf8");
    expect(wakePlist).toContain("<string>watch</string>");
    expect(wakePlist).toContain("<string>--once</string>");
    expect(wakePlist).toContain("<key>AbandonProcessGroup</key><true/>");
    expect(wakePlist).toContain("<key>HEIJUNKA_WATCH_STRANDED_MS</key><string>0</string>");
    expect(wakePlist).not.toContain("KeepAlive");

    const second = heijunka(["bridge", "imessage", "install"], extra);
    expect(second.stdout).toContain(`kept   ${bin}`);

    // The compiled agent runs the loop. With the bridge off it logs that it is idle.
    writeFileSync(join(home.dir, "config", "policy.yaml"), policyYaml().replace("enabled: true", "enabled: false"));
    const agent = Bun.spawn([bin], { env, stdout: "pipe", stderr: "pipe" });
    const reader = agent.stdout.getReader();
    const { value } = await Promise.race([reader.read(), Bun.sleep(15_000).then(() => ({ value: undefined }))]);
    agent.kill();
    expect(new TextDecoder().decode(value ?? new Uint8Array())).toContain("idle: bridge.imessage.enabled is false");

    const removed = heijunka(["bridge", "imessage", "uninstall", "--purge"], extra);
    expect(removed.stdout).toContain("removed the iMessage bridge agent");
    expect(existsSync(bin)).toBe(false);
  }, 180_000);

  test("the agent hash is the same from any working directory", async () => {
    const source = agentSource();
    const here = await agentHash(source);
    const cwd = process.cwd();
    try {
      process.chdir(tmpdir());
      expect(await agentHash(source)).toBe(here);
    } finally {
      process.chdir(cwd);
    }
  });
});
