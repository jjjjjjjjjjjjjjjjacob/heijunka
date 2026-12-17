import type { MetadataRoute } from "next";
import { POSTS } from "@/lib/blog";
import { DOCS } from "@/lib/docs-nav";
import { SITE } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date(SITE.updated);
  const entry = (path: string, priority: number, modified: Date = lastModified): MetadataRoute.Sitemap[number] => ({
    url: `${SITE.url}${path}`,
    lastModified: modified,
    priority,
  });
  return [
    entry("/", 1),
    ...DOCS.map((d) => entry(d.href, 0.8)),
    entry("/blog", 0.7),
    ...POSTS.map((p) => entry(`/blog/${p.slug}`, 0.6, new Date(p.published))),
    entry("/llms.txt", 0.5),
    entry("/llms-full.txt", 0.5),
  ];
}
