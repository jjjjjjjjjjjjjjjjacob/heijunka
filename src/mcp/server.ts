// `heijunka mcp`: a stdio MCP server with the same verbs as the CLI. It is a thin shim: each tool
// calls the mail core. Newline-delimited JSON-RPC 2.0, no SDK dependency.
//
// Identity: HEIJUNKA_INSTANCE for heijunka runs. A session started by hand is found through the
// harness process that started this server (see mail/context.ts).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { formatFindings } from "../core/ste-lint.ts";
import { openContext } from "../mail/context.ts";
import { inbox, type MailContext, MailError, registerSelf, renderMail, reply, send, thread } from "../mail/mail.ts";
import { performWake } from "../runner/launch.ts";
import { completeTask, EVIDENCE_KINDS, type Evidence, getTask, listTasks, parseEvidenceKinds, recordVerdict } from "../tasks/tasks.ts";
import { formatTask, formatTasks } from "../tasks/format.ts";
import { placeTask } from "../tasks/placed.ts";
import { LEASE_KINDS, type LeaseKind, parseDuration } from "../hosts/leases.ts";
import { PREFER_ROLES, type PreferRole } from "../core/schema.ts";
import { acquireLease, type HostCtx, leaseRef, probeHosts, releaseLeaseRef } from "../hosts/access.ts";
import { workloadSpec } from "../hosts/hosts.ts";
import { recentRefusals } from "../hosts/refusals.ts";
import { DEFAULT_TTL_MS, formatHosts, resolveNeeds, resolveWorkload, runPlaced, viewJson } from "../cli/host-commands.ts";
import { type RoutedSendResult, sendRouted } from "../router/send.ts";
import { statusRows, formatStatus } from "../cli/status.ts";
import { drain } from "../mail/mail.ts";
import { loadPolicy } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { mergeSnapshots } from "../programs/merge.ts";
import {
  addTasks,
  answerDecision,
  createProgram,
  decide,
  land,
  listPrograms,
  removeTask,
  setProgram,
  upsertWorkstream,
} from "../programs/programs.ts";
import type { HostStatus } from "../programs/remote.ts";
import { renderProgramHtml, renderProgramText } from "../programs/render-html.ts";
import { renderProgramLinear } from "../programs/render-linear.ts";
import { collectProgram, createProgramFrom } from "../programs/report.ts";
import { buildSnapshot } from "../programs/snapshot.ts";
import { hostLabel, LANDING_STATES, type LandingState, type ProgramStatus, programsForTask } from "../programs/store.ts";
import {
  actorFor,
  decideProposal,
  type Layer,
  LAYERS,
  listMemory,
  listProposals,
  MEMORY_TYPES,
  type MemoryType,
  promoteMemory,
  readMemory,
  writeMemory,
} from "../memory/memory.ts";

const VERSION = "0.1.0";

type Json = Record<string, unknown>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Json;
  handler: (ctx: MailContext, args: Json) => string | Promise<string>;
};

const str = (description: string) => ({ type: "string", description });

const TOOLS: Tool[] = [
  {
    name: "send",
    description:
      "Send a message to another agent or to the owner. Address: <role>, <role>@<project>[#n], an instance id, or user. Write the body in STE. Heijunka wakes the recipient.",
    inputSchema: {
      type: "object",
      properties: {
        to: str("The recipient address, or auto to let the router pick the role."),
        body: str("The message text, in STE."),
        subject: str("A short subject. Optional."),
        urgent: { type: "boolean", description: "Deliver between tool calls, not only at turn boundaries." },
        new_thread: { type: "boolean", description: "Start a new thread instead of the current one." },
        task: { type: "boolean", description: "Send it as a task: work for the recipient to do, not a question." },
        no_escalate: { type: "boolean", description: "Send it to the agent even if heijunka judges that only a human can decide it." },
      },
      required: ["to", "body"],
    },
    handler: async (ctx, args) => {
      const result = await sendRouted(ctx, {
        to: String(args.to),
        body: String(args.body),
        subject: args.subject ? String(args.subject) : null,
        kind: args.task ? "task" : "message",
        priority: args.urgent ? "urgent" : undefined,
        newThread: Boolean(args.new_thread),
        noEscalate: Boolean(args.no_escalate),
      });
      if (result.escalated) return `Heijunka judged that only a human can decide this. It sent your message to the owner as question ${result.message.id}. You wait for the answer.`;
      return sendSummary(ctx, result);
    },
  },
  {
    name: "reply",
    description: "Reply to a message by id. The reply goes to the message sender, in the same thread. Write it in STE.",
    inputSchema: {
      type: "object",
      properties: { id: str("The message id."), body: str("The reply text, in STE.") },
      required: ["id", "body"],
    },
    handler: (ctx, args) => sendSummary(ctx, reply(ctx, String(args.id), String(args.body))),
  },
  {
    name: "inbox",
    description: "Read your new mail. This marks the mail as read. Set all=true to list old mail without claiming it.",
    inputSchema: { type: "object", properties: { all: { type: "boolean", description: "List read mail too." } } },
    handler: (ctx, args) => {
      if (args.all) {
        const rows = inbox(ctx, { all: true });
        return rows.length ? rows.map((m) => `${m.id} [${m.state}] from ${m.from_id}: ${firstLine(m.body)}`).join("\n") : "No mail.";
      }
      const mail = drain(ctx);
      return mail.length ? renderMail(mail) : "No new mail.";
    },
  },
  {
    name: "thread",
    description: "Show every message in a thread. Pass a thread id or any message id in it.",
    inputSchema: { type: "object", properties: { id: str("A thread id or message id.") }, required: ["id"] },
    handler: (ctx, args) => {
      const messages = thread(ctx, String(args.id));
      return messages.length ? renderMail(messages, { heading: false }) : "No such thread.";
    },
  },
  {
    name: "status",
    description: "List heijunka instances and sessions with their state and unread mail.",
    inputSchema: { type: "object", properties: {} },
    handler: (ctx) => formatStatus(statusRows(ctx.db)),
  },
  {
    name: "ask_user",
    description: "Ask the owner a question. Use it only when you cannot continue without a human decision. Write it in STE.",
    inputSchema: { type: "object", properties: { question: str("The question, in STE.") }, required: ["question"] },
    handler: (ctx, args) => sendSummary(ctx, send(ctx, { to: "user", body: String(args.question), kind: "ask_user" })),
  },
  {
    name: "memory_write",
    description:
      "Save a memory as a markdown entry. Default layer role_project: your notes for this project, saved at once. Layer project or role creates a proposal that needs approval. Write it in STE.",
    inputSchema: {
      type: "object",
      properties: {
        name: str("Short name: lowercase words joined by -."),
        description: str("One line that says when the memory is useful."),
        body: str("The memory, in STE."),
        type: { type: "string", enum: [...MEMORY_TYPES] },
        layer: { type: "string", enum: [...LAYERS] },
      },
      required: ["name", "description", "body"],
    },
    handler: (ctx, args) => {
      const policy = loadPolicy({ project: ctx.project, env: ctx.env }).value;
      const result = writeMemory(ctx.db, actorFor(ctx.me.id), ctx.project, {
        name: String(args.name),
        description: String(args.description),
        body: String(args.body),
        type: (args.type as MemoryType | undefined) ?? "fact",
        layer: args.layer as Layer | undefined,
        steMode: policy.messaging.ste,
      }, ctx.env);
      const head = result.file ? `Saved ${result.file}.` : `Proposal ${result.proposalId} waits for approval (${result.layer} layer).`;
      return result.findings.length ? `${head}\nSTE findings:\n${formatFindings(result.findings)}` : head;
    },
  },
  {
    name: "memory_read",
    description: "Read one memory entry by name. The most specific layer wins: role_project, then project, then role.",
    inputSchema: { type: "object", properties: { name: str("The entry name."), layer: { type: "string", enum: [...LAYERS] } }, required: ["name"] },
    handler: (ctx, args) => {
      const entry = readMemory(actorFor(ctx.me.id).role, ctx.project, String(args.name), args.layer as Layer | undefined, ctx.env);
      return entry ? `# ${entry.name} [${entry.layer}, ${entry.type}, ${entry.updated}]\n${entry.description}\n\n${entry.body}` : "No such memory.";
    },
  },
  {
    name: "memory_list",
    description: "List your memory entries in all three layers.",
    inputSchema: { type: "object", properties: {} },
    handler: (ctx) => {
      const entries = listMemory(actorFor(ctx.me.id).role, ctx.project, ctx.env);
      return entries.length ? entries.map((e) => `- [${e.layer}] ${e.name} (${e.type}): ${e.description}`).join("\n") : "No memory yet.";
    },
  },
  {
    name: "memory_promote",
    description: "Propose that one of your role_project entries moves to the project layer (shared) or the role layer (every project).",
    inputSchema: {
      type: "object",
      properties: { name: str("The entry name."), to: { type: "string", enum: ["project", "role"] } },
      required: ["name", "to"],
    },
    handler: (ctx, args) => `Proposal ${promoteMemory(ctx.db, actorFor(ctx.me.id), ctx.project, String(args.name), args.to as "project" | "role", ctx.env)} waits for approval.`,
  },
  {
    name: "memory_proposals",
    description: "List pending memory proposals. The orchestrator approves project proposals. The owner approves role proposals.",
    inputSchema: { type: "object", properties: {} },
    handler: (ctx) => {
      const rows = listProposals(ctx.db);
      return rows.length ? rows.map((r) => `--- ${r.id} ${r.layer} from ${r.proposed_by}\n${r.content.trim()}`).join("\n") : "No pending proposals.";
    },
  },
  {
    name: "memory_decide",
    description: "Approve or reject a memory proposal. The orchestrator can decide project proposals only.",
    inputSchema: {
      type: "object",
      properties: { id: str("The proposal id."), approve: { type: "boolean" } },
      required: ["id", "approve"],
    },
    handler: (ctx, args) => {
      const row = decideProposal(ctx.db, String(args.id), ctx.me.id, Boolean(args.approve));
      return `${row.status} ${row.id}: ${row.target_path}`;
    },
  },
  {
    name: "task_create",
    description:
      "Hand a task to a role with a contract: the brief, the completion condition, and the evidence that proves it. Write tasks run in a git worktree by default and close only after an independent verifier passes them.",
    inputSchema: {
      type: "object",
      properties: {
        to: str("The owner: a role, an instance id, or auto."),
        brief: str("What to do, in STE."),
        done_when: str("The completion condition, in STE."),
        evidence: { type: "array", items: { type: "string", enum: [...EVIDENCE_KINDS] }, description: "Evidence kinds the owner must give." },
        isolation: { type: "string", enum: ["worktree", "in-place"], description: "Override where the owner works." },
        program: str("The program the task joins. Optional: a sub-task joins its parent task's program."),
        workstream: str("The workstream in that program. Optional."),
        linear: str("The task's own Linear issue in that program, for example ENG-124. Optional."),
        host: str("Where the task runs: auto (the host with the most headroom; the default when the policy names hosts) or a host name. Optional."),
        kind: { type: "string", enum: [...LEASE_KINDS], description: "The lease kind. Optional: write roles take heavy, read-only roles take agent." },
        needs: { type: "array", items: { type: "string" }, description: "Required host capabilities (built-in OS/arch/role, tags, or live checks). Optional." },
        workload: str("Named workload profile from heijunka.yml / policy.yaml. Optional."),
        wait: str("Wait duration when no host has room, e.g. 15m or 1h. Optional."),
        gate: { type: "boolean", description: "Mark the task lease as a full gate (one per host at a time). Optional." },
      },
      required: ["to", "brief", "done_when", "evidence"],
    },
    handler: async (ctx, args) => {
      const waitRaw = optional(args.wait);
      const waitMs = waitRaw ? (parseDuration(waitRaw) ?? undefined) : undefined;
      if (waitRaw && waitMs === undefined) throw new Error(`Bad wait "${waitRaw}". Give 15m, 1h or 90s.`);
      const placed = await placeTask(
        ctx,
        {
          to: String(args.to),
          brief: String(args.brief),
          doneWhen: String(args.done_when),
          evidence: parseEvidenceKinds(args.evidence as string[]),
          isolation: (args.isolation as "worktree" | "in-place" | undefined) ?? null,
          program: optional(args.program),
          workstream: optional(args.workstream),
          linear: optional(args.linear),
        },
        {
          host: optional(args.host),
          kind: optional(args.kind) as LeaseKind | undefined,
          needs: Array.isArray(args.needs) ? args.needs.map(String) : undefined,
          workload: optional(args.workload),
          waitMs,
          gate: Boolean(args.gate),
        },
      );
      if (placed.where === "remote") {
        const t = (placed.remote as { task?: { id: string; owner_id: string } }).task;
        return `Task ${t?.id ?? "(unknown id)"} for ${t?.owner_id ?? args.to} on ${placed.host} (lease ${placed.lease}).`;
      }
      const { task, sent } = placed;
      const wake = performWake(sent.wake, { env: ctx.env, actor: ctx.me.id });
      return `Task ${task.id} for ${task.owner_id} (${task.isolation}${task.branch ? `, branch ${task.branch}` : ""})${placed.host ? ` on ${placed.host} (lease ${placed.lease})` : ""}. ${wake}.`;
    },
  },
  {
    name: "task_complete",
    description:
      "Complete a task you own. Give a one-line summary and the evidence: each item has a kind (test-output, screenshot, diff, command-log, url) and a value (inline text, a file path, a URL, or auto for a diff). A write task then goes to an independent verifier.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: str("The task id."),
        summary: str("One line, in STE."),
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: { kind: { type: "string", enum: [...EVIDENCE_KINDS] }, value: { type: "string" } },
            required: ["kind", "value"],
          },
        },
      },
      required: ["task_id", "summary", "evidence"],
    },
    handler: async (ctx, args) => {
      const result = await completeTask(ctx, String(args.task_id), { summary: String(args.summary), evidence: args.evidence as Evidence[] });
      const wake = result.sent ? performWake(result.sent.wake, { env: ctx.env, actor: ctx.me.id }) : "";
      return result.next === "verification"
        ? `Task ${result.task.id} waits for verification by ${result.task.verifier_id}. ${wake}.`
        : `Task ${result.task.id} is closed. ${wake}.`;
    },
  },
  {
    name: "verdict",
    description: "Give the verdict on a task you verify: pass or fail, with the reasons in STE. Only the assigned verifier can call it.",
    inputSchema: {
      type: "object",
      properties: { task_id: str("The task id."), verdict: { type: "string", enum: ["pass", "fail"] }, reasons: str("Why, in STE.") },
      required: ["task_id", "verdict", "reasons"],
    },
    handler: async (ctx, args) => {
      const result = await recordVerdict(ctx, String(args.task_id), args.verdict as "pass" | "fail", String(args.reasons));
      if (result.sent) performWake(result.sent.wake, { env: ctx.env, actor: ctx.me.id });
      return `Task ${result.task.id} is ${result.task.status}.`;
    },
  },
  {
    name: "task_list",
    description: "List open tasks in this project with owner, verifier, state, and branch.",
    inputSchema: { type: "object", properties: { all: { type: "boolean" } } },
    handler: (ctx, args) => formatTasks(listTasks(ctx.db, { open: !args.all, projectKey: ctx.project.key })),
  },
  {
    name: "task_show",
    description: "Show one task: the contract, the evidence, and the verdict.",
    inputSchema: { type: "object", properties: { task_id: str("The task id.") }, required: ["task_id"] },
    handler: (ctx, args) => {
      const task = getTask(ctx.db, String(args.task_id));
      return task ? formatTask(task, programsForTask(ctx.db, task.id)) : "No such task.";
    },
  },
  ...hostTools(),
  ...programTools(),
];

function mcpHostCtx(ctx: MailContext): HostCtx & { policy: ReturnType<typeof loadPolicy>["value"] } {
  const policy = loadPolicy({ project: ctx.project, env: ctx.env }).value;
  ctx.policy = policy;
  const env = ctx.env ?? process.env;
  return { mail: ctx, db: ctx.db, policy, env, holder: `${ctx.me.id} on ${hostLabel(env)}` };
}

/** Compute-placement MCP tools: hosts, lease_acquire, lease_release, run. */
function hostTools(): Tool[] {
  return [
    {
      name: "hosts",
      description: "Probe configured fleet hosts for load, free memory, leases, simulators, queues, and capabilities.",
      inputSchema: {
        type: "object",
        properties: {
          host: str("Probe only this named host. Optional."),
          caps: { type: "boolean", description: "Probe and display configured capability checks alongside built-in capabilities." },
          json: { type: "boolean", description: "Return structured JSON instead of a table." },
        },
      },
      handler: async (ctx, args) => {
        const hctx = mcpHostCtx(ctx);
        const hasChecks = Object.keys(hctx.policy.capabilities.checks).length > 0;
        const probeChecks = (args.caps || args.json) && hasChecks ? hctx.policy.capabilities.checks : undefined;
        const views = await probeHosts(hctx, optional(args.host), probeChecks);
        const refusals = recentRefusals(hctx.db, Date.now() - 3_600_000);
        return args.json ? JSON.stringify({ hosts: views.map(viewJson), refusals }, null, 2) : formatHosts(views, refusals, { showCaps: Boolean(args.caps) });
      },
    },
    {
      name: "lease_acquire",
      description: "Acquire a compute lease on the best available host (or a named host) for heavy, sim, agent, check, or dev work.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...LEASE_KINDS], description: "Lease kind. Optional when workload is set." },
          workload: str("Named workload profile from heijunka.yml / policy.yaml. Optional."),
          host: str("Target host name or auto (default)."),
          needs: { type: "array", items: { type: "string" }, description: "Required host capabilities. Optional." },
          ttl: str("Lease TTL duration, e.g. 2h or 30m. Optional."),
          label: str("Human-readable label for the lease. Optional."),
          wait: str("Wait duration when no host has room, e.g. 15m. Optional."),
          gate: { type: "boolean", description: "Acquire as a full gate (one per host at a time). Optional." },
          landing: { type: "boolean", description: "Acquire as a landing (goes first; requires named host). Optional." },
          prefer: { type: "string", enum: [...PREFER_ROLES], description: "Host role affinity preference. Optional." },
          port: { type: "number", description: "Optional port number tracked for dev leases." },
        },
      },
      handler: async (ctx, args) => {
        const hctx = mcpHostCtx(ctx);
        const wl = resolveWorkload(hctx.policy, optional(args.workload));
        if (wl && "error" in wl) throw new Error(wl.error);
        const spec = wl ? workloadSpec(wl) : null;
        const kind = (optional(args.kind) as LeaseKind | undefined) ?? spec?.kind;
        if (!kind) throw new Error(`Give kind (${LEASE_KINDS.join(", ")}) or workload.`);
        const asked = Array.isArray(args.needs) ? args.needs.map(String) : [];
        const needsRes = resolveNeeds(hctx.policy, asked, kind, [], wl?.needs ?? []);
        if ("error" in needsRes) throw new Error(needsRes.error);
        const ttlRaw = optional(args.ttl);
        const ttlMs = ttlRaw ? parseDuration(ttlRaw) : DEFAULT_TTL_MS;
        if (!ttlMs) throw new Error(`Bad ttl "${ttlRaw}".`);
        const waitRaw = optional(args.wait) ?? wl?.wait ?? (hctx.policy.runs.default_wait || undefined);
        const waitMs = waitRaw ? (parseDuration(waitRaw) ?? 0) : 0;
        const res = await acquireLease(hctx, {
          kind,
          host: optional(args.host) ?? "auto",
          ttlMs,
          holder: hctx.holder,
          label: optional(args.label) ?? wl?.name ?? null,
          waitMs,
          inQueue: Boolean(wl?.queue),
          landing: Boolean(args.landing),
          gate: Boolean(args.gate) || Boolean(spec?.gate),
          needs: needsRes.checks,
          allNeeds: needsRes.allNeeds,
          costCores: spec?.cost?.cores,
          costMemGib: spec?.cost?.mem_gib,
          exclusive: spec?.exclusive === "host" ? "host" : undefined,
          port: typeof args.port === "number" ? args.port : wl?.port,
          prefer: (optional(args.prefer) as PreferRole | undefined) ?? wl?.prefer,
        });
        if (!res.ok) throw new Error(res.error);
        return JSON.stringify({
          ok: true,
          ref: leaseRef(res.lease),
          host: res.lease.host,
          lease: res.lease,
          headroom: res.admission.ok ? res.admission.headroom : null,
        });
      },
    },
    {
      name: "lease_release",
      description: "Release a compute lease by ref (<id>@<host>). Idempotent.",
      inputSchema: {
        type: "object",
        properties: { ref: str("The lease ref, <id>@<host>.") },
        required: ["ref"],
      },
      handler: async (ctx, args) => {
        const hctx = mcpHostCtx(ctx);
        const ref = String(args.ref);
        const r = await releaseLeaseRef(hctx, ref, hctx.holder);
        if (r.error) throw new Error(`${r.host}: ${r.error}`);
        return r.released ? `Released ${ref}.` : `Lease ${ref} is already gone.`;
      },
    },
    {
      name: "run",
      description:
        "Run a command placed on the best available host under a compute lease, then release. Supports workloads, capability needs, commits/snapshots, and warm worktree pooling.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "array", items: { type: "string" }, description: "Argv to execute, e.g. ['bun', 'run', 'test']." },
          dir: str("Working directory / repository path. Defaults to this project's root."),
          kind: { type: "string", enum: [...LEASE_KINDS], description: "Lease kind override. Optional." },
          workload: str("Named workload profile from heijunka.yml. Optional."),
          host: str("Target host name or auto. Optional."),
          lease: str("Existing live lease ref (<id>@<host>) to run under. Optional."),
          commit: str("Git rev to run in a clean/pooled worktree. Optional."),
          snapshot: { type: "boolean", description: "Run a snapshot of the current worktree on the chosen host. Optional." },
          needs: { type: "array", items: { type: "string" }, description: "Required host capabilities. Optional." },
          wait: str("Wait duration when no host has room, e.g. 15m. Optional."),
          gate: { type: "boolean", description: "Run as a full gate. Optional." },
          label: str("Label for the lease. Optional."),
          in_queue: { type: "boolean", description: "Rank hosts by work queue length first. Optional." },
          prefer: { type: "string", enum: [...PREFER_ROLES], description: "Host role affinity preference. Optional." },
        },
        required: ["command"],
      },
      handler: async (ctx, args) => {
        const command = Array.isArray(args.command) ? args.command.map(String) : [];
        if (!command.length) throw new Error("Give a non-empty command array.");
        const res = await runPlaced({
          command,
          dir: optional(args.dir) ?? ctx.project.root,
          kind: optional(args.kind) as LeaseKind | undefined,
          workload: optional(args.workload),
          host: optional(args.host),
          lease: optional(args.lease),
          commit: optional(args.commit),
          snapshot: Boolean(args.snapshot),
          needs: Array.isArray(args.needs) ? args.needs.map(String) : undefined,
          wait: optional(args.wait),
          gate: Boolean(args.gate),
          label: optional(args.label),
          inQueue: Boolean(args.in_queue),
          prefer: optional(args.prefer) as PreferRole | undefined,
          env: ctx.env,
        });
        return JSON.stringify(res);
      },
    },
  ];
}

/** An optional string argument: absent, null and "" all mean "not given". */
function optional(value: unknown): string | undefined {
  return value === undefined || value === null || value === "" ? undefined : String(value);
}

/** Sub-plan 17: programs, landing events, owner decisions, the progress page. 1:1 with `heijunka program` and `heijunka report`. */
function programTools(): Tool[] {
  const short = (id: string) => id.slice(-8).toLowerCase();
  const ids = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return [
    {
      name: "program_create",
      description: "Create a program: tasks in workstreams, with one progress page. Give from (an ssh host) to copy the program from the hub on another Mac.",
      inputSchema: {
        type: "object",
        properties: {
          name: str("The program name: lowercase letters, digits and -."),
          title: str("A title. Optional."),
          goal: str("The goal, in STE. Optional."),
          integration: str("The git ref that merged work reaches, for example integration/v3. Optional."),
          from: str("An ssh host. Copy the program from the hub on that Mac. Optional."),
        },
        required: ["name"],
      },
      handler: async (ctx, args) => {
        const input = { name: String(args.name), title: optional(args.title), goal: optional(args.goal), integration: optional(args.integration) };
        const from = optional(args.from);
        if (from) {
          const { program, workstreams } = await createProgramFrom(ctx.db, ctx.me.id, input, { host: from, env: ctx.env });
          return `Program ${program.name} (${program.id}) copied from ${from} with ${workstreams.length} workstreams.`;
        }
        const program = createProgram(ctx.db, ctx.me.id, input);
        return `Program ${program.name} (${program.id}).`;
      },
    },
    {
      name: "program_list",
      description: "List programs. Set all=true to show archived programs too.",
      inputSchema: { type: "object", properties: { all: { type: "boolean" } } },
      handler: (ctx, args) => {
        const rows = listPrograms(ctx.db, { all: Boolean(args.all) });
        return rows.length ? rows.map((p) => `${p.name} (${p.status})${p.title ? `: ${p.title}` : ""}`).join("\n") : "No programs.";
      },
    },
    {
      name: "program_show",
      description: "Show one program on this hub: open owner decisions, the board per workstream, landing state, and what is live where.",
      inputSchema: { type: "object", properties: { name: str("The program name.") }, required: ["name"] },
      handler: async (ctx, args) => {
        const snapshot = await buildSnapshot(ctx.db, String(args.name), { host: hostLabel(ctx.env) });
        return snapshot.program ? renderProgramText(mergeSnapshots(snapshot, [])) : `No program "${String(args.name)}".`;
      },
    },
    {
      name: "program_set",
      description: "Change a program's title, goal, integration ref, status, or the artifact reference of its published page.",
      inputSchema: {
        type: "object",
        properties: {
          name: str("The program name."),
          title: str("The title."),
          goal: str("The goal, in STE."),
          integration: str("The integration git ref."),
          status: { type: "string", enum: ["active", "done", "archived"] },
          artifact: str("The Artifact id or URL of the published progress page."),
          linear: str("The Linear issue that tracks the program: an id like ENG-123, a linear.app issue URL, or none."),
        },
        required: ["name"],
      },
      handler: (ctx, args) => {
        const program = setProgram(ctx.db, String(args.name), {
          title: optional(args.title),
          goal: optional(args.goal),
          integration_branch: optional(args.integration),
          status: optional(args.status) as ProgramStatus | undefined,
          artifact_ref: optional(args.artifact),
          linear_ref: optional(args.linear),
        });
        return `Program ${program.name} is ${program.status}.${program.linear_ref ? ` Linear: ${program.linear_ref}.` : ""}`;
      },
    },
    {
      name: "program_workstream",
      description: "Create a workstream in a program, or change it. A second call with the same name changes only the fields given.",
      inputSchema: {
        type: "object",
        properties: {
          program: str("The program name."),
          name: str("The workstream name: lowercase letters, digits and -."),
          title: str("A title. Optional."),
          position: { type: "number", description: "Board order. Optional." },
          integration: str("The integration git ref of this workstream. It overrides the program's ref. Optional."),
        },
        required: ["program", "name"],
      },
      handler: (ctx, args) => {
        const row = upsertWorkstream(ctx.db, String(args.program), {
          name: String(args.name),
          title: optional(args.title),
          position: typeof args.position === "number" ? args.position : undefined,
          integration: optional(args.integration),
        });
        return `Workstream ${String(args.program)}/${row.name} at position ${row.position}.`;
      },
    },
    {
      name: "program_add",
      description: "Add tasks to a program. A task on another Mac needs its full id and host (the ssh host of that Mac).",
      inputSchema: {
        type: "object",
        properties: {
          program: str("The program name."),
          task_ids: { type: "array", items: { type: "string" }, description: "Task ids. A local task accepts the last 8 characters." },
          workstream: str("The workstream. Optional."),
          host: str("The ssh host of the Mac that holds the tasks. Only for tasks on another Mac."),
          linear: str("The tasks' own Linear issue, for example ENG-124, or none. Optional."),
        },
        required: ["program", "task_ids"],
      },
      handler: (ctx, args) => {
        const rows = addTasks(ctx.db, ctx.me.id, String(args.program), ids(args.task_ids), {
          workstream: optional(args.workstream),
          host: optional(args.host),
          linear: optional(args.linear),
        });
        return `Added ${rows.map((m) => m.task_id).join(", ")} to ${String(args.program)}.`;
      },
    },
    {
      name: "program_remove",
      description: "Remove a task from a program.",
      inputSchema: { type: "object", properties: { program: str("The program name."), task_id: str("The task id.") }, required: ["program", "task_id"] },
      handler: (ctx, args) =>
        removeTask(ctx.db, String(args.program), String(args.task_id)) ? `Removed ${String(args.task_id)}.` : `Task ${String(args.task_id)} is not in ${String(args.program)}.`,
    },
    {
      name: "program_land",
      description:
        "Record a landing event: built, reviewed, merged, dev or live. Use it for a deploy (dev, live) or a squash merge. Set undo=true to take a state back.",
      inputSchema: {
        type: "object",
        properties: {
          task_ids: { type: "array", items: { type: "string" } },
          state: { type: "string", enum: [...LANDING_STATES] },
          where: str("The branch for merged, or the environment for dev and live."),
          ref: str("A commit sha or a URL. Optional."),
          note: str("A note. Optional."),
          undo: { type: "boolean" },
        },
        required: ["task_ids", "state"],
      },
      handler: (ctx, args) => {
        const rows = land(ctx.db, ctx.me.id, ids(args.task_ids), args.state as LandingState, {
          target: optional(args.where),
          ref: optional(args.ref),
          note: optional(args.note),
          undo: Boolean(args.undo),
        });
        return rows.map((r) => `${r.undo ? "Took back" : "Recorded"} ${r.state} for ${r.task_id}${r.target ? ` at ${r.target}` : ""}.`).join("\n");
      },
    },
    {
      name: "program_decide",
      description:
        "Record a decision that the owner must make, with your recommended answer. ask=true also sends it to the owner as a question. message_id links an existing owner question; a second call updates the recommendation. Do not answer it yourself.",
      inputSchema: {
        type: "object",
        properties: {
          program: str("The program name."),
          question: str("The question, in STE. Optional with message_id."),
          recommend: str("Your recommended answer, in STE."),
          workstream: str("The workstream. Optional."),
          task_id: str("The task. Optional."),
          ask: { type: "boolean", description: "Send the question to the owner." },
          message_id: str("The id of an ask_user question to link."),
        },
        required: ["program"],
      },
      handler: (ctx, args) => {
        const d = decide(ctx, String(args.program), {
          question: optional(args.question),
          recommend: optional(args.recommend),
          workstream: optional(args.workstream),
          taskId: optional(args.task_id),
          ask: Boolean(args.ask),
          messageId: optional(args.message_id),
        });
        return `Decision ${short(d.id)} (${d.status}) in ${String(args.program)}${d.message_id ? `, linked to question ${d.message_id}` : ""}.`;
      },
    },
    {
      name: "program_answer",
      description:
        "Record the owner's answer to a decision, or drop it with a reason. Only the owner or the orchestrator can call it. The orchestrator relays the owner's words; it never decides. A linked question goes to the asking agent, which resumes.",
      inputSchema: {
        type: "object",
        properties: { decision_id: str("The decision id."), answer: str("The owner's answer."), drop_reason: str("Why the decision is dropped.") },
        required: ["decision_id"],
      },
      handler: (ctx, args) => {
        const drop = optional(args.drop_reason);
        const answer = optional(args.answer);
        if (!drop && !answer) throw new Error("Give answer or drop_reason.");
        const result = answerDecision(ctx, String(args.decision_id), drop ? { drop } : { answer: answer! });
        const wake = result.sent ? ` ${performWake(result.sent.wake, { env: ctx.env, actor: ctx.me.id })}.` : "";
        return `Decision ${short(result.id)} is ${result.status}.${wake}`;
      },
    },
    {
      name: "program_report",
      description:
        "Write the progress page of a program: one self-contained HTML file. remote lists the ssh hosts of other Macs to merge. Returns the file path, the host status and the open decision count. With linear_md=true it writes no file and returns the Linear state block for the program's Linear issue.",
      inputSchema: {
        type: "object",
        properties: {
          program: str("The program name."),
          html: str("The output file. Default: <heijunka state>/reports/<program>.html."),
          remote: { type: "array", items: { type: "string" }, description: "ssh hosts of other Macs." },
          linear_md: { type: "boolean", description: "Return the Linear markdown state block instead of writing the page." },
        },
        required: ["program"],
      },
      handler: async (ctx, args) => {
        const name = String(args.program);
        const result = await collectProgram(ctx.db, name, { host: hostLabel(ctx.env), remotes: ids(args.remote), env: ctx.env });
        const hosts: HostStatus[] = [{ host: result.local.host, ok: true }, ...result.remotes.map((r) => r.status)];
        const hostLine = `Hosts: ${hosts.map((h) => (h.ok ? `${h.host} ok` : `${h.host} failed (${h.error})`)).join(", ")}.`;
        if (!result.view) return `No reachable hub holds program "${name}". ${hostLine}`;
        if (args.linear_md) return renderProgramLinear(result.view, { now: result.local.generated_at });
        const file = resolve(optional(args.html) ?? join(paths(ctx.env).state, "reports", `${name}.html`));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, renderProgramHtml(result.view, { now: result.local.generated_at, command: `program_report ${name}` }));
        const open = result.view.decisions.filter((d) => d.status === "open").length;
        return [`Wrote ${file}.`, hostLine, `Open decisions: ${open}.`].join("\n");
      },
    },
  ];
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

function sendSummary(ctx: MailContext, result: ReturnType<typeof send> & Partial<RoutedSendResult>): string {
  const wake = performWake(result.wake, { env: ctx.env, actor: ctx.me.id });
  const lines = [`Sent ${result.message.id} to ${result.recipient} (thread ${result.message.thread_id}). ${wake}.`];
  if (result.route) lines.push(`Route: ${result.route.role} on ${result.route.harness}/${result.route.modelAlias} at ${result.route.effort} effort.`);
  if (result.memoryAnswer) lines.push(`Triage answered from memory: ${result.memoryAnswer.body}`);
  if (result.findings.length) {
    lines.push("STE findings. Fix them in your next message:");
    lines.push(formatFindings(result.findings));
  }
  return lines.join("\n");
}

function respond(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id: unknown, code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

export async function handleRequest(ctxFactory: () => MailContext, request: Json): Promise<void> {
  const id = request.id;
  const method = String(request.method ?? "");
  const params = (request.params ?? {}) as Json;
  // Notifications have no id and get no response.
  if (id === undefined || id === null) return;
  switch (method) {
    case "initialize":
      respond(id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "heijunka", version: VERSION },
        instructions: "heijunka mail between agents. Write every message in ASD-STE100 (Simplified Technical English).",
      });
      return;
    case "ping":
      respond(id, {});
      return;
    case "tools/list":
      respond(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      return;
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) {
        fail(id, -32602, `Unknown tool ${String(params.name)}`);
        return;
      }
      try {
        const text = await tool.handler(ctxFactory(), (params.arguments ?? {}) as Json);
        respond(id, { content: [{ type: "text", text }] });
      } catch (error) {
        const message =
          (error as MailError).findings?.length
            ? `${(error as MailError).message}\n${formatFindings((error as MailError).findings)}`
            : (error as Error).message;
        respond(id, { content: [{ type: "text", text: message }], isError: true });
      }
      return;
    }
    default:
      fail(id, -32601, `Method not found: ${method}`);
  }
}

export async function mcpMain(): Promise<number> {
  let ctx: MailContext | null = null;
  // Resolve identity lazily, on the first tool call, so `initialize` stays fast. Re-resolve when
  // the env does not name the instance: a Claude /clear starts a new session in the same process.
  const ctxFactory = () => {
    if (!ctx || !process.env.HEIJUNKA_INSTANCE) {
      const next = openContext({ ancestry: true, db: ctx?.db });
      registerSelf(next);
      ctx = next;
    }
    return ctx;
  };
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let request: Json;
    try {
      request = JSON.parse(line) as Json;
    } catch {
      fail(null, -32700, "Parse error");
      continue;
    }
    // Requests run one at a time, in order. A slow routed send holds later calls.
    await handleRequest(ctxFactory, request);
  }
  return 0;
}

export { VERSION as MCP_VERSION, TOOLS };
