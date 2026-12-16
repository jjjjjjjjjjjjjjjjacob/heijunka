import type { MetadataRoute } from "next";
import { DOCS } from "@/lib/docs-nav";
import { SITE } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: SITE.url, priority: 1 }, ...DOCS.map((d) => ({ url: `${SITE.url}${d.href}`, priority: 0.8 }))];
}
