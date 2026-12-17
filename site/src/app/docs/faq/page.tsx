import { CodeBlock } from "@/components/code-block";
import { A, C, DocHeader, H2, OL, P, Pager } from "@/components/prose";
import { pageFor } from "@/lib/docs-nav";
import { faqPage } from "@/lib/jsonld";
import { DocMeta, docMetadata } from "../doc-meta";
import { answerText, QUESTIONS } from "./questions";
import { Ticks } from "./ticks";

const HREF = "/docs/faq";

// The sidebar reads its section list from docs-nav.ts. Fail the build when it drifts from QUESTIONS.
if (pageFor(HREF).sections.map((s) => s.id).join() !== QUESTIONS.map((q) => q.id).join()) {
  throw new Error("docs-nav.ts /docs/faq sections do not match QUESTIONS in questions.ts");
}

export const metadata = docMetadata(HREF);

export default function Faq() {
  return (
    <article>
      <DocHeader href={HREF} />
      <DocMeta href={HREF} extra={[faqPage(QUESTIONS.map((q) => ({ q: q.q, a: answerText(q) })), HREF)]} />

      <nav aria-label="Questions">
        <OL>
          {QUESTIONS.map((q) => (
            <li key={q.id}>
              <A href={`#${q.id}`}>{q.q}</A>
            </li>
          ))}
        </OL>
      </nav>

      {QUESTIONS.map((q) => (
        <section key={q.id} aria-labelledby={q.id}>
          <H2 id={q.id}>{q.q}</H2>
          <p className="mt-4 border-l-2 border-ink pl-4 text-[16px] leading-[1.65] text-ink">
            <Ticks text={q.short} code={C} />
          </p>
          {q.body.map((text) => (
            <P key={text}>
              <Ticks text={text} code={C} />
            </P>
          ))}
          {q.code?.map((block) => (
            <CodeBlock key={block.title} className="mt-5" title={block.title} code={block.code} />
          ))}
          <p className="mt-5 flex flex-wrap gap-x-4 gap-y-1 text-[13.5px] text-mute">
            <span className="plate">Read next</span>
            {q.related.map((r) => (
              <A key={r.href} href={r.href}>
                {r.label}
              </A>
            ))}
          </p>
        </section>
      ))}

      <Pager href={HREF} />
    </article>
  );
}
