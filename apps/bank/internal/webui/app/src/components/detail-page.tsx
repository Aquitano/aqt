import { Badge } from "@aqt/ui/components/badge";
import { Spinner } from "@aqt/ui/components/spinner";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { ErrorNotice, SourceLabel } from "@/components/library-common";

/** The scrolling page of one record, or its loading or error state. */
export function DetailPage<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) return <DetailSpinner />;
  if (query.isError) return <DetailError error={query.error} />;
  return (
    <article className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-5 p-4 md:p-7">{children(query.data)}</div>
    </article>
  );
}

export function DetailSpinner() {
  return (
    <div className="flex h-full items-center justify-center">
      <Spinner className="size-5" />
    </div>
  );
}

export function DetailError({ error }: { error: Error }) {
  return (
    <div className="p-5">
      <ErrorNotice error={error} />
    </div>
  );
}

export function DetailHeader({
  title,
  badges,
  record,
  children,
}: {
  title: string;
  badges: (string | number | undefined)[];
  record: { source: string; account?: string };
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {badges.map((badge) => badge && <Badge key={badge}>{badge}</Badge>)}
        <SourceLabel source={record.source} account={record.account} />
      </div>
      <h2 className="text-2xl font-semibold tracking-tight break-words">{title}</h2>
      {children}
    </header>
  );
}

/** A definition list of the facts that are known; an undefined value drops its row. */
export function Facts({ facts }: { facts: [label: string, value: ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 break-words">
      {facts
        .filter(([, value]) => value !== undefined)
        .map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="whitespace-pre-wrap">{value}</dd>
          </div>
        ))}
    </dl>
  );
}
