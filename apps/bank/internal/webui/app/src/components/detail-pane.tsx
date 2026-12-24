import { Button } from "@aqt/ui/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@aqt/ui/components/empty";
import { Spinner } from "@aqt/ui/components/spinner";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import type { ReactNode } from "react";

import { CollectionDetail } from "@/components/collection-detail";
import { ContactEditor } from "@/components/contact-editor";
import { Conversation } from "@/components/conversation";
import { DetailError, DetailSpinner } from "@/components/detail-page";
import { FileDetail } from "@/components/file-preview";
import { ItemDetail, PageDetail } from "@/components/library-detail";
import {
  CONTEXT_PAGE,
  getContactMessages,
  getMessage,
  getThread,
  type Message,
  type Thread,
} from "@/lib/api";
import { isMe, SourceBadge, threadTitle } from "@/lib/format";
import type { Selection } from "@/lib/navigation";

export function DetailPane({ selection }: { selection: Selection }) {
  switch (selection?.kind) {
    case "item":
      return <ItemDetail key={selection.id} id={selection.id} />;
    case "collection":
      return <CollectionDetail key={selection.id} id={selection.id} />;
    case "page":
      return <PageDetail key={selection.id} id={selection.id} />;
    case "file":
      return <FileDetail key={selection.file.blake3} file={selection.file} />;
    case "message":
      return <LinkedMessage key={selection.id} messageRef={selection.id} />;
    case "contact":
      return (
        <div key={selection.id} className="flex h-full min-h-0 flex-col">
          <ContactEditor name={selection.id} />
          <div className="min-h-0 flex-1">
            <ContactConversation name={selection.id} />
          </div>
        </div>
      );
    case "thread":
      return <ThreadConversation key={JSON.stringify(selection)} {...selection} />;
    case undefined:
      return (
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Inbox />
            </EmptyMedia>
            <EmptyTitle>Nothing selected</EmptyTitle>
            <EmptyDescription>Select an item to see its details</EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
  }
}

function LinkedMessage({ messageRef }: { messageRef: string }) {
  const query = useQuery({
    queryKey: ["message", messageRef],
    queryFn: () => getMessage(messageRef),
  });
  if (query.isPending) return <DetailSpinner />;
  if (query.isError) return <DetailError error={query.error} />;
  const { source, thread_id, subject, sender, ref } = query.data;
  if (thread_id) return <ThreadConversation source={source} threadId={thread_id} flashRef={ref} />;
  return (
    <Conversation
      title={<SourceTitle source={source}>{subject || sender || "Message"}</SourceTitle>}
      meta="1 messages"
      pages={[[query.data]]}
    />
  );
}

function SourceTitle({ source, children }: { source: string; children: string }) {
  return (
    <span className="flex items-baseline gap-2">
      <SourceBadge source={source} />
      <span className="truncate">{children}</span>
    </span>
  );
}

function participants(messages: Message[]) {
  const senders = messages.flatMap((m) => (m.sender && !isMe(m.sender) ? [m.sender] : []));
  return Array.from(new Set(senders)).toSorted().join(", ");
}

function ThreadConversation({
  source,
  threadId,
  flashRef,
}: {
  source: string;
  threadId: string;
  flashRef?: string;
}) {
  const start = flashRef ? { around: flashRef } : { latest: true };
  return (
    <PagedConversation
      queryKey={["detail", { kind: "thread", source, threadId, flashRef }]}
      fetchPage={(position) => getThread(source, threadId, position ?? start)}
      renderTitle={(messages) => (
        <SourceTitle source={source}>
          {threadTitle(
            threadId,
            messages.find((m) => m.subject)?.subject ?? "",
            participants(messages),
          )}
        </SourceTitle>
      )}
      flashRef={flashRef}
    />
  );
}

function ContactConversation({ name }: { name: string }) {
  return (
    <PagedConversation
      queryKey={["detail", { kind: "contact", name }]}
      fetchPage={async (position) => {
        const messages = await getContactMessages(name, position?.before);
        return {
          messages: messages.toReversed(),
          has_before: messages.length === CONTEXT_PAGE,
          has_after: false,
        };
      }}
      renderTitle={() => name}
    />
  );
}

interface Position {
  before?: string;
  after?: string;
}
const firstPage: Position | undefined = undefined;

function PagedConversation({
  queryKey,
  fetchPage,
  renderTitle,
  flashRef,
}: {
  queryKey: readonly unknown[];
  fetchPage: (position?: Position) => Promise<Thread>;
  renderTitle: (messages: Message[]) => ReactNode;
  flashRef?: string;
}) {
  const q = useInfiniteQuery({
    queryKey,
    initialPageParam: firstPage,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getPreviousPageParam: ({ has_before, messages: [oldest] }): Position | undefined =>
      has_before && oldest ? { before: oldest.ref } : undefined,
    getNextPageParam: ({ has_after, messages }): Position | undefined => {
      const newest = messages.at(-1);
      return has_after && newest ? { after: newest.ref } : undefined;
    },
  });
  if (q.isLoading) return <DetailSpinner />;
  if (!q.data) return q.error && <DetailError error={q.error} />;
  const pages = q.data.pages.map((page) => page.messages);
  const messages = pages.flat();
  return (
    <Conversation
      title={renderTitle(messages)}
      meta={`${messages.length} messages${q.hasPreviousPage || q.hasNextPage ? " loaded" : ""}`}
      pages={pages}
      flashRef={flashRef}
      navigation={
        <>
          {q.hasPreviousPage && (
            <Button
              variant="outline"
              size="sm"
              disabled={q.isFetching}
              onClick={() => void q.fetchPreviousPage()}
            >
              Load earlier
            </Button>
          )}
          {q.hasNextPage && (
            <Button
              variant="outline"
              size="sm"
              disabled={q.isFetching}
              onClick={() => void q.fetchNextPage()}
            >
              Load later
            </Button>
          )}
          {q.isFetching && <Spinner className="size-4" />}
          {q.isError && (
            <span role="alert" className="text-xs text-destructive">
              {q.error.message}
            </span>
          )}
        </>
      }
    />
  );
}
