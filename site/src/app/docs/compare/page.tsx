import { A, C, DocHeader, H2, H3, Note, P, Pager, Table, UL } from "@/components/prose";
import { pageFor } from "@/lib/docs-nav";
import { DocMeta, docMetadata } from "../doc-meta";
import { Ticks } from "../faq/ticks";
import { ALTERNATIVES, MATRIX, SKIP_WHEN, USE_WHEN } from "./fit";

const HREF = "/docs/compare";

// The sidebar reads its section list from docs-nav.ts. Fail the build when it drifts from ALTERNATIVES.
const SECTIONS = ["fit", "skip", "matrix", ...ALTERNATIVES.map((a) => a.id)];
if (pageFor(HREF).sections.map((s) => s.id).join() !== SECTIONS.join()) {
  throw new Error("docs-nav.ts /docs/compare sections do not match ALTERNATIVES in fit.ts");
}

export const metadata = docMetadata(HREF);

function List({ items }: { items: string[] }) {
  return (
    <UL>
      {items.map((item) => (
        <li key={item}>
          <Ticks text={item} code={C} />
        </li>
      ))}
    </UL>
  );
}

export default function Compare() {
  return (
    <article>
      <DocHeader href={HREF} />
      <DocMeta href={HREF} />

      <P>
        heijunka is a CLI for developers who run several coding agents on machines they own. It decides where heavy commands run, carries mail between
        harnesses, and holds tasks to contracts. It does not build agents, isolate code, or replace CI.
      </P>

      <H2 id="fit">Use heijunka when</H2>
      <List items={USE_WHEN} />

      <H2 id="skip">Do not use heijunka when</H2>
      <List items={SKIP_WHEN} />

      <H2 id="matrix">Comparison matrix</H2>
      <P>Each column is a kind of tool, not one product. The cells describe the usual setup.</P>
      <Table caption="heijunka compared with other ways to run coding agents" head={MATRIX.head} rows={MATRIX.rows} />

      {ALTERNATIVES.map((alt) => (
        <section key={alt.id} aria-labelledby={alt.id}>
          <H2 id={alt.id}>{alt.name}</H2>
          <p className="mt-3 font-mono text-[12px] text-mute">{alt.examples}</p>
          <H3>When it fits</H3>
          {alt.pick.map((text) => (
            <P key={text}>{text}</P>
          ))}
          <H3>How heijunka differs</H3>
          <List items={alt.differs} />
          <Note>
            <Ticks text={alt.both} code={C} />
          </Note>
        </section>
      ))}

      <P>
        For the details behind each claim, read <A href="/docs/placement">Placement</A>, <A href="/docs/harnesses">Harnesses</A> and the{" "}
        <A href="/docs/faq">FAQ</A>.
      </P>

      <Pager href={HREF} />
    </article>
  );
}
