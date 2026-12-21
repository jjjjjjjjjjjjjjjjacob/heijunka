import { ImageResponse } from "next/og";
import { formatDate, POSTS, postBySlug } from "@/lib/blog";
import { SITE } from "@/lib/site";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = `${SITE.name} blog`;

export function generateStaticParams() {
  return POSTS.map((p) => ({ slug: p.slug }));
}

type Font = { name: string; data: ArrayBuffer; weight: 400 | 800; style: "normal" };

async function googleFont(query: string, weight: Font["weight"]): Promise<Font | null> {
  try {
    const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${query}&display=swap`)).text();
    const url = /src: url\((.+?\.ttf)\)/.exec(css)?.[1];
    if (!url) return null;
    const res = await fetch(url);
    return res.ok ? { name: "Archivo", data: await res.arrayBuffer(), weight, style: "normal" } : null;
  } catch {
    return null;
  }
}

const INK = "#111316";
const PAPER = "#eceee9";

export default async function BlogPostOpengraphImage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = postBySlug(slug);
  const title = post?.title ?? SITE.tagline;
  const dek = post?.dek ?? SITE.description;
  const meta = post ? `${formatDate(post.published)} · ${post.waited}` : SITE.name;
  const fonts = (await Promise.all([googleFont("Archivo:wdth,wght@125,800", 800), googleFont("Archivo:wght@400", 400)])).filter((f): f is Font => f !== null);

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: PAPER, color: INK, padding: 68, fontFamily: "Archivo" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <svg width="46" height="46" viewBox="0 0 32 32">
              <path d="M16 1 28.99 8.5v15L16 31 3.01 23.5v-15Z" fill={INK} />
              <rect x="8" y="9.5" width="10.5" height="3" fill={PAPER} />
              <rect x="20" y="9.5" width="4" height="3" fill={PAPER} />
              <rect x="8" y="14.5" width="4" height="3" fill={PAPER} />
              <rect x="13.5" y="14.5" width="10.5" height="3" fill={PAPER} />
              <rect x="8" y="19.5" width="7.25" height="3" fill={PAPER} />
              <rect x="16.75" y="19.5" width="7.25" height="3" fill={PAPER} />
            </svg>
            <div style={{ fontSize: 34, fontWeight: 800 }}>heijunka</div>
          </div>
          <div style={{ fontSize: 22, fontWeight: 400, color: "#474c54" }}>{meta}</div>
        </div>
        <div style={{ display: "flex", marginTop: 48, fontSize: 70, fontWeight: 800, lineHeight: 1.02, letterSpacing: -1.8, maxWidth: 1040 }}>{title}</div>
        <div style={{ display: "flex", marginTop: 28, fontSize: 27, fontWeight: 400, lineHeight: 1.4, color: "#343941", maxWidth: 1000 }}>{dek}</div>
        <div style={{ display: "flex", marginTop: "auto", alignItems: "center", justifyContent: "space-between", borderTop: "1px solid #c6cbc3", paddingTop: 24 }}>
          <div style={{ fontSize: 22, fontWeight: 400, color: "#474c54" }}>heijunka.ai/blog</div>
          <div style={{ display: "flex", gap: 12 }}>
            {["#34c27a", "#f2b51d", "#f0503f"].map((c) => (
              <div key={c} style={{ width: 16, height: 16, borderRadius: 8, background: c }} />
            ))}
          </div>
        </div>
      </div>
    ),
    { ...size, fonts: fonts.length ? fonts : undefined },
  );
}
