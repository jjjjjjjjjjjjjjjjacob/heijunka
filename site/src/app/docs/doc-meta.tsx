import type { Metadata } from "next";
import { markdownHref, pageFor } from "@/lib/docs-nav";
import { breadcrumbList, graph, JsonLd, type Thing, techArticle } from "@/lib/jsonld";
import { SITE } from "@/lib/site";

/** A docs page's metadata: its title and summary, its canonical path, and its Markdown twin. */
export function docMetadata(href: string): Metadata {
  const page = pageFor(href);
  return {
    title: page.title,
    description: page.summary,
    alternates: { canonical: href, types: { "text/markdown": [{ url: markdownHref(href), title: `${page.title} as Markdown` }] } },
    openGraph: {
      type: "article",
      url: href,
      siteName: SITE.name,
      title: `${page.title} · ${SITE.name}`,
      description: page.summary,
      images: [{ url: "/opengraph-image", width: 1200, height: 630, alt: `${SITE.name}: ${SITE.tagline}` }],
    },
    twitter: {
      card: "summary_large_image",
      title: `${page.title} · ${SITE.name}`,
      description: page.summary,
      images: ["/opengraph-image"],
    },
  };
}

/** The page's JSON-LD (TechArticle, BreadcrumbList, and any extra nodes) and the links to its Markdown forms. */
export function DocMeta({ href, extra = [] }: { href: string; extra?: Thing[] }) {
  const link = "underline decoration-rule underline-offset-2 hover:text-ink";
  return (
    <>
      <JsonLd data={graph(techArticle(href), breadcrumbList(href), ...extra)} />
      <p className="mt-4 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px] text-mute">
        <a href={markdownHref(href)} type="text/markdown" className={link}>
          Read as Markdown
        </a>
        <a href="/llms-full.txt" type="text/plain" className={link}>
          All docs in one file: llms-full.txt
        </a>
      </p>
    </>
  );
}
