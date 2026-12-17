// Writes site/public/docs/compare.md, site/public/docs/faq.md and site/public/llms-full.txt.
// compare.md and faq.md come from the same data as /docs/compare and /docs/faq.
// Run: bun gen-twins.ts /Users/jacob/Developer/heijunka/site

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const site = process.argv[2];
if (!site) throw new Error("usage: bun gen-twins.ts <site dir>");
const { ALTERNATIVES, MATRIX, SKIP_WHEN, USE_WHEN } = await import(join(site, "src/app/docs/compare/fit.ts"));
const { QUESTIONS } = await import(join(site, "src/app/docs/faq/questions.ts"));

const URL = "https://heijunka.ai";
const link = (href: string) => (href.startsWith("/") ? `${URL}${href}` : href);
const cell = (s: string) => s.replace(/\|/g, "\\|");
const fence = (title: string, code: string) => {
	const lang = /\.ya?ml$/.test(title) ? "yaml" : title === "terminal" ? "sh" : "text";
	const label = lang === "yaml" ? `# ${title}\n` : title === "terminal" ? "" : `# ${title}\n`;
	return "```" + lang + "\n" + label + code + "\n```";
};

// compare.md
{
	const out: string[] = [];
	out.push("# When to use heijunka", "");
	out.push("Where heijunka fits beside agent frameworks, shell scripts, single-provider subagents and cloud CI, and when to pick one of those instead.", "");
	out.push(`Source: ${URL}/docs/compare`, "");
	out.push(
		"heijunka is a CLI for developers who run several coding agents on machines they own. It decides where heavy commands run, carries mail between harnesses, and holds tasks to contracts. It does not build agents, isolate code, or replace CI.",
		"",
	);
	out.push("## Use heijunka when", "", ...USE_WHEN.map((s: string) => `- ${s}`), "");
	out.push("## Do not use heijunka when", "", ...SKIP_WHEN.map((s: string) => `- ${s}`), "");
	out.push("## Comparison matrix", "", "Each column is a kind of tool, not one product. The cells describe the usual setup.", "");
	const head = MATRIX.head.map((h: string, i: number) => (i === 0 && !h ? "Question" : h));
	out.push(`| ${head.map(cell).join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`);
	for (const row of MATRIX.rows) out.push(`| ${row.map(cell).join(" | ")} |`);
	out.push("");
	for (const alt of ALTERNATIVES) {
		out.push(`## ${alt.name}`, "", `Examples: ${alt.examples}.`, "");
		out.push("### When it fits", "", alt.pick.join(" "), "");
		out.push("### How heijunka differs", "", ...alt.differs.map((s: string) => `- ${s}`), "");
		out.push(alt.both, "");
	}
	out.push(`For the details behind each claim, read Placement (${URL}/docs/placement.md), Harnesses (${URL}/docs/harnesses.md) and the FAQ (${URL}/docs/faq.md).`);
	writeFileSync(join(site, "public/docs/compare.md"), `${out.join("\n")}\n`);
}

// faq.md
{
	const out: string[] = [];
	out.push("# FAQ", "");
	out.push("Direct answers on parallel agents and swap, mail between harnesses, Mac and Linux placement, exit codes, pstack, duplicate checks and security.", "");
	out.push(`Source: ${URL}/docs/faq`, "");
	QUESTIONS.forEach((q: { q: string }, i: number) => out.push(`${i + 1}. ${q.q}`));
	out.push("");
	for (const q of QUESTIONS) {
		out.push(`## ${q.q}`, "", q.short, "");
		for (const p of q.body) out.push(p, "");
		for (const c of q.code ?? []) out.push(fence(c.title, c.code), "");
		out.push(`Read next: ${q.related.map((r: { href: string; label: string }) => `[${r.label}](${link(r.href)})`).join(", ")}`, "");
	}
	writeFileSync(join(site, "public/docs/faq.md"), `${out.join("\n").trimEnd()}\n`);
}

// llms-full.txt: every twin, with each page's headings one level down.
{
	const pages = ["docs.md", "docs/placement.md", "docs/harnesses.md", "docs/cli.md", "docs/compare.md", "docs/faq.md"];
	const demote = (md: string) => {
		let inFence = false;
		return md
			.split("\n")
			.map((line) => {
				if (line.startsWith("```")) inFence = !inFence;
				return !inFence && /^#{1,5} /.test(line) ? `#${line}` : line;
			})
			.join("\n");
	};
	const head = `# heijunka: the complete docs

> heijunka is a headless, harness-agnostic CLI for AI coding agents. It orchestrates Claude Code, Codex, Antigravity, OpenCode and Pi, carries mail and contracted tasks between them, and starts heavy work only on a machine that has room for it, with no daemon and no control plane.

This file holds every page of the heijunka docs at ${URL}/docs, in reading order, as Markdown. Version 0.1.0. MIT license. Source code: https://github.com/jjjjjjjjjjjjjjjjacob/heijunka. The index of this site for agents is ${URL}/llms.txt.

Install with any one of these:

\`\`\`sh
npx heijunka init
npm i -g heijunka
bun add -g heijunka
curl -fsSL ${URL}/install.sh | sh
\`\`\`

Contents: Quickstart, Placement, Harnesses, CLI reference, When to use heijunka, FAQ.
`;
	const body = pages.map((p) => demote(readFileSync(join(site, "public", p), "utf8").trimEnd()));
	writeFileSync(join(site, "public/llms-full.txt"), `${[head.trimEnd(), ...body].join("\n\n")}\n`);
}

console.log("wrote compare.md, faq.md, llms-full.txt");
