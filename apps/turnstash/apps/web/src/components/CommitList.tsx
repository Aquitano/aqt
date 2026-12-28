import type { CommitView } from "@aqt/turnstash-api";
import { Badge } from "@aqt/ui/components/badge";
import { Link } from "@tanstack/react-router";

import { dateTime, usd } from "../format";
import { DataTable } from "./DataTable";

const commitUrl = (commit: CommitView): string | null => {
  if (commit.remote === null) return null;
  const [host, ...segments] = commit.remote.split("/");
  if (host === "github.com" || host === "gitlab.com")
    return `https://${commit.remote}/commit/${commit.sha}`;
  if (host === "bitbucket.org")
    return `https://bitbucket.org/${segments.join("/")}/commits/${commit.sha}`;
  return null;
};

const Sha = ({ commit }: { readonly commit: CommitView }) => {
  const url = commitUrl(commit);
  const short = commit.sha.slice(0, 10);
  return url === null ? (
    short
  ) : (
    <a href={url} target="_blank" rel="noreferrer">
      {short}
    </a>
  );
};

export const CommitList = ({
  commits,
  showConversation = false,
}: {
  readonly commits: ReadonlyArray<CommitView>;
  readonly showConversation?: boolean;
}) => (
  <DataTable
    rows={commits}
    rowKey={(commit) => `${commit.repo}:${commit.sha}`}
    columns={[
      {
        header: "Commit",
        className: "font-mono text-xs",
        render: (commit) => <Sha commit={commit} />,
      },
      {
        header: "Subject",
        primary: true,
        title: (commit) => commit.subject,
        render: (commit) => commit.subject,
      },
      {
        header: "Branch",
        render: (commit) => (
          <Badge variant={commit.onDefaultBranch ? "success" : "secondary"}>{commit.ref}</Badge>
        ),
      },
      { header: "Authored", render: (commit) => dateTime(commit.authoredAt) },
      showConversation && {
        header: "Conversation",
        render: (commit) => (
          <Link to="/conversations/$id" params={{ id: commit.conversationId }}>
            open
          </Link>
        ),
      },
      {
        header: "Cost",
        value: (commit) => commit.costUsd,
        format: usd,
        headerTitle: "Spent in the conversation since its previous commit",
      },
    ]}
  />
);
