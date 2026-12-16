/** The heijunka mark: a hexagon holding three leveled rows. Each row mixes different work; every row has the same total. */
export function HexMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} role={title ? "img" : undefined} aria-hidden={title ? undefined : true}>
      {title ? <title>{title}</title> : null}
      <path d="M16 1 28.99 8.5v15L16 31 3.01 23.5v-15Z" fill="currentColor" />
      <g fill="var(--color-paper)">
        <rect x="8" y="9.5" width="10.5" height="3" />
        <rect x="20" y="9.5" width="4" height="3" />
        <rect x="8" y="14.5" width="4" height="3" />
        <rect x="13.5" y="14.5" width="10.5" height="3" />
        <rect x="8" y="19.5" width="7.25" height="3" />
        <rect x="16.75" y="19.5" width="7.25" height="3" />
      </g>
    </svg>
  );
}
