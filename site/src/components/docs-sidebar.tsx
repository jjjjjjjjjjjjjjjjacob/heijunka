"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { DOCS } from "@/lib/docs-nav";

export function DocsSidebar() {
  const path = usePathname();
  return (
    <nav aria-label="Docs" className="text-sm">
      <ul className="flex gap-x-5 gap-y-2 overflow-x-auto border-b border-rule pb-3 lg:block lg:border-0 lg:pb-0">
        {DOCS.map((page) => {
          const on = page.href === path;
          return (
            <li key={page.href} className="shrink-0 lg:mb-5">
              <Link
                href={page.href}
                aria-current={on ? "page" : undefined}
                className={`block lg:border-l-2 lg:pl-3 ${on ? "font-semibold text-ink lg:border-ink" : "text-graphite hover:text-ink lg:border-transparent"}`}
              >
                {page.title}
              </Link>
              {on ? (
                <ul className="mt-2 hidden border-l border-rule lg:block">
                  {page.sections.map((s) => (
                    <li key={s.id}>
                      <a href={`#${s.id}`} className="block py-1 pl-[14px] text-[13px] text-mute hover:text-ink">
                        {s.title}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
