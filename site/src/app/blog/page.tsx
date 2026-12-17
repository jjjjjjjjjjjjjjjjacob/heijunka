import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import Link from "next/link";
import { ConstraintStrip } from "@/components/blog-charts";
import { bodyOf, formatDate, markdownPath, POSTS, postUrl, readingMinutes, SERIES, UPCOMING } from "@/lib/blog";
import { graph, JsonLd } from "@/lib/jsonld";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Blog: ${SERIES.title}`,
  description: SERIES.summary,
  alternates: {
    canonical: "/blog",
    types: { "application/rss+xml": [{ url: "/feed.xml", title: `${SITE.name} blog` }] },
  },
  openGraph: { type: "website", url: "/blog", siteName: SITE.name, title: SERIES.title, description: SERIES.summary },
};

const minutes = (slug: string) => readingMinutes(bodyOf(readFileSync(join(process.cwd(), "public", "blog", `${slug}.md`), "utf8")));

export default function BlogIndex() {
  const link = "underline decoration-rule underline-offset-2 hover:text-ink";
  const blog = {
    "@type": "Blog",
    "@id": `${SITE.url}/blog#blog`,
    name: `${SITE.name} blog`,
    headline: SERIES.title,
    description: SERIES.summary,
    url: `${SITE.url}/blog`,
    inLanguage: "en",
    isPartOf: { "@id": `${SITE.url}/#website` },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.url },
    blogPost: POSTS.map((p) => ({ "@type": "Article", "@id": `${postUrl(p)}#article`, headline: p.title, url: postUrl(p), datePublished: p.published })),
  };
  const breadcrumb = {
    "@type": "BreadcrumbList",
    "@id": `${SITE.url}/blog#breadcrumb`,
    itemListElement: [
      { "@type": "ListItem", position: 1, name: SITE.name, item: SITE.url },
      { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE.url}/blog` },
    ],
  };

  return (
    <main className="mx-auto max-w-[1240px] px-5 pb-8 pt-10 md:px-8 lg:pt-14">
      <JsonLd data={graph(blog, breadcrumb)} />
      <div className="mx-auto max-w-[860px]">
        <header className="border-b border-rule pb-8">
          <p className="plate text-mute">Blog · a series in {SERIES.total} parts</p>
          <h1 className="wide mt-3 text-[2.25rem] font-extrabold leading-[1.02] tracking-[-0.015em] md:text-[2.75rem]">{SERIES.title}</h1>
          <p className="mt-4 max-w-[62ch] text-[17px] leading-relaxed text-graphite">{SERIES.summary}</p>
          <p className="mt-4 max-w-[62ch] text-[15px] leading-relaxed text-graphite">
            Each post opens on the stage where the work waited: <span className="font-medium text-ink">edit, place, check, land, deploy</span>. The
            charts use the same colors in every post. Gray is work that waited or was attempted. Green is work that ran or landed.
          </p>
          <p className="mt-5 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px] text-mute">
            <span>
              {POSTS.length} of {SERIES.total} published
            </span>
            <a href="/feed.xml" type="application/rss+xml" className={link}>
              RSS feed
            </a>
            <span>Every post is also plain Markdown</span>
          </p>
        </header>

        <ol aria-label="Published posts" className="divide-y divide-rule border-b border-rule">
          {POSTS.map((p) => (
            <li key={p.slug} className="grid gap-3 py-8 md:grid-cols-[120px_minmax(0,1fr)] md:gap-8">
              <div className="plate pt-1 text-mute">
                Part {p.part}
                {p.note ? <span className="mt-1 block normal-case tracking-normal text-[11.5px] font-normal">{p.note}</span> : null}
              </div>
              <article>
                <ConstraintStrip active={p.stage} waited={p.waited} compact />
                <h2 className="semiwide mt-3 text-[1.5rem] font-bold leading-tight tracking-[-0.01em]">
                  <Link href={`/blog/${p.slug}`} className="hover:underline">
                    {p.title}
                  </Link>
                </h2>
                <p className="mt-2 max-w-[62ch] text-[15.5px] leading-[1.65] text-graphite">{p.dek}</p>
                <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px] text-mute">
                  <time dateTime={p.published}>{formatDate(p.published)}</time>
                  <span>{minutes(p.slug)} min read</span>
                  <a href={markdownPath(p)} type="text/markdown" className={link}>
                    Markdown
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ol>

        <section aria-labelledby="upcoming" className="mt-14">
          <h2 id="upcoming" className="semiwide scroll-mt-8 text-[1.5rem] font-bold leading-tight tracking-[-0.01em]">
            Upcoming in the series
          </h2>
          <p className="mt-3 max-w-[62ch] text-[15px] leading-relaxed text-graphite">
            Published one at a time, each grounded in a real incident log and the fix that resolved it. Later parts wait on their measurement windows.
          </p>
          <ol aria-label="Planned posts" className="mt-6 divide-y divide-rule border-y border-rule">
            {UPCOMING.map((u) => (
              <li key={u.part} className="grid gap-3 py-6 md:grid-cols-[120px_minmax(0,1fr)] md:gap-8">
                <div className="plate pt-1 text-mute">Part {u.part}</div>
                <div className="opacity-80">
                  <ConstraintStrip active={u.stage} waited={u.waited} compact />
                  <h3 className="semiwide mt-3 text-[1.25rem] font-bold leading-tight text-graphite">{u.title}</h3>
                  <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-graphite">
                    <span className="plate border border-dashed border-mute px-1.5 py-px text-[10px] text-mute">Planned</span>
                    <span>{u.status}</span>
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </main>
  );
}
