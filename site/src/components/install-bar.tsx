"use client";

import { useEffect, useRef, useState } from "react";
import { INSTALL } from "@/lib/site";

type InstallId = (typeof INSTALL)[number]["id"];

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API refused (insecure context or permissions): fall back to a hidden selection.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function InstallBar() {
  const [active, setActive] = useState<InstallId>("npm");
  const [copied, setCopied] = useState(false);
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const current = INSTALL.find((i) => i.id === active) ?? INSTALL[0];

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  function select(id: InstallId) {
    setActive(id);
    setCopied(false);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    const i = INSTALL.findIndex((t) => t.id === active);
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = INSTALL[(i + step + INSTALL.length) % INSTALL.length];
    select(next.id);
    tabs.current[next.id]?.focus();
  }

  async function onCopy() {
    if (!(await copyText(current.command))) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="min-w-0 border border-ink bg-sheet">
      <div role="tablist" aria-label="Install with" className="flex border-b border-rule" onKeyDown={onKeyDown}>
        {INSTALL.map((t) => {
          const on = t.id === active;
          return (
            <button
              key={t.id}
              ref={(el) => {
                tabs.current[t.id] = el;
              }}
              role="tab"
              id={`install-tab-${t.id}`}
              aria-selected={on}
              aria-controls="install-panel"
              tabIndex={on ? 0 : -1}
              onClick={() => select(t.id)}
              className={`plate -mb-px border-b-2 px-4 py-2.5 transition-colors ${on ? "border-ink text-ink" : "border-transparent text-mute hover:text-ink"}`}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id="install-panel" aria-labelledby={`install-tab-${active}`} className="flex items-center gap-3 py-2 pl-4 pr-2">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap py-1.5 text-[13px]">
          <span aria-hidden className="select-none text-mute">
            ${" "}
          </span>
          {current.command}
        </code>
        <button
          type="button"
          onClick={onCopy}
          className="plate shrink-0 border border-ink px-3 py-2 transition-colors hover:bg-ink hover:text-paper"
          aria-label={`Copy ${current.label} install command`}
        >
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
    </div>
  );
}
