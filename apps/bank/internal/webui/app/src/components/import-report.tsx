import type { RawInput } from "@/lib/api";

const issueLabels = new Map([
  ["missing_media", "Missing media"],
  ["rejected", "Rejected"],
  ["skipped", "Skipped"],
  ["unsupported", "Unsupported content"],
  ["damaged", "Damaged"],
  ["incomplete", "Incomplete"],
  ["dropped", "Left out on purpose"],
]);
const issueLabel = (kind: string) => issueLabels.get(kind) ?? kind;

export function ImportReport({ report }: { report: RawInput["report"] }) {
  const { duplicates: known, ...stored } = report.library;
  const counters: [label: string, count: number][] = [
    ["Messages imported", report.inserted],
    ["Already present", report.duplicates],
    ["Retired", report.retired],
    ["Attachments stored", report.attachments],
    ["Library records imported", Object.values(stored).reduce((sum, count) => sum + count, 0)],
    ["Library records present", known],
    ...Object.entries(report.issues ?? {}).map(([kind, count]): [string, number] => [
      issueLabel(kind),
      count,
    ]),
  ];
  const details = [
    ...new Set((report.details ?? []).map(({ kind, detail }) => `${issueLabel(kind)}: ${detail}`)),
  ];
  return (
    <>
      <dl className="my-4 flex flex-wrap gap-x-8 gap-y-3">
        {counters
          .filter(([, count]) => count > 0)
          .map(([label, count]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd>{count}</dd>
            </div>
          ))}
      </dl>
      {details.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm">{details.length} saved details</summary>
          <ul className="mt-2 list-inside list-disc text-sm">
            {details.map((detail) => (
              <li key={detail} className="break-all">
                {detail}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
