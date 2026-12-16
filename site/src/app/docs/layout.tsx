import { DocsSidebar } from "@/components/docs-sidebar";

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto grid max-w-[1240px] grid-cols-1 gap-8 px-5 pt-10 md:px-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-14 lg:pt-14">
      <aside className="min-w-0 lg:sticky lg:top-8 lg:self-start">
        <DocsSidebar />
      </aside>
      <main className="min-w-0 max-w-[780px]">{children}</main>
    </div>
  );
}
