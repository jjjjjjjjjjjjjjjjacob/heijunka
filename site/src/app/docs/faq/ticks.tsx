/** Text whose backtick spans render as code, through the caller's code component. */
export function Ticks({ text, code: Code }: { text: string; code: (props: { children: React.ReactNode }) => React.ReactNode }) {
  return (
    <>
      {text.split("`").map((part, i) => (i % 2 ? <Code key={i}>{part}</Code> : part))}
    </>
  );
}
