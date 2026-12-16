// The scout batch sender. `heijunka scout run` sends each batch from "scout:<batch>", like a
// schedule sends from "schedule:<id>". Mail to that address (the scout's replies) goes to the
// project orchestrator. No imports: mail.ts and the runner use this.

export const SCOUT_SENDER_PREFIX = "scout:";

export function isScoutSender(id: string): boolean {
  return id.startsWith(SCOUT_SENDER_PREFIX);
}

/** The scout's final text when no signal needs action. Heijunka posts nothing for it. */
export const NO_ACTION = /^no action\.?$/i;
