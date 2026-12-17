import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BlogChart, ConstraintStrip } from "@/components/blog-charts";
import { CodeBlock } from "@/components/code-block";
import { A, C, Formula, H2, H3, OL, P, Table, UL } from "@/components/prose";
import {
  type Block,
  bodyOf,
  formatDate,
  type Inline,
  markdownPath,
  parseMarkdown,
  plainText,
  POSTS,
  postBySlug,
  postUrl,
  readingMinutes,
  SERIES,
} from "@/lib/blog";
import { graph, JsonLd } from "@/lib/jsonld";
import { SITE } from "@/lib/site";

export const dynamicParams = false;

export function generateStaticParams() {
  return POSTS.map((p) => ({ slug: p.slug }));
}

type Props = { params: Promise<{ slug: string }> };

/** The post's Markdown twin is its source: public/blog/<slug>.md, read at build time. */
const markdownOf = (slug: string) => readFileSync(join(process.cwd(), "public", "blog", `${slug}.md`), "utf8");

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const post = postBySlug(slug);
  if (!post) return {};
  const path = `/blog/${post.slug}`;
  return {
    title: post.title,
    description: post.dek,
    alternates: {
      canonical: path,
      types: {
        "text/markdown": [{ url: markdownPath(post), title: `${post.title} as Markdown` }],
        "application/rss+xml": [{ url: "/feed.xml", title: `${SITE.name} blog` }],
      },
    },
    openGraph: {
      type: "article",
      url: path,
      siteName: SITE.name,
      title: post.title,
      description: post.dek,
      publishedTime: post.published,
      section: SERIES.title,
    },
    twitter: { card: "summary_large_image", title: post.title, description: post.dek },
  };
}

function Inlines({ c }: { c: Inline[] }) {
  return (
    <>
      {c.map((i, k) => {
        switch (i.t) {
          case "text":
            return i.v;
          case "code":
            return <C key={k}>{i.v}</C>;
          case "strong":
            return (
              <strong key={k} className="font-semibold text-ink">
                <Inlines c={i.c} />
              </strong>
            );
          case "em":
            return (
              <em key={k}>
                <Inlines c={i.c} />
              </em>
            );
          case "link":
            return (
              <A key={k} href={i.href}>
                <Inlines c={i.c} />
              </A>
            );
        }
      })}
    </>
  );
}

function Body({ blocks }: { blocks: Block[] }) {
  return blocks.map((b, k) => {
    switch (b.t) {
      case "h2":
        return (
          <H2 key={k} id={b.id}>
            <Inlines c={b.c} />
          </H2>
        );
      case "h3":
        return (
          <H3 key={k}>
            <Inlines c={b.c} />
          </H3>
        );
      case "p":
        return (
          <P key={k}>
            <Inlines c={b.c} />
          </P>
        );
      case "ul":
      case "ol": {
        const List = b.t === "ul" ? UL : OL;
        return (
          <List key={k}>
            {b.items.map((it, j) => (
              <li key={j}>
                <Inlines c={it} />
              </li>
            ))}
          </List>
        );
      }
      case "code":
        return <CodeBlock key={k} code={b.code} title={b.title || undefined} className="mt-6" />;
      case "formula":
        return <Formula key={k}>{b.v}</Formula>;
      case "quote":
        return (
          <blockquote key={k} className="mt-6 border-l-2 border-rule pl-5 text-[15.5px] leading-[1.7] text-graphite">
            {b.c.map((p, j) => (
              <p key={j} className={j ? "mt-3" : ""}>
                <Inlines c={p} />
              </p>
            ))}
          </blockquote>
        );
      case "table":
        return (
          <Table
            key={k}
            head={b.head.map(plainText)}
            rows={b.rows.map((r) => r.map((cell, j) => <Inlines key={j} c={cell} />))}
          />
        );
      case "figure":
        return (
          <figure key={k} className="mt-8 border border-rule bg-sheet">
            <BlogChart id={b.chart} />
            <figcaption className="border-t border-rule px-4 py-3 text-[13px] leading-relaxed text-graphite md:px-5">
              {b.caption.map((p, j) => (
                <p key={j} className={j ? "mt-2" : ""}>
                  <Inlines c={p} />
                </p>
              ))}
            </figcaption>
          </figure>
        );
    }
  });
}

export default async function PostPage({ params }: Props) {
  const { slug } = await params;
  const post = postBySlug(slug);
  if (!post) notFound();
  const markdown = markdownOf(post.slug);
  const body = bodyOf(markdown);
  const blocks = parseMarkdown(body);
  const url = postUrl(post);
  const i = POSTS.indexOf(post);
  const prev = POSTS[i - 1];
  const next = POSTS[i + 1];
  const meta = "underline decoration-rule underline-offset-2 hover:text-ink";

  const article = {
    "@type": "Article",
    "@id": `${url}#article`,
    headline: post.title,
    description: post.dek,
    url,
    mainEntityOfPage: url,
    datePublished: post.published,
    dateModified: post.published,
    inLanguage: "en",
    wordCount: body.split(/\s+/).filter(Boolean).length,
    articleSection: SERIES.title,
    position: post.part,
    author: { "@type": "Organization", name: SITE.name, url: SITE.url },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.url },
    isPartOf: { "@id": `${SITE.url}/#website` },
    about: { "@id": `${SITE.url}/#software` },
    encoding: { "@type": "MediaObject", contentUrl: `${SITE.url}${markdownPath(post)}`, encodingFormat: "text/markdown" },
  };
  const breadcrumb = {
    "@type": "BreadcrumbList",
    "@id": `${url}#breadcrumb`,
    itemListElement: [
      { "@type": "ListItem", position: 1, name: SITE.name, item: SITE.url },
      { "@type": "ListItem", position: 2, name: "Blog", item: `${SITE.url}/blog` },
      { "@type": "ListItem", position: 3, name: post.title, item: url },
    ],
  };

  return (
    <main className="mx-auto max-w-[1240px] px-5 pb-8 pt-10 md:px-8 lg:pt-14">
      <JsonLd data={graph(article, breadcrumb)} />
      <article className="mx-auto max-w-[760px]">
        <header className="border-b border-rule pb-8">
          <nav aria-label="Breadcrumb" className="plate text-mute">
            <Link href="/blog" className="hover:text-ink">
              Blog
            </Link>
            <span aria-hidden className="px-2 text-rule">
              /
            </span>
            <span>
              Part {post.part} of {SERIES.total}
            </span>
          </nav>
          <div className="mt-5">
            <ConstraintStrip active={post.stage} waited={`Where work waited: ${post.waited.toLowerCase()}`} />
          </div>
          <h1 className="wide mt-5 text-[2.25rem] font-extrabold leading-[1.02] tracking-[-0.015em] md:text-[2.75rem]">{post.title}</h1>
          <p className="mt-4 max-w-[62ch] text-[17px] leading-relaxed text-graphite">{post.dek}</p>
          <p className="mt-5 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11.5px] text-mute">
            <time dateTime={post.published}>{formatDate(post.published)}</time>
            <span>{readingMinutes(body)} min read</span>
            <span>
              Part {post.part} of {SERIES.total} in{" "}
              <Link href="/blog" className={meta}>
                {SERIES.title}
              </Link>
              {post.note ? `, ${post.note}` : ""}
            </span>
            <a href={markdownPath(post)} type="text/markdown" className={meta}>
              Read as Markdown
            </a>
            <a href="/feed.xml" type="application/rss+xml" className={meta}>
              RSS
            </a>
          </p>
        </header>

        <div className="pb-4">
          <Body blocks={blocks} />
        </div>

        <nav aria-label="Series" className="mt-16 grid grid-cols-2 gap-4 border-t border-rule pt-6 text-sm">
          {prev ? (
            <Link href={`/blog/${prev.slug}`} className="group">
              <span className="plate block text-mute">Part {prev.part}</span>
              <span className="mt-1 block font-semibold group-hover:underline">{prev.title}</span>
            </Link>
          ) : (
            <Link href="/blog" className="group">
              <span className="plate block text-mute">The series</span>
              <span className="mt-1 block font-semibold group-hover:underline">{SERIES.title}</span>
            </Link>
          )}
          {next ? (
            <Link href={`/blog/${next.slug}`} className="group text-right">
              <span className="plate block text-mute">Part {next.part}</span>
              <span className="mt-1 block font-semibold group-hover:underline">{next.title}</span>
            </Link>
          ) : (
            <Link href="/blog#upcoming" className="group text-right">
              <span className="plate block text-mute">
                Parts {POSTS.length + 1} to {SERIES.total}
              </span>
              <span className="mt-1 block font-semibold group-hover:underline">Upcoming in the series</span>
            </Link>
          )}
        </nav>
      </article>
    </main>
  );
}
