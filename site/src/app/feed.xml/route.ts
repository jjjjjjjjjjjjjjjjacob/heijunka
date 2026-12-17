import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blocksToHtml, bodyOf, parseMarkdown, POSTS, postUrl, rssDate, SERIES } from "@/lib/blog";
import { SITE } from "@/lib/site";

export const dynamic = "force-static";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
/** A CDATA section cannot hold "]]>", so split it across two sections. */
const cdata = (s: string) => `<![CDATA[${s.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;

export function GET() {
  const posts = [...POSTS].sort((a, b) => b.published.localeCompare(a.published) || b.part - a.part);
  const items = posts.map((p) => {
    const url = postUrl(p);
    const body = bodyOf(readFileSync(join(process.cwd(), "public", "blog", `${p.slug}.md`), "utf8"));
    return [
      "    <item>",
      `      <title>${esc(p.title)}</title>`,
      `      <link>${esc(url)}</link>`,
      `      <guid isPermaLink="true">${esc(url)}</guid>`,
      `      <pubDate>${rssDate(p.published)}</pubDate>`,
      `      <category>${esc(SERIES.title)}</category>`,
      `      <description>${esc(p.dek)}</description>`,
      `      <content:encoded>${cdata(blocksToHtml(parseMarkdown(body), url))}</content:encoded>`,
      "    </item>",
    ].join("\n");
  });
  const latest = posts[0]?.published ?? SITE.updated;
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">',
    "  <channel>",
    `    <title>${esc(`${SITE.name} blog: ${SERIES.title}`)}</title>`,
    `    <link>${SITE.url}/blog</link>`,
    `    <atom:link href="${SITE.url}/feed.xml" rel="self" type="application/rss+xml"/>`,
    `    <description>${esc(SERIES.summary)}</description>`,
    "    <language>en</language>",
    `    <lastBuildDate>${rssDate(latest)}</lastBuildDate>`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
  return new Response(xml, { headers: { "Content-Type": "application/rss+xml; charset=utf-8" } });
}
