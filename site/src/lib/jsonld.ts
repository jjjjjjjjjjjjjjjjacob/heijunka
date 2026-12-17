// schema.org JSON-LD for the landing page and the docs. Every block is one @graph with stable
// @ids, so the docs pages point at the same SoftwareApplication and WebSite as the landing page.

import { createElement } from "react";
import { markdownHref, pageFor } from "@/lib/docs-nav";
import { SITE } from "@/lib/site";

export type Thing = Record<string, unknown>;

const SOFTWARE_ID = `${SITE.url}/#software`;
const WEBSITE_ID = `${SITE.url}/#website`;
const abs = (path: string) => `${SITE.url}${path}`;

/** JSON for a script tag. Escaping "<" keeps a "</script>" inside a string from closing the tag. */
export function serialize(data: Thing): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export function JsonLd({ data }: { data: Thing }) {
  return createElement("script", { type: "application/ld+json", dangerouslySetInnerHTML: { __html: serialize(data) } });
}

export const graph = (...nodes: Thing[]): Thing => ({ "@context": "https://schema.org", "@graph": nodes });

export const FEATURES = [
  "Live compute placement across macOS and Linux hosts over SSH, by load, memory, kernel memory pressure, swap paging and booted simulators",
  "Exit 75 when no host has room, with every host and cause named; exit 69 when the command never started",
  "Built-in adapters for Claude Code, Codex, Antigravity, OpenCode and Pi, plus custom CLI adapters in YAML",
  "Cross-provider mail and contracted tasks through one SQLite store, a stdio MCP server and turn-boundary hooks",
  "One full gate per host at a time, merge-train landings first, and warm worktree pools",
  "Task contracts that close only after an independent verifier passes them",
  "Three Markdown memory layers: role, project, and role within a project",
  "/orchestrate with Lauren Tan's official pstack (poteto-mode), pinned at v0.15.51",
  "A local dashboard on 127.0.0.1:4820 over server-sent events",
  "No daemon, no account and no control plane",
];

export function softwareApplication(): Thing {
  return {
    // SoftwareSourceCode makes codeRepository and programmingLanguage valid on the same node.
    "@type": ["SoftwareApplication", "SoftwareSourceCode"],
    "@id": SOFTWARE_ID,
    name: SITE.name,
    description: SITE.description,
    url: SITE.url,
    applicationCategory: "DeveloperApplication",
    applicationSubCategory: "AI coding agent orchestration and compute placement",
    operatingSystem: "macOS, Linux",
    softwareVersion: SITE.version,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    isAccessibleForFree: true,
    license: `${SITE.github}/blob/main/LICENSE`,
    codeRepository: SITE.github,
    programmingLanguage: "TypeScript",
    installUrl: abs("/docs#install"),
    downloadUrl: SITE.npm,
    featureList: FEATURES,
    sameAs: [SITE.npm, SITE.github],
  };
}

export function webSite(): Thing {
  return {
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    url: SITE.url,
    name: SITE.name,
    description: SITE.description,
    inLanguage: "en",
    about: { "@id": SOFTWARE_ID },
  };
}

export function faqPage(items: { q: string; a: string }[], path: string): Thing {
  return {
    "@type": "FAQPage",
    "@id": `${abs(path)}#faq`,
    url: abs(path),
    isPartOf: { "@id": WEBSITE_ID },
    about: { "@id": SOFTWARE_ID },
    mainEntity: items.map(({ q, a }) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
  };
}

export function techArticle(href: string): Thing {
  const page = pageFor(href);
  return {
    "@type": "TechArticle",
    "@id": `${abs(href)}#article`,
    headline: page.title,
    description: page.summary,
    url: abs(href),
    inLanguage: "en",
    dateModified: SITE.updated,
    isPartOf: { "@id": WEBSITE_ID },
    about: { "@id": SOFTWARE_ID },
    encoding: { "@type": "MediaObject", contentUrl: abs(markdownHref(href)), encodingFormat: "text/markdown" },
  };
}

export function breadcrumbList(href: string): Thing {
  const trail = [
    { name: SITE.name, path: "/" },
    { name: "Docs", path: "/docs" },
    ...(href === "/docs" ? [] : [{ name: pageFor(href).title, path: href }]),
  ];
  return {
    "@type": "BreadcrumbList",
    "@id": `${abs(href)}#breadcrumb`,
    itemListElement: trail.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, item: abs(t.path) })),
  };
}

export function howTo(path: string, name: string, steps: { name: string; text: string; anchor: string }[]): Thing {
  return {
    "@type": "HowTo",
    "@id": `${abs(path)}#howto`,
    name,
    about: { "@id": SOFTWARE_ID },
    step: steps.map((s, i) => ({ "@type": "HowToStep", position: i + 1, name: s.name, text: s.text, url: `${abs(path)}#${s.anchor}` })),
  };
}
