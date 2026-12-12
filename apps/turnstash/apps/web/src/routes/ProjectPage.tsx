import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";

import { isUnauthorized } from "../api";
import { Async, RequestFailure } from "../components/Async";
import { CommitList } from "../components/CommitList";
import { Page } from "../components/Page";
import { Section } from "../components/Section";
import { StatsView } from "../components/StatsView";
import { FilterBar, useFilters } from "../filters";
import { projectQuery } from "../queries";
import { usePreviousOverall } from "../trend";

export const ProjectPage = () => {
  const { key }: { readonly key: string } = useParams({ from: "/projects/$key" });
  const filters = useFilters();
  const detail = useQuery(projectQuery(key, filters.range, filters.timeZone));
  const previous = usePreviousOverall(filters.range, { projectKey: key });

  if (detail.isError && isUnauthorized(detail.error))
    return (
      <Page>
        <RequestFailure error={detail.error} />
      </Page>
    );

  return (
    <Page>
      <FilterBar
        title={key}
        note={detail.data?.projectPath ?? undefined}
        actions={
          <Link
            className="text-sm font-medium underline underline-offset-2 hover:decoration-primary"
            to="/analysis"
            search={{ projectKey: key }}
          >
            Analyze this project
          </Link>
        }
        showProvider={false}
        showMachine={false}
      />
      <Async query={detail}>
        {(data) => (
          <>
            <StatsView stats={data.stats} previous={previous} calendar={null} hideProjects />
            {data.commits.length > 0 && (
              <Section title="Recent commits" note="linked to conversations by time window">
                <CommitList commits={data.commits} showConversation />
              </Section>
            )}
          </>
        )}
      </Async>
    </Page>
  );
};
