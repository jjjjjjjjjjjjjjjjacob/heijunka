import Link from "next/link";
import { DOCS, type DocPage, pageFor } from "@/lib/docs-nav";

export function DocHeader({ href }: { href: string }) {
  const page = pageFor(href);
  return (
    <header className="border-b border-rule pb-8">
      <p className="plate text-mute">Docs</p>
      <h1 className="wide mt-3 text-[2.25rem] font-extrabold leading-[1.02] tracking-[-0.015em] md:text-[2.75rem]">{page.title}</h1>
      <p className="mt-4 max-w-[60ch] text-[17px] leading-relaxed text-graphite">{page.summary}</p>
    </header>
  );
}

export function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="semiwide group mt-14 scroll-mt-8 text-[1.5rem] font-bold leading-tight tracking-[-0.01em]">
      <a href={`#${id}`} className="no-underline">
        {children}
        <span aria-hidden className="ml-2 text-rule opacity-0 transition-opacity group-hover:opacity-100">
          #
        </span>
      </a>
    </h2>
  );
}

export function H3({ children }: { children: React.ReactNode }) {
  return <h3 className="mt-8 text-[1.0625rem] font-semibold">{children}</h3>;
}

export function P({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-[15.5px] leading-[1.7] text-graphite">{children}</p>;
}

export function UL({ children }: { children: React.ReactNode }) {
  return <ul className="mt-4 grid list-[square] gap-2 pl-5 text-[15.5px] leading-[1.65] text-graphite marker:text-rule">{children}</ul>;
}

export function OL({ children }: { children: React.ReactNode }) {
  return <ol className="mt-4 grid list-decimal gap-2 pl-5 text-[15.5px] leading-[1.65] text-graphite marker:font-mono marker:text-[12px] marker:text-mute">{children}</ol>;
}

/** Inline code. */
export function C({ children }: { children: React.ReactNode }) {
  return <code className="break-words bg-sheet px-1 py-px text-[0.85em] text-ink ring-1 ring-rule [box-decoration-break:clone]">{children}</code>;
}

export function Table({ head, rows, caption }: { head: string[]; rows: React.ReactNode[][]; caption?: string }) {
  return (
    <div className="mt-6 overflow-x-auto border border-rule bg-sheet">
      <table className="w-full text-left text-[13.5px]">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead>
          <tr className="border-b border-rule">
            {head.map((h) => (
              <th key={h} scope="col" className="plate whitespace-nowrap px-4 py-2.5 text-mute">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-rule align-top last:border-0">
              {row.map((cell, j) => (
                <td key={j} className={`px-4 py-2.5 ${j === 0 ? "whitespace-nowrap font-medium text-ink" : "text-graphite"}`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A formula, set as a block. */
export function Formula({ children }: { children: React.ReactNode }) {
  return <div className="mt-6 overflow-x-auto whitespace-nowrap border-l-2 border-ink bg-sheet px-5 py-4 font-mono text-[13px] leading-[1.9] text-ink">{children}</div>;
}

export function Note({ children }: { children: React.ReactNode }) {
  return <aside className="mt-6 border border-rule px-5 py-4 text-[14.5px] leading-relaxed text-graphite">{children}</aside>;
}

export function Pager({ href }: { href: string }) {
  const i = DOCS.findIndex((d) => d.href === href);
  const prev: DocPage | undefined = DOCS[i - 1];
  const next: DocPage | undefined = DOCS[i + 1];
  return (
    <nav aria-label="Docs pages" className="mt-20 grid grid-cols-2 gap-4 border-t border-rule pt-6 text-sm">
      {prev ? (
        <Link href={prev.href} className="group">
          <span className="plate block text-mute">Previous</span>
          <span className="mt-1 block font-semibold group-hover:underline">{prev.title}</span>
        </Link>
      ) : (
        <span />
      )}
      {next ? (
        <Link href={next.href} className="group text-right">
          <span className="plate block text-mute">Next</span>
          <span className="mt-1 block font-semibold group-hover:underline">{next.title}</span>
        </Link>
      ) : null}
    </nav>
  );
}

/** An inline link: internal paths use the router, others open as plain anchors. */
export function A({ href, children }: { href: string; children: React.ReactNode }) {
  const cls = "text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink";
  return href.startsWith("/") ? (
    <Link href={href} className={cls}>
      {children}
    </Link>
  ) : (
    <a href={href} className={cls} rel="noreferrer">
      {children}
    </a>
  );
}
