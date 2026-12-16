export type DocSection = { id: string; title: string };
export type DocPage = { href: string; title: string; summary: string; sections: DocSection[] };

/** The docs, in reading order. The sidebar, the in-page index and the pager all read this list. */
export const DOCS: DocPage[] = [
  {
    href: "/docs",
    title: "Quickstart",
    summary: "Install heijunka, learn its model, and place your first run across two machines.",
    sections: [
      { id: "install", title: "Install" },
      { id: "mental-model", title: "Mental model" },
      { id: "first-run", title: "First run" },
      { id: "fleet", title: "fleet.yaml" },
      { id: "project", title: "heijunka.yaml" },
      { id: "files", title: "Where files live" },
    ],
  },
  {
    href: "/docs/placement",
    title: "Placement",
    summary: "How a host admits or refuses work, and what heijunka does with each answer.",
    sections: [
      { id: "admission", title: "Admission math" },
      { id: "costs", title: "Default costs" },
      { id: "memory", title: "Memory pressure" },
      { id: "swap", title: "Swap paging" },
      { id: "exit-codes", title: "Exit 75 and 69" },
      { id: "gates", title: "Gates and landings" },
      { id: "snapshots", title: "Snapshots and warm pools" },
      { id: "teardown", title: "Teardown" },
      { id: "governor", title: "AIMD governor" },
    ],
  },
  {
    href: "/docs/harnesses",
    title: "Harnesses",
    summary: "The built-in adapters, custom CLI adapters, pstack, mail, memory and task contracts.",
    sections: [
      { id: "adapters", title: "Built-in adapters" },
      { id: "custom", title: "Custom CLI adapters" },
      { id: "pstack", title: "pstack and /orchestrate" },
      { id: "mail", title: "Cross-provider mail" },
      { id: "memory", title: "Three memory layers" },
      { id: "contracts", title: "Task contracts" },
    ],
  },
  {
    href: "/docs/cli",
    title: "CLI reference",
    summary: "Every command, the config layers, the dashboard and the background services.",
    sections: [
      { id: "placement-commands", title: "Placement" },
      { id: "orchestration-commands", title: "Orchestration" },
      { id: "lifecycle-commands", title: "Lifecycle" },
      { id: "config", title: "Config layers" },
      { id: "ui", title: "heijunka ui" },
      { id: "services", title: "Background services" },
      { id: "environment", title: "Environment" },
    ],
  },
];

export function pageFor(href: string): DocPage {
  const page = DOCS.find((d) => d.href === href);
  if (!page) throw new Error(`no docs page ${href}`);
  return page;
}
