import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import Link from "next/link";
import { ConstraintStrip, PostHero } from "@/components/blog-charts";
import { BLOG, bodyOf, formatDate, markdownPath, POSTS, postUrl, readingMinutes } from "@/lib/blog";
import { graph, JsonLd } from "@/lib/jsonld";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: BLOG.title,
  description: BLOG.description,
  alternates: {
    canonical: "/blog",
    types: { "application/rss+xml": [{ url: "/feed.xml", title: `${SITE.name} blog` }] },
  },
  openGraph: {
    type: "website",
    url: "/blog",
    siteName: SITE.name,
    title: `${SITE.name} blog`,
    description: BLOG.description,
    images: [{ url: "/opengraph-image", width: 1200, height: 630, alt: `${SITE.name} blog` }],
  },
  twitter: {
    card: "summary_large_image",
    title: `${SITE.name} blog`,
    description: BLOG.description,
    images: ["/opengraph-image"],
  },
};

const minutes = (slug: string) => readingMinutes(bodyOf(readFileSync(join(process.cwd(), "public", "blog", `${slug}.md`), "utf8")));

export default function BlogIndex() {
  const link = "underline decoration-rule underline-offset-2 hover:text-ink";
  const posts = [...POSTS].sort((a, b) => b.published.localeCompare(a.published));
  const blog = {
    "@type": "Blog",
    "@id": `${SITE.url}/blog#blog`,
    name: `${SITE.name} blog`,
    headline: `${SITE.name} blog`,
    description: BLOG.description,
    url: `${SITE.url}/blog`,
    inLanguage: "en",
    isPartOf: { "@id": `${SITE.url}/#website` },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.url },
    blogPost: posts.map((p) => ({ "@type": "Article", "@id": `${postUrl(p)}#article`, headline: p.title, url: postUrl(p), datePublished: p.published })),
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
          <h1 className="wide text-[2.25rem] font-extrabold leading-[1.02] tracking-[-0.015em] md:text-[2.75rem]">{BLOG.title}</h1>
          <p className="mt-4 max-w-[62ch] text-[17px] leading-relaxed text-graphite">{BLOG.description}</p>
          <p className="mt-5 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px] text-mute">
            <a href="/feed.xml" type="application/rss+xml" className={link}>
              RSS feed
            </a>
            <span>Every post is also plain Markdown</span>
          </p>
        </header>

        <ol aria-label="Blog posts" className="divide-y divide-rule border-b border-rule">
          {posts.map((p, i) => (
            <li key={p.slug} className="grid gap-3 py-8 md:grid-cols-[150px_minmax(0,1fr)] md:gap-8">
              {i === 0 ? <PostHero slug={p.slug} className="md:col-span-2" /> : null}
              <div className="pt-1 font-mono text-[11.5px] text-mute">
                <time dateTime={p.published} className="block text-graphite">
                  {formatDate(p.published)}
                </time>
                <span className="mt-1 block">{minutes(p.slug)} min read</span>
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
                  <Link href={`/blog/${p.slug}`} className={link}>
                    Read post
                  </Link>
                  <a href={markdownPath(p)} type="text/markdown" className={link}>
                    Markdown
                  </a>
                </p>
              </article>
            </li>
          ))}
        </ol>
      </div>
    </main>
  );
}
