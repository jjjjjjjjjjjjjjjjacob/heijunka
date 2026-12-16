/** A comment starts a line, or follows two spaces. That keeps `role@project#n` and URLs intact. */
const COMMENT = /(^\s*#|\s{2,}#)/;

function Line({ text }: { text: string }) {
  const m = COMMENT.exec(text);
  if (!m) return <>{text}</>;
  const at = m.index + m[0].indexOf("#");
  return (
    <>
      {text.slice(0, at)}
      <span className="text-mute">{text.slice(at)}</span>
    </>
  );
}

export function CodeBlock({ code, title, className = "" }: { code: string; title?: string; className?: string }) {
  const lines = code.replace(/\n$/, "").split("\n");
  return (
    <figure className={`min-w-0 border border-rule bg-sheet ${className}`}>
      {title ? <figcaption className="border-b border-rule px-4 py-2 font-mono text-[11px] text-mute">{title}</figcaption> : null}
      <pre className="overflow-x-auto px-4 py-3.5 text-[12.5px] leading-[1.7] text-ink">
        <code>
          {lines.map((line, i) => (
            <span key={i} className="block min-h-[1.7em]">
              <Line text={line} />
            </span>
          ))}
        </code>
      </pre>
    </figure>
  );
}
