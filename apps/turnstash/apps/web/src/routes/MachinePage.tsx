import { providerLabels } from "@aqt/turnstash-api";
import type { MachineDetail } from "@aqt/turnstash-api";
import { Badge } from "@aqt/ui/components/badge";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";

import { isUnauthorized } from "../api";
import { Async, RequestFailure } from "../components/Async";
import { DataTable } from "../components/DataTable";
import { Page } from "../components/Page";
import { Section } from "../components/Section";
import { StatsView } from "../components/StatsView";
import { FilterBar, useFilters } from "../filters";
import { dateTime, int } from "../format";
import { machineQuery } from "../queries";
import { usePreviousOverall } from "../trend";

const Streams = ({ detail }: { readonly detail: MachineDetail }) => (
  <Section
    title="Sources"
    note={
      detail.streamCount > detail.streams.length
        ? `${int(detail.streamCount)} streams synced, the ${detail.streams.length} most recent shown`
        : `${int(detail.streamCount)} streams synced from this machine`
    }
  >
    <DataTable
      rows={detail.streams}
      rowKey={(stream) => `${stream.provider}:${stream.streamId}`}
      columns={[
        {
          header: "Stream",
          primary: true,
          className: "font-mono text-xs",
          title: (stream) => stream.streamId,
          render: (stream) => stream.streamId,
        },
        {
          header: "Provider",
          render: (stream) => <Badge variant="secondary">{providerLabels[stream.provider]}</Badge>,
        },
        { header: "Last seen", render: (stream) => dateTime(stream.lastSeenAt) },
        { header: "Records", value: (stream) => stream.records, format: int },
      ]}
    />
  </Section>
);

export const MachinePage = () => {
  const { id } = useParams({ from: "/machines/$id" });
  const filters = useFilters();
  const detail = useQuery(machineQuery(id, filters.range, filters.timeZone));
  const previous = usePreviousOverall(filters.range, { machineId: id });

  if (detail.isError && isUnauthorized(detail.error))
    return (
      <Page>
        <RequestFailure error={detail.error} />
      </Page>
    );

  return (
    <Page>
      <FilterBar
        title={detail.data?.machine.name ?? "Machine"}
        note={
          detail.data === undefined
            ? undefined
            : `${detail.data.machine.os} ${detail.data.machine.arch}`
        }
        showProvider={false}
        showMachine={false}
      />
      <Async query={detail}>
        {(data) => (
          <>
            <StatsView stats={data.stats} previous={previous} calendar={null} hideMachines />
            <Streams detail={data} />
          </>
        )}
      </Async>
    </Page>
  );
};
