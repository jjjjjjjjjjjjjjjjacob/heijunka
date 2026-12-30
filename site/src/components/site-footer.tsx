import Link from "next/link";
import { HexMark } from "@/components/hex-mark";
import { SITE } from "@/lib/site";

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-rule">
      <div className="mx-auto flex max-w-[1240px] flex-col gap-6 px-5 py-10 text-sm md:flex-row md:items-center md:px-8">
        <div className="flex items-center gap-2.5">
          <HexMark className="size-5 text-ink" />
          <span className="wide font-bold">heijunka</span>
          <span className="font-mono text-[11px] text-mute">v{SITE.version} · MIT-licensed engine</span>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-2 text-graphite md:ml-auto">
          <Link href="/docs" className="hover:text-ink">
            Docs
          </Link>
          <Link href="/docs/faq" className="hover:text-ink">
            FAQ
          </Link>
          <Link href="/blog" className="hover:text-ink">
            Blog
          </Link>
          <a href="/feed.xml" type="application/rss+xml" className="hover:text-ink">
            RSS
          </a>
          <a href="/llms.txt" type="text/plain" className="hover:text-ink">
            For agents: llms.txt
          </a>
          <a href={SITE.github} className="hover:text-ink" rel="noreferrer">
            GitHub
          </a>
          <a href={SITE.npm} className="hover:text-ink" rel="noreferrer">
            npm
          </a>
          <a href={`${SITE.github}/blob/main/LICENSE`} className="hover:text-ink" rel="noreferrer">
            License
          </a>
        </nav>
      </div>
    </footer>
  );
}
