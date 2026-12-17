import Link from "next/link";
import { HexMark } from "@/components/hex-mark";
import { SITE } from "@/lib/site";

/** `wide`: shown only from the md breakpoint up. */
const NAV = [
  { href: "/docs", label: "Docs", wide: false },
  { href: "/docs/placement", label: "Placement", wide: true },
  { href: "/docs/harnesses", label: "Harnesses", wide: true },
  { href: "/docs/cli", label: "CLI", wide: true },
  { href: "/blog", label: "Blog", wide: false },
] as const;

export function SiteHeader() {
  return (
    <header className="border-b border-rule">
      <div className="mx-auto flex h-14 max-w-[1240px] items-center gap-6 px-5 md:px-8">
        <Link href="/" className="flex items-center gap-2.5" aria-label="heijunka home">
          <HexMark className="size-6 text-ink" />
          <span className="wide text-[17px] font-bold tracking-tight">heijunka</span>
        </Link>
        <span className="hidden font-mono text-[11px] text-mute sm:inline">v{SITE.version}</span>
        <nav aria-label="Primary" className="ml-auto flex items-center gap-5 text-sm">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} className={`text-graphite hover:text-ink ${item.wide ? "hidden md:inline" : ""}`}>
              {item.label}
            </Link>
          ))}
          <a href={SITE.github} className="text-graphite hover:text-ink" rel="noreferrer">
            GitHub
          </a>
        </nav>
      </div>
    </header>
  );
}
