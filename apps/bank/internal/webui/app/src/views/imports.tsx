import { useInfiniteQuery } from "@tanstack/react-query";

import { ImportReport } from "@/components/import-report";
import { LibraryImportForm } from "@/components/library-import";
import { flatten, PagedList } from "@/components/list";
import { getRawInputs, PAGE_SIZE } from "@/lib/api";

const statusLabels = new Map([
  ["running", "Unfinished or running"],
  ["gaps", "Completed with notes"],
]);

export function ImportsView() {
  const query = useInfiniteQuery({
    queryKey: ["raw-inputs"],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => getRawInputs(pageParam),
    getNextPageParam: (last) => (last.length === PAGE_SIZE ? last.at(-1)?.id : undefined),
    select: flatten,
    refetchInterval: 10000,
  });
  return (
    <main className="min-h-0 flex-1 overflow-y-auto p-6">
      <LibraryImportForm />
      <h2 className="text-lg font-semibold">Imports</h2>
      <p className="mb-5 text-sm text-muted-foreground">
        Every input is stored before it is read. Each one shows the outcome of its latest import,
        and an input that failed can be replayed with bank reimport.
      </p>
      <PagedList
        query={query}
        rows={query.data}
        empty={<p>No imports recorded yet.</p>}
        more="Older imports"
      >
        {(input) => (
          <article key={input.id} className="mb-4 rounded-lg border p-4">
            <div className="flex flex-wrap items-baseline gap-3">
              <h3 className="font-medium">{input.kind}</h3>
              <span
                className={input.status === "complete" ? "text-muted-foreground" : "text-amber-400"}
              >
                {statusLabels.get(input.status) ?? input.status}
              </span>
              <time className="ml-auto text-xs text-muted-foreground">
                {new Date(input.received_at).toLocaleString()}
              </time>
            </div>
            <p className="mt-1 text-xs break-all text-muted-foreground">
              #{input.id} {input.name}
            </p>
            <ImportReport report={input.report} />
            {input.error && <p className="text-sm break-words text-red-400">{input.error}</p>}
          </article>
        )}
      </PagedList>
    </main>
  );
}
