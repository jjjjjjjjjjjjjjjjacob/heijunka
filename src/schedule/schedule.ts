// Schedules: launchd agents that run `heijunka send` on a cron. The cron subset has five fields
// (minute hour day-of-month month weekday) with *, numbers, lists (1,15), ranges (1-5) and
// steps (*/15, 0-30/10). launchd's StartCalendarInterval takes one dict per combination.

import { join } from "node:path";
import { audit } from "../core/audit.ts";
import { ulid } from "../core/ids.ts";
import { paths, type Project } from "../core/paths.ts";
import { selfCommand } from "../core/self.ts";
import { type CalendarInterval, installAgent, jobEnv, removeAgent } from "../launchd/launchd.ts";
import type { Db } from "../store/db.ts";

type Env = Record<string, string | undefined>;

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleError";
  }
}

const FIELDS: { key: keyof CalendarInterval; min: number; max: number }[] = [
  { key: "Minute", min: 0, max: 59 },
  { key: "Hour", min: 0, max: 23 },
  { key: "Day", min: 1, max: 31 },
  { key: "Month", min: 1, max: 12 },
  { key: "Weekday", min: 0, max: 7 },
];

const MAX_INTERVALS = 500;

function expandField(text: string, min: number, max: number): number[] | null {
  if (text === "*") return null;
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    if (!Number.isInteger(step) || step < 1) throw new ScheduleError(`Bad step in "${part}".`);
    let lo: number;
    let hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range!.includes("-")) [lo, hi] = range!.split("-").map(Number) as [number, number];
    else [lo, hi] = [Number(range), stepText ? max : Number(range)];
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) throw new ScheduleError(`"${part}" is out of range ${min}-${max}.`);
    for (let v = lo; v <= hi; v += step) values.add(v === 7 && max === 7 ? 0 : v);
  }
  return [...values].sort((a, b) => a - b);
}

export function cronToCalendar(cron: string): CalendarInterval[] {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) throw new ScheduleError("A cron has five fields: minute hour day-of-month month weekday.");
  let intervals: CalendarInterval[] = [{}];
  FIELDS.forEach((field, i) => {
    const values = expandField(parts[i]!, field.min, field.max);
    if (!values) return;
    intervals = intervals.flatMap((base) => values.map((v) => ({ ...base, [field.key]: v })));
    if (intervals.length > MAX_INTERVALS) throw new ScheduleError(`The cron expands to more than ${MAX_INTERVALS} launchd entries. Use fewer values.`);
  });
  return intervals;
}

export type ScheduleRow = { id: string; target: string; cron: string; brief: string; plist_path: string | null; created_at: number };

export const scheduleLabel = (id: string) => `ai.heijunka.schedule.${id}`;

export async function addSchedule(
  db: Db,
  project: Project,
  input: { to: string; cron: string; brief: string; kind?: string; noWake?: boolean },
  env: Env = process.env,
): Promise<ScheduleRow> {
  const calendar = cronToCalendar(input.cron);
  if (!input.brief.trim()) throw new ScheduleError("A schedule needs a brief.");
  const id = ulid().slice(-8).toLowerCase();
  const log = join(paths(env).state, "schedules", `${id}.log`);
  const program = [
    ...selfCommand(),
    "send",
    input.to,
    input.brief.trim(),
    "--kind",
    input.kind ?? "task",
    "--from",
    `schedule:${id}`,
    ...(input.noWake ? ["--no-wake"] : []),
  ];
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(paths(env).state, "schedules"), { recursive: true });
  const file = await installAgent(
    { label: scheduleLabel(id), program, workingDirectory: project.root, env: jobEnv(env), calendar, stdout: log, stderr: log },
    env,
  );
  db.query("INSERT INTO schedules (id, target, cron, brief, plist_path, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").run(
    id,
    input.to,
    input.cron,
    input.brief.trim(),
    file,
    Date.now(),
  );
  audit("user", "schedule.add", { schedule: id, to: input.to }, { cron: input.cron, plist: file });
  return db.query<ScheduleRow, [string]>("SELECT * FROM schedules WHERE id = ?1").get(id)!;
}

export function listSchedules(db: Db): ScheduleRow[] {
  return db.query<ScheduleRow, []>("SELECT * FROM schedules ORDER BY created_at").all();
}

export async function removeSchedule(db: Db, id: string, env: Env = process.env): Promise<boolean> {
  const row = db.query<ScheduleRow, [string]>("SELECT * FROM schedules WHERE id = ?1").get(id);
  if (!row) throw new ScheduleError(`No schedule ${id}.`);
  const removed = await removeAgent(scheduleLabel(id), env);
  db.query("DELETE FROM schedules WHERE id = ?1").run(id);
  audit("user", "schedule.rm", { schedule: id }, { plist: removed });
  return removed;
}
