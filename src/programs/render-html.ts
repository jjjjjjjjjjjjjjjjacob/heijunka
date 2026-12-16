// The progress page of one program (sub-plan 17, §6c), and its text form for `program show`.
// One self-contained HTML file: inline style only. No script, no link, no imported style, no
// url(), no web font. Briefs, verdicts and questions come from agents, so every value is escaped.
// Pure: the same view and `now` always give the same page.

import { refusalLine } from "../hosts/refusals.ts";
import { BOARD_COLUMNS, type BoardColumn, type LandingCell, type ProgramView, type TaskView } from "./merge.ts";
import { LANDING_STATES, type LandingState } from "./store.ts";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]!);

const short = (id: string) => id.slice(-8).toLowerCase();
const firstLine = (text: string | null | undefined) => (text ?? "").trim().split("\n")[0] ?? "";
/** UTC, to the minute: "2026-10-19 14:03". */
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const shortRef = (ref: string | null) => (ref && /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 8) : (ref ?? ""));

function age(ms: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

const COLUMN_TITLES: Record<BoardColumn, string> = {
  queued: "Queued",
  working: "Working",
  in_review: "In review",
  blocked: "Blocked",
  done: "Done",
  dropped: "Dropped",
  unknown: "Unknown",
};
const BOARD_OPEN: BoardColumn[] = ["queued", "working", "in_review", "blocked", "done"];
const BOARD_FOLDED: BoardColumn[] = ["dropped", "unknown"];

type Stream = { name: string | null; title: string; integration: string | null; tasks: TaskView[] };

/** Workstreams in board order, then "No workstream" when a task has none. */
function streamsOf(view: ProgramView): Stream[] {
  const streams: Stream[] = view.workstreams.map((w) => ({ name: w.name, title: w.title || w.name, integration: w.integration_branch, tasks: [] }));
  const byName = new Map(streams.map((s) => [s.name, s]));
  const none: Stream = { name: null, title: "No workstream", integration: null, tasks: [] };
  for (const t of view.tasks) {
    let stream = t.workstream ? byName.get(t.workstream) : none;
    if (!stream) {
      stream = { name: t.workstream, title: t.workstream!, integration: null, tasks: [] };
      byName.set(t.workstream, stream);
      streams.push(stream);
    }
    stream.tasks.push(t);
  }
  return none.tasks.length ? [...streams, none] : streams;
}

const verdictWord = (t: TaskView) => (t.task?.verdict ? (t.task.verdict.split(":")[0] ?? "") : "");
const isReadOnly = (t: TaskView) => t.task?.sandbox === "read-only";

function hostChips(view: ProgramView): string {
  return view.hosts
    .map((h) => `<li class="chip ${h.ok ? "ok" : "bad"}">${esc(h.host)}${h.ok ? (h.schema_version !== undefined ? ` · v${h.schema_version}` : "") : `: ${esc(h.error ?? "failed")}`}</li>`)
    .join("");
}

function banners(view: ProgramView): string {
  const lines = [
    ...view.hosts.filter((h) => !h.ok).map((h) => `${h.host} did not answer (${h.error ?? "failed"}). Its tasks show as Unknown.`),
    ...view.warnings,
  ];
  return lines.map((l) => `<p class="banner">⚠ ${esc(l)}</p>`).join("\n");
}

function decisionCard(d: ProgramView["decisions"][number], now: number): string {
  const facts = [
    d.workstream ? `workstream <code>${esc(d.workstream)}</code>` : "",
    d.task_id ? `task <code>${esc(short(d.task_id))}</code>` : "",
    `asked by ${esc(d.asked_by)}`,
    `${esc(age(d.created_at, now))} ago`,
    `on ${esc(d.host)}`,
  ].filter(Boolean);
  return `<article class="decision">
<p class="question">${esc(d.question)}</p>
<p class="recommend">${d.recommended ? `Recommended: <b>${esc(d.recommended)}</b>` : "<i>No recommendation yet.</i>"}</p>
<p class="facts">${facts.join(" · ")}</p>
<pre class="command">heijunka program answer ${esc(short(d.id))} "&lt;answer&gt;"</pre>
</article>`;
}

function taskCard(t: TaskView): string {
  const fix = t.task && t.task.fail_count > 0 && t.column !== "done" ? ` <span class="badge">fix ${t.task.fail_count}</span>` : "";
  const brief = t.task ? firstLine(t.task.brief) : "No reachable hub holds this task.";
  const who = t.task ? `${esc(t.task.owner_id)} · ${esc(t.host)}` : "";
  const warn = t.warnings.length ? `<p class="warn">⚠ ${esc(t.warnings.join("; "))}</p>` : "";
  return `<article class="card"><p class="id"><code>${esc(short(t.id))}</code>${fix}</p><p class="brief">${esc(brief)}</p>${who ? `<p class="who">${who}</p>` : ""}${warn}</article>`;
}

function boardColumn(column: BoardColumn, tasks: TaskView[]): string {
  const own = tasks.filter((t) => t.column === column);
  return `<div class="col col-${column}"><h4>${COLUMN_TITLES[column]} <span class="n">${own.length}</span></h4>${own.map(taskCard).join("")}</div>`;
}

function board(streams: Stream[]): string {
  return streams
    .map((s) => {
      const folded = s.tasks.filter((t) => BOARD_FOLDED.includes(t.column));
      return `<div class="stream">
<h3>${esc(s.title)}${s.name ? ` <code>${esc(s.name)}</code>` : ""}</h3>
<div class="columns">${BOARD_OPEN.map((c) => boardColumn(c, s.tasks)).join("")}</div>${
        folded.length
          ? `\n<details><summary>${BOARD_FOLDED.map((c) => `${COLUMN_TITLES[c]} (${s.tasks.filter((t) => t.column === c).length})`).join(" · ")}</summary><div class="columns">${BOARD_FOLDED.map((c) => boardColumn(c, s.tasks)).join("")}</div></details>`
          : ""
      }
</div>`;
    })
    .join("\n");
}

function landingCell(t: TaskView, state: LandingState): string {
  const cell: LandingCell | null = t.landing[state];
  if (!cell) return state === "reviewed" && isReadOnly(t) ? `<td class="na">n/a</td>` : `<td class="none">—</td>`;
  const where = [cell.target, shortRef(cell.ref)].filter(Boolean).map((v) => esc(v)).join(" ");
  const title = [cell.note, `${cell.source} on ${cell.host}`].filter(Boolean).join(" · ");
  if (!cell.on) return `<td class="undone" title="${esc(title)}"><s>${esc(stamp(cell.at))}</s><br>taken back</td>`;
  return `<td class="${cell.source === "git" ? "on git" : "on"}" title="${esc(title)}">${esc(stamp(cell.at))}${where ? `<br>${where}` : ""}</td>`;
}

function landingTable(stream: Stream): string {
  const rows = stream.tasks.map((t) => {
    const gap = t.warnings.length ? ` <span class="warn" title="${esc(t.warnings.join("; "))}">⚠</span>` : "";
    const word = verdictWord(t);
    const verdict = word
      ? `${esc(word)}${t.task?.verifier_id ? ` · ${esc(t.task.verifier_id)}` : ""}${t.task?.verified_head ? ` · ${esc(t.task.verified_head.slice(0, 8))}` : ""}`
      : "—";
    return `<tr><td><code>${esc(short(t.id))}</code>${gap} ${esc(firstLine(t.task?.brief) || "(unknown)")}</td><td>${esc(t.task?.owner_id ?? "—")}</td><td>${verdict}</td>${LANDING_STATES.map((s) => landingCell(t, s)).join("")}</tr>`;
  });
  return `<h3>${esc(stream.title)}${stream.name ? ` <code>${esc(stream.name)}</code>` : ""}</h3>
<table><thead><tr><th>Task</th><th>Owner</th><th>Verdict</th>${LANDING_STATES.map((s) => `<th>${s}</th>`).join("")}</tr></thead>
<tbody>${rows.join("\n")}</tbody></table>`;
}

function liveSection(view: ProgramView): string {
  if (!view.live.length) return `<p class="empty">Nothing is merged, on dev or live yet.</p>`;
  const briefs = new Map(view.tasks.map((t) => [t.id, firstLine(t.task?.brief)]));
  const heading = { live: "Live", dev: "On dev", merged: "Merged" } as const;
  return (["live", "dev", "merged"] as const)
    .filter((state) => view.live.some((g) => g.state === state))
    .map((state) => {
      const groups = view.live.filter((g) => g.state === state);
      return `<h3>${heading[state]}</h3>\n${groups
        .map(
          (g) =>
            `<h4>${state === "merged" ? "Merged into " : ""}${esc(g.target)}</h4><ul>${g.tasks.map((id) => `<li><code>${esc(short(id))}</code> ${esc(briefs.get(id) ?? "")}</li>`).join("")}</ul>`,
        )
        .join("\n")}`;
    })
    .join("\n");
}

function closedDecisions(view: ProgramView, now: number): string {
  const closed = view.decisions.filter((d) => d.status !== "open");
  if (!closed.length) return "";
  return `<section id="answered"><details><summary>Answered and dropped decisions (${closed.length})</summary>
${closed
  .map(
    (d) =>
      `<article class="decision closed"><p class="question">${esc(d.question)}</p><p>${d.status === "answered" ? "Answer" : "Dropped"}: <b>${esc(d.answer)}</b></p><p class="facts">${esc(d.status)} by ${esc(d.answered_by ?? "?")} · ${esc(age(d.answered_at ?? d.updated_at, now))} ago · on ${esc(d.host)}</p></article>`,
  )
  .join("\n")}
</details></section>`;
}

function sources(view: ProgramView, command: string | undefined): string {
  const hosts = view.hosts
    .map((h) => `<tr><td>${esc(h.host)}</td><td>${h.ok ? "ok" : esc(h.error ?? "failed")}</td><td>${h.schema_version ?? "—"}</td><td>${h.generated_at ? esc(stamp(h.generated_at)) : "—"}</td></tr>`)
    .join("");
  const named = [
    view.program.integration_branch ? `program: <code>${esc(view.program.integration_branch)}</code>` : "",
    ...view.workstreams.filter((w) => w.integration_branch).map((w) => `${esc(w.name)}: <code>${esc(w.integration_branch)}</code>`),
  ].filter(Boolean);
  const refs = view.refs.map((r) => `<li>${esc(r.host)} · ${esc(r.project ?? "?")} · <code>${esc(r.ref)}</code> at ${r.sha ? `<code>${esc(r.sha.slice(0, 8))}</code>` : "missing"}</li>`);
  return `<footer id="sources">
<h2>Sources</h2>
<table><thead><tr><th>Host</th><th>Status</th><th>Schema</th><th>Snapshot (UTC)</th></tr></thead><tbody>${hosts}</tbody></table>
<p>Integration refs: ${named.length ? named.join(" · ") : "none"}</p>${refs.length ? `\n<ul>${refs.join("")}</ul>` : ""}
${command ? `<p>Made by: <code>${esc(command)}</code></p>` : ""}
</footer>`;
}

const STYLE = `
:root { color-scheme: light dark; --bg: #fafaf9; --fg: #1c1917; --muted: #78716c; --card: #ffffff; --line: #e7e5e4; --accent: #2563eb; --ok: #15803d; --bad: #b91c1c; --warn: #fef3c7; --warn-fg: #92400e; }
@media (prefers-color-scheme: dark) { :root { --bg: #1c1917; --fg: #f5f5f4; --muted: #a8a29e; --card: #292524; --line: #44403c; --accent: #60a5fa; --ok: #4ade80; --bad: #f87171; --warn: #451a03; --warn-fg: #fcd34d; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 1200px; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
h1 { margin: 0 0 4px; font-size: 26px; } h2 { margin: 32px 0 12px; font-size: 19px; border-bottom: 1px solid var(--line); padding-bottom: 4px; } h3 { margin: 20px 0 8px; font-size: 16px; } h4 { margin: 0 0 8px; font-size: 13px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
code, pre { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
.goal { margin: 0 0 6px; font-size: 15px; } .meta, .facts, .who, .empty { color: var(--muted); }
.hosts, .counts { list-style: none; padding: 0; margin: 8px 0; display: flex; flex-wrap: wrap; gap: 6px; }
.chip { border: 1px solid var(--line); border-radius: 999px; padding: 2px 10px; } .chip.ok { color: var(--ok); } .chip.bad { color: var(--bad); }
.counts li { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 2px 8px; }
.banner { background: var(--warn); color: var(--warn-fg); border-radius: 6px; padding: 8px 12px; margin: 6px 0; }
.decision, .card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 0 0 8px; }
.decision .question { font-size: 15px; font-weight: 600; margin: 0 0 4px; } .decision p { margin: 2px 0; }
.command { margin: 6px 0 0; padding: 6px 8px; background: var(--bg); border-radius: 4px; white-space: pre-wrap; }
.columns { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; } details .columns { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 8px; }
.col { min-width: 0; } .n { font-weight: normal; }
.card p { margin: 2px 0; overflow-wrap: anywhere; } .card .id { display: flex; gap: 6px; align-items: center; }
.badge { background: var(--bad); color: #fff; border-radius: 4px; padding: 0 6px; font-size: 11px; }
.warn { color: var(--warn-fg); }
table { width: 100%; border-collapse: collapse; margin: 0 0 8px; } th, td { border-bottom: 1px solid var(--line); padding: 6px; text-align: left; vertical-align: top; overflow-wrap: break-word; }
th { font-size: 12px; color: var(--muted); font-weight: 600; } td.on { color: var(--ok); } td.git { font-style: italic; } td.none, td.na, td.undone { color: var(--muted); }
summary { cursor: pointer; color: var(--muted); margin: 8px 0; }
footer { margin-top: 40px; color: var(--muted); }
@media (max-width: 800px) { .columns { grid-template-columns: 1fr; } }
`;

export function renderProgramHtml(view: ProgramView, options: { now: number; command?: string }): string {
  const p = view.program;
  const title = p.title || p.name;
  const open = view.decisions.filter((d) => d.status === "open");
  const streams = streamsOf(view);
  const counts = [
    `<li><b>${open.length}</b> open decision${open.length === 1 ? "" : "s"}</li>`,
    ...BOARD_COLUMNS.map((c) => `<li><b>${view.tasks.filter((t) => t.column === c).length}</b> ${COLUMN_TITLES[c].toLowerCase()}</li>`),
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · heijunka</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>${esc(title)}</h1>
${p.goal ? `<p class="goal">${esc(p.goal)}</p>\n` : ""}<p class="meta">Program <code>${esc(p.name)}</code> · ${esc(p.status)}${p.linear_ref ? ` · Linear <code>${esc(p.linear_ref)}</code>` : ""} · Generated ${esc(stamp(options.now))} UTC</p>
<ul class="hosts">${hostChips(view)}</ul>
${banners(view)}
<ul class="counts">${counts.join("")}</ul>
</header>
<main>
<section id="decisions">
<h2>Open owner decisions</h2>
${open.length ? open.map((d) => decisionCard(d, options.now)).join("\n") : `<p class="empty">No open decisions.</p>`}
</section>
<section id="board">
<h2>Board</h2>
${streams.length ? board(streams) : `<p class="empty">No tasks yet.</p>`}
</section>
<section id="landing">
<h2>Review and landing</h2>
${streams.length ? streams.map(landingTable).join("\n") : `<p class="empty">No tasks yet.</p>`}
</section>
<section id="live">
<h2>What is live where</h2>
${liveSection(view)}
</section>
${refusalSection(view)}${closedDecisions(view, options.now)}
</main>
${sources(view, options.command)}
</body>
</html>
`;
}

/** The plain-text form, for `heijunka program show` and `heijunka report` without --html or --json. */
/** Only when a hub refused placement in the last hour. */
function refusalSection(view: ProgramView): string {
  if (!view.refusals.length) return "";
  return `<section id="refusals">
<h2>Placement refusals in the last hour</h2>
<ul>${view.refusals.map((r) => `<li>${esc(refusalLine(r))} <span class="empty">(${esc(r.hub)})</span></li>`).join("")}</ul>
</section>
`;
}

export function renderProgramText(view: ProgramView): string {
  const p = view.program;
  const lines = [`${p.title || p.name} (program ${p.name}, ${p.status})`];
  if (p.goal) lines.push(`goal: ${p.goal}`);
  if (p.integration_branch) lines.push(`integration: ${p.integration_branch}`);
  if (p.artifact_ref) lines.push(`artifact: ${p.artifact_ref}`);
  if (p.linear_ref) lines.push(`linear: ${p.linear_ref}`);
  lines.push(`hosts: ${view.hosts.map((h) => (h.ok ? `${h.host} ok` : `${h.host} failed (${h.error ?? "?"})`)).join(", ")}`);
  for (const w of view.warnings) lines.push(`warning: ${w}`);

  const open = view.decisions.filter((d) => d.status === "open");
  lines.push("", `Open owner decisions (${open.length})`);
  for (const d of open) {
    lines.push(`  ${short(d.id)}  ${firstLine(d.question)}`);
    lines.push(`            recommended: ${d.recommended ?? "no recommendation yet"}${d.workstream ? `; workstream ${d.workstream}` : ""}${d.task_id ? `; task ${short(d.task_id)}` : ""}`);
    lines.push(`            answer: heijunka program answer ${short(d.id)} "<answer>"`);
  }

  for (const s of streamsOf(view)) {
    lines.push("", `${s.title}${s.name && s.name !== s.title ? ` (${s.name})` : ""}`);
    for (const t of s.tasks) {
      const stage = t.stage ?? "-";
      const fix = t.task && t.task.fail_count > 0 && t.column !== "done" ? ` fix ${t.task.fail_count}` : "";
      lines.push(
        `  ${short(t.id)}  ${COLUMN_TITLES[t.column].padEnd(9)} ${stage.padEnd(8)} ${(t.task?.owner_id ?? "?").padEnd(22)} ${firstLine(t.task?.brief).slice(0, 60)}${fix}${t.host ? `  [${t.host}]` : ""}${t.linear ? `  ${t.linear}` : ""}`,
      );
      for (const w of t.warnings) lines.push(`            warning: ${w}`);
    }
  }

  if (view.live.length) {
    lines.push("", "What is live where");
    for (const g of view.live) lines.push(`  ${g.state === "merged" ? "merged into" : g.state} ${g.target}: ${g.tasks.map(short).join(", ")}`);
  }
  if (view.refusals.length) {
    lines.push("", "Placement refusals in the last hour");
    for (const r of view.refusals) lines.push(`  ${refusalLine(r)}  [${r.hub}]`);
  }
  return `${lines.join("\n")}\n`;
}
