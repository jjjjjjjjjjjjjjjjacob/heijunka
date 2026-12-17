import { SITE } from "@/lib/site";

/** The five stages a change passes through. Each post fills in the one where work waited. */
export const STAGES = ["edit", "place", "check", "land", "deploy"] as const;
export type Stage = (typeof STAGES)[number];

export type Post = {
  slug: string;
  title: string;
  /** One or two sentences for the index, the feed and the meta description. */
  dek: string;
  part: number;
  /** Shown after "Part n of 7". */
  note?: string;
  stage: Stage;
  /** Where work waited, in a few words. */
  waited: string;
  /** ISO date. */
  published: string;
};

export type Upcoming = { part: number; title: string; stage: Stage; waited: string; status: string };

export const SERIES = {
  title: "Where the work waited",
  total: 7,
  summary:
    "When agents write the code, checking it becomes the slow part. Each fix moved the bottleneck somewhere else. These posts measure where work waited, with the data from each incident.",
} as const;

/** The published posts, in reading order. Move entries from DRAFTS (and site/drafts/blog/<slug>.md -> site/public/blog/) to publish on a cadence. */
export const POSTS: Post[] = [
  {
    slug: "our-ci-ran-every-check-twice",
    title: "Our CI ran every check twice",
    dek: "Static checks were 29 of the 35 job-minutes per push, and the pre-push hook had already passed them. A commit status that names its checks cut median runner time from 21.2 to 4.2 minutes.",
    part: 1,
    stage: "check",
    waited: "Cloud checks",
    published: "2026-12-16",
  },
];

/** Staged drafts in site/drafts/blog/. Not statically routed, not in sitemap.xml, feed.xml, or llms.txt until promoted to POSTS. */
export const DRAFTS: Post[] = [
  {
    slug: "load-75-on-one-machine-9-on-the-other",
    title: "Load 75 on one machine, 9 on the other",
    dek: "A rule in the agents' instructions failed twice. Live-load admission had a hole too: one heavy task every 4 minutes got all 12 admitted. Reserving each lease's cost for its whole life admitted 4.",
    part: 2,
    stage: "place",
    waited: "Choosing a machine",
    published: "2026-12-16",
  },
  {
    slug: "60-refusals-over-swap-nobody-was-using",
    title: "60 refusals over swap nobody was using",
    dek: "The desktop refused heavy work 60 times in 100 minutes over 33 GB of swap that nothing was paging. Then the paging rate averaged an 800-pages-a-second burst down to 55.",
    part: 3,
    stage: "place",
    waited: "A false full signal",
    published: "2026-12-16",
  },
  {
    slug: "our-merge-train-usually-carried-one-commit",
    title: "Our merge train usually carried one commit",
    dek: "We batched up to 8 changes into one pre-push run. 73 of the 87 trains that landed carried one. At a 29% failure rate the best batch size is 3.",
    part: 4,
    note: "a flashback to October 31",
    stage: "land",
    waited: "Landing",
    published: "2026-12-16",
  },
];

export const UPCOMING: Upcoming[] = [
  {
    part: 2,
    title: "Load 75 on one machine, 9 on the other",
    stage: "place",
    waited: "Choosing a machine",
    status: "Publishing next — from the November 12 overload and full-life lease reservation fix.",
  },
  {
    part: 3,
    title: "60 refusals over swap nobody was using",
    stage: "place",
    waited: "A false full signal",
    status: "Drafted — from the November 21 swap refusal log and paging-rate fix.",
  },
  {
    part: 4,
    title: "Our merge train usually carried one commit",
    stage: "land",
    waited: "Landing",
    status: "Drafted — from the October 31 to November 3 merge train logs.",
  },
  {
    part: 5,
    title: "Three bottlenecks in two days",
    stage: "check",
    waited: "Full checks, then uncommitted work, then slow tests",
    status: "Waits on a week-long window after the last fix.",
  },
  {
    part: 6,
    title: "Three machines, three different limits",
    stage: "place",
    waited: "Hardware",
    status: "Waits on a benchmark of 1 to 12 agent loops on all three machines.",
  },
  {
    part: 7,
    title: "A 5-second check waited 12 minutes",
    stage: "check",
    waited: "The automation itself",
    status: "Waits on the tuner fix and a second timeline.",
  },
];

/**
 * One color per machine for the whole series. Validated as a set on the sheet surface (#f6f7f4):
 * all-pairs CVD ΔE ≥ 9.4, normal-vision ΔE ≥ 19.2, contrast ≥ 3:1.
 */
export const MACHINES = {
  laptop: { label: "Laptop", spec: "M4 Max, 16 cores, 128 GB", color: "#2c5fa8" },
  desktop: { label: "Desktop", spec: "M2 Ultra, 24 cores, 64 GB", color: "#b3591f" },
  mini: { label: "Mini PC", spec: "Ryzen 7 8845HS, 16 threads, 28 GB", color: "#2f8f6f" },
} as const;

/** Gray always means waiting or attempted. Green always means working or landed. Red means refused. */
export const MARK = {
  wait: "#8f969d",
  work: "#127443",
  refused: "#b3261e",
  limit: "#474c54",
} as const;

export const postBySlug = (slug: string) => POSTS.find((p) => p.slug === slug);
export const postUrl = (p: Post) => `${SITE.url}/blog/${p.slug}`;
export const markdownPath = (p: Post) => `/blog/${p.slug}.md`;

export function formatDate(iso: string) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

/** RFC 822 date for RSS. */
export function rssDate(iso: string) {
  return new Date(`${iso}T14:00:00Z`).toUTCString();
}

export function readingMinutes(markdown: string) {
  const words = markdown.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 230));
}

/* ------------------------------------------------------------------------------------------------
 * Markdown. The posts live as Markdown in public/blog/<slug>.md, so the page and its plain-text twin
 * are one source. This parser reads the small subset the posts use. A line `<!-- chart: id -->`
 * followed by a quote is a figure: the page draws chart `id` and uses the quote as its caption.
 * ---------------------------------------------------------------------------------------------- */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "h2"; id: string; c: Inline[] }
  | { t: "h3"; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; items: Inline[][] }
  | { t: "code"; lang: string; title: string; code: string }
  | { t: "quote"; c: Inline[][] }
  | { t: "formula"; v: string }
  | { t: "figure"; chart: string; caption: Inline[][] }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] };

const INLINE = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|\*([^*\s][^*]*?)\*/g;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ t: "text", v: s.slice(last, at) });
    if (m[1] !== undefined) out.push({ t: "code", v: m[1] });
    else if (m[2] !== undefined && m[3] !== undefined) out.push({ t: "link", href: m[3], c: parseInline(m[2]) });
    else if (m[4] !== undefined) out.push({ t: "strong", c: parseInline(m[4]) });
    else if (m[5] !== undefined) out.push({ t: "em", c: parseInline(m[5]) });
    last = at + m[0].length;
  }
  if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  return out;
}

export const plainText = (c: Inline[]): string => c.map((i) => (i.t === "text" || i.t === "code" ? i.v : plainText(i.c))).join("");

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The body of a post: everything after the first `---` line. The lines above it are the twin's header. */
export function bodyOf(markdown: string) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const hr = lines.findIndex((l) => l.trim() === "---");
  return (hr >= 0 ? lines.slice(hr + 1) : lines).join("\n");
}

const tableCells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => parseInline(c.trim()));

export function parseMarkdown(body: string): Block[] {
  const lines = body.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const isBreak = (l: string) => /^(#{2,3} |```|> |- |\d+\. |\||<!-- chart:|\$\$)/.test(l) || l.trim() === "";

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }
    const chart = /^<!-- chart: ([a-z0-9-]+) -->$/.exec(line.trim());
    if (chart) {
      i++;
      const caption: Inline[][] = [];
      let para: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(">")) {
        const text = lines[i]!.replace(/^>\s?/, "");
        if (text.trim() === "") {
          if (para.length) caption.push(parseInline(para.join(" ")));
          para = [];
        } else para.push(text);
        i++;
      }
      if (para.length) caption.push(parseInline(para.join(" ")));
      blocks.push({ t: "figure", chart: chart[1]!, caption });
      continue;
    }
    if (line.startsWith("## ")) {
      const text = line.slice(3).trim();
      blocks.push({ t: "h2", id: slugify(text), c: parseInline(text) });
      i++;
      continue;
    }
    if (line.startsWith("### ")) {
      blocks.push({ t: "h3", c: parseInline(line.slice(4).trim()) });
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const info = line.slice(3).trim();
      const [lang = "", ...rest] = info.split(/\s+/);
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!);
      i++;
      blocks.push({ t: "code", lang, title: rest.join(" "), code: code.join("\n") });
      continue;
    }
    if (line.trim() === "$$") {
      const v: string[] = [];
      i++;
      while (i < lines.length && lines[i]!.trim() !== "$$") v.push(lines[i++]!);
      i++;
      blocks.push({ t: "formula", v: v.join("\n") });
      continue;
    }
    if (line.startsWith(">")) {
      const c: Inline[][] = [];
      let para: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(">")) {
        const text = lines[i]!.replace(/^>\s?/, "");
        if (text.trim() === "") {
          if (para.length) c.push(parseInline(para.join(" ")));
          para = [];
        } else para.push(text);
        i++;
      }
      if (para.length) c.push(parseInline(para.join(" ")));
      blocks.push({ t: "quote", c });
      continue;
    }
    if (/^(- |\d+\. )/.test(line)) {
      const ordered = /^\d+\. /.test(line);
      const marker = ordered ? /^\d+\. / : /^- /;
      const items: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        const l = lines[i]!;
        if (marker.test(l)) items.push(l.replace(marker, ""));
        else if (/^\s+/.test(l) && items.length) items[items.length - 1] += ` ${l.trim()}`;
        else break;
        i++;
      }
      blocks.push({ t: ordered ? "ol" : "ul", items: items.map(parseInline) });
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[] = [];
      while (i < lines.length && lines[i]!.startsWith("|")) rows.push(lines[i++]!);
      const [head = "", , ...rest] = rows;
      blocks.push({ t: "table", head: tableCells(head), rows: rest.map(tableCells) });
      continue;
    }
    const para: string[] = [line];
    i++;
    while (i < lines.length && !isBreak(lines[i]!)) para.push(lines[i++]!);
    blocks.push({ t: "p", c: parseInline(para.join(" ")) });
  }
  return blocks;
}

/* ------------------------------------------------------------------------------------------------
 * HTML, for the feed's content:encoded. Figures become their caption and a link to the page.
 * ---------------------------------------------------------------------------------------------- */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inlineHtml(c: Inline[]): string {
  return c
    .map((i) => {
      switch (i.t) {
        case "text":
          return esc(i.v);
        case "code":
          return `<code>${esc(i.v)}</code>`;
        case "strong":
          return `<strong>${inlineHtml(i.c)}</strong>`;
        case "em":
          return `<em>${inlineHtml(i.c)}</em>`;
        case "link":
          return `<a href="${esc(i.href.startsWith("/") ? `${SITE.url}${i.href}` : i.href)}">${inlineHtml(i.c)}</a>`;
      }
    })
    .join("");
}

export function blocksToHtml(blocks: Block[], pageUrl: string): string {
  return blocks
    .map((b) => {
      switch (b.t) {
        case "h2":
          return `<h2>${inlineHtml(b.c)}</h2>`;
        case "h3":
          return `<h3>${inlineHtml(b.c)}</h3>`;
        case "p":
          return `<p>${inlineHtml(b.c)}</p>`;
        case "ul":
          return `<ul>${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join("")}</ul>`;
        case "ol":
          return `<ol>${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join("")}</ol>`;
        case "code":
          return `<pre><code>${esc(b.code)}</code></pre>`;
        case "formula":
          return `<pre>${esc(b.v)}</pre>`;
        case "quote":
          return `<blockquote>${b.c.map((p) => `<p>${inlineHtml(p)}</p>`).join("")}</blockquote>`;
        case "figure":
          return `<blockquote>${b.caption.map((p) => `<p>${inlineHtml(p)}</p>`).join("")}<p><a href="${esc(pageUrl)}">See the chart on the page.</a></p></blockquote>`;
        case "table":
          return `<table><thead><tr>${b.head.map((h) => `<th>${inlineHtml(h)}</th>`).join("")}</tr></thead><tbody>${b.rows
            .map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c)}</td>`).join("")}</tr>`)
            .join("")}</tbody></table>`;
      }
    })
    .join("\n");
}
