import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@aqt/ui/components/attachment";
import { Avatar, AvatarFallback } from "@aqt/ui/components/avatar";
import { Bubble, BubbleContent } from "@aqt/ui/components/bubble";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
} from "@aqt/ui/components/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@aqt/ui/components/message-scroller";
import { cn } from "@aqt/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Paperclip } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { FilePreview } from "@/components/file-preview";
import { MessageProvenance } from "@/components/message-provenance";
import { getMessageBranch, getMessageParent, type Message as BankMessage } from "@/lib/api";
import {
  fmtBytes,
  fmtDay,
  fmtTime,
  isMarkdownSource,
  isMe,
  Linkified,
  sourceHue,
} from "@/lib/format";
import { messageLink } from "@/lib/navigation";

function initials(name: string) {
  const words = name.replace(/<.*/, "").trim().split(/\s+/);
  return (
    words
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}

function SenderAvatar({ name }: { name: string }) {
  const h = sourceHue(name.toLowerCase());
  return (
    <Avatar className="size-7">
      <AvatarFallback
        className="text-[10px] font-semibold"
        style={{ background: `hsl(${h} 35% 25%)`, color: `hsl(${h} 65% 80%)` }}
      >
        {initials(name)}
      </AvatarFallback>
    </Avatar>
  );
}

function MessageLink({ m }: { m: BankMessage }) {
  return (
    <a className="text-xs text-muted-foreground underline" href={messageLink(m.ref)}>
      Message link
    </a>
  );
}

function textNote(status?: string) {
  if (!status || status === "ok" || status === "manual") return undefined;
  return status === "needs_ocr"
    ? "Needs OCR to search text"
    : `Text: ${status.replaceAll("_", " ")}`;
}

function Attachments({ m }: { m: BankMessage }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!m.attachments?.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {m.attachments.map((a) => {
        const key = a.blake3 + a.filename;
        const notes = [textNote(a.text_status), fmtBytes(a.size_bytes)].filter(Boolean);
        return (
          <div key={key}>
            <button
              type="button"
              className="block w-full text-left"
              aria-expanded={open === key}
              onClick={() => setOpen(open === key ? null : key)}
            >
              <Attachment size="sm" className="hover:bg-accent">
                <AttachmentMedia>
                  <Paperclip className="size-3.5" />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{a.filename}</AttachmentTitle>
                  {notes.length > 0 && (
                    <AttachmentDescription>{notes.join(" · ")}</AttachmentDescription>
                  )}
                </AttachmentContent>
              </Attachment>
            </button>
            {open === key && (
              <div className="mt-2 rounded border p-3">
                <FilePreview file={a} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ReplyContext({ m }: { m: BankMessage }) {
  const [open, setOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  if (!m.parent_external_id && !m.branch_id) return null;
  return (
    <div className="mb-2 border-b pb-2 text-xs text-muted-foreground">
      {m.alternative_index ? (
        <p className="font-medium text-amber-300">Alternative answer {m.alternative_index}</p>
      ) : null}
      {m.branch_id && <p title={m.branch_id}>Branch {m.branch_id.slice(0, 12)}</p>}
      {m.parent_external_id && (
        <button
          type="button"
          aria-expanded={open}
          className="mr-3 underline"
          onClick={() => setOpen(!open)}
        >
          View parent message
        </button>
      )}
      {m.branch_id && (
        <button
          type="button"
          aria-expanded={branchOpen}
          className="underline"
          onClick={() => setBranchOpen(!branchOpen)}
        >
          Read branch to here
        </button>
      )}
      {branchOpen && <BranchReader messageRef={m.ref} />}
      {open && <ParentReader messageRef={m.ref} />}
    </div>
  );
}

function ParentReader({ messageRef }: { messageRef: string }) {
  const parent = useQuery({
    queryKey: ["parent", messageRef],
    queryFn: () => getMessageParent(messageRef),
    retry: false,
  });
  if (parent.isPending) return <p className="mt-2">Loading parent…</p>;
  if (parent.isError) return <p role="alert">{parent.error.message}</p>;
  return (
    <div className="mt-2 border-l-2 pl-2 whitespace-pre-wrap">
      <p className="font-medium">{parent.data.sender}</p>
      {parent.data.body || "Message has no text"}
    </div>
  );
}

function BranchReader({ messageRef }: { messageRef: string }) {
  const q = useQuery({
    queryKey: ["branch", messageRef],
    queryFn: () => getMessageBranch(messageRef),
  });
  if (q.isPending) return <p>Loading branch…</p>;
  if (q.isError) return <p role="alert">{q.error.message}</p>;
  return (
    <div className="mt-3 max-h-96 overflow-y-auto rounded border p-3 text-foreground">
      <p className="mb-3 font-medium">Reply path to this message</p>
      {q.data.incomplete && (
        <p className="mb-3 text-amber-300">
          Earlier replies are unavailable or this path exceeds 1,000 messages.
        </p>
      )}
      <ol className="space-y-4">
        {q.data.messages.map((message) => (
          <li key={message.ref}>
            <p className="mb-1 font-medium text-muted-foreground">{message.sender}</p>
            <Body m={message} />
            <Attachments m={message} />
            <MessageLink m={message} />
          </li>
        ))}
      </ol>
    </div>
  );
}

// WhatsApp media placeholders written by wa-extract ("[photo] caption")
const MEDIA_TAG =
  /^\[(photo|video|voice message|GIF|sticker|document|location|contact card[^\]]*)\]\s*/;

// AI transcripts are markdown and render as such; everything else is plain
// text with clickable, shortened URLs.
function Body({ m }: { m: BankMessage }) {
  const body = m.body ?? "";
  if (isMarkdownSource(m.source))
    return (
      <div className="prose prose-sm max-w-none prose-invert prose-headings:my-2 prose-p:my-1.5 prose-a:break-all prose-pre:overflow-x-auto prose-pre:whitespace-pre-wrap">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>
      </div>
    );
  const tag = body.match(MEDIA_TAG);
  return (
    <span className="whitespace-pre-wrap">
      {tag && (
        <span className="mr-1 inline-flex items-center gap-1 text-xs italic opacity-60">
          <Paperclip className="size-3" />
          {tag[1]}
        </span>
      )}
      <Linkified text={tag ? body.slice(tag[0].length) : body} />
    </span>
  );
}

// Consecutive messages from the same sender on the same day render as one
// MessageGroup: header once, avatar once, timestamps on hover (always on the
// last bubble of the group).
interface Run {
  day: string;
  sender: string;
  me: boolean;
  messages: [BankMessage, ...BankMessage[]];
}

function buildRuns(messages: BankMessage[]): Run[] {
  const runs: Run[] = [];
  for (const m of messages) {
    const day = fmtDay(m.sent_at);
    const sender = m.sender || "Unknown sender";
    const last = runs[runs.length - 1];
    if (last && last.day === day && last.sender === sender && !m.parent_external_id && !m.branch_id)
      last.messages.push(m);
    else runs.push({ day, sender, me: isMe(sender), messages: [m] });
  }
  return runs;
}

function DaySeparator({ day }: { day: string }) {
  return (
    <div className="mt-6 mb-3 flex items-center gap-3 text-[11px] font-medium tracking-wide text-muted-foreground/60 first:mt-0">
      <div className="h-px flex-1 bg-border/60" />
      {day}
      <div className="h-px flex-1 bg-border/60" />
    </div>
  );
}

// Timestamps appear exactly once per run — merged into the sender header for
// group-chat runs, as a small footer on the last bubble otherwise. Every
// bubble still reveals its precise time on hover via the native tooltip.
function RunBlock({ run, flashRef, solo }: { run: Run; flashRef?: string; solo: boolean }) {
  const bubbles = run.messages.map((m, i) => {
    const lastOfRun = i === run.messages.length - 1;
    const showHeader = i === 0 && !run.me && !solo;
    const showFooter = lastOfRun && (run.me || solo);
    return (
      <Message key={m.ref} align={run.me ? "end" : "start"} data-mid={m.ref}>
        {!run.me && (
          <MessageAvatar className={cn(!lastOfRun && "invisible")}>
            <SenderAvatar name={run.sender} />
          </MessageAvatar>
        )}
        <MessageContent className="gap-1">
          {showHeader && (
            <MessageHeader className="gap-1.5 text-[11px]">
              {run.sender}
              <span className="font-normal text-muted-foreground/50">{fmtTime(m.sent_at)}</span>
            </MessageHeader>
          )}
          <Bubble
            variant="muted"
            title={`${fmtDay(m.sent_at)}, ${fmtTime(m.sent_at)}`}
            className={cn(
              run.me &&
                "*:data-[slot=bubble-content]:bg-(--bubble-me)! *:data-[slot=bubble-content]:text-(--bubble-me-foreground)!",
              m.ref === flashRef && "rounded-3xl ring-2 ring-amber-400/70",
            )}
          >
            <BubbleContent>
              {m.subject ? <div className="mb-1 font-semibold">{m.subject}</div> : null}
              <ReplyContext m={m} />
              {m.mailboxes?.length ? (
                <div
                  className="mb-2 flex flex-wrap gap-1 text-xs text-muted-foreground"
                  aria-label="Historically observed folders"
                >
                  {m.mailboxes.map((mailbox) => (
                    <span
                      key={mailbox.id}
                      className="rounded border px-1.5 py-0.5"
                      title="Historical folder observation"
                    >
                      {mailbox.path} ({mailbox.kind})
                    </span>
                  ))}
                </div>
              ) : null}
              <Body m={m} />
              <Attachments m={m} />
              <MessageProvenance message={m} />
            </BubbleContent>
          </Bubble>
          <MessageLink m={m} />
          {showFooter && (
            <MessageFooter className="text-[10px] text-muted-foreground/50">
              {fmtTime(m.sent_at)}
            </MessageFooter>
          )}
        </MessageContent>
      </Message>
    );
  });
  return run.messages.length > 1 ? (
    <MessageGroup className="gap-0.5">{bubbles}</MessageGroup>
  ) : (
    bubbles[0]
  );
}

// A lone message (typically an email) is a document, not a chat: read
// top-down, full width, sender line instead of an avatar bubble.
function DocumentView({ m }: { m: BankMessage }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <article className="mx-auto max-w-3xl px-6 py-6">
        {m.subject && <h1 className="mb-1 text-lg font-semibold">{m.subject}</h1>}
        <div className="mb-5 flex flex-wrap items-baseline gap-x-2 border-b pb-3 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">{m.sender || "Unknown sender"}</span>
          {m.recipients?.length ? <span>→ {m.recipients.join(", ")}</span> : null}
          <span className="ml-auto">
            {fmtDay(m.sent_at)}, {fmtTime(m.sent_at)}
          </span>
          <MessageLink m={m} />
        </div>
        <div className="text-sm leading-relaxed">
          <ReplyContext m={m} />
          <Body m={m} />
        </div>
        <div className="mt-4">
          <Attachments m={m} />
          <MessageProvenance message={m} />
        </div>
      </article>
    </div>
  );
}

function ChatView({ pages, flashRef }: { pages: BankMessage[][]; flashRef?: string }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const lastFlashed = useRef<string | null>(null);

  // The scroller starts pinned to the bottom; a flashed search hit overrides
  // that and centers the hit instead.
  useEffect(() => {
    if (!flashRef || lastFlashed.current === flashRef) return;
    const target = viewportRef.current?.querySelector(`[data-mid="${flashRef}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    lastFlashed.current = flashRef;
  }, [pages, flashRef]);

  // The scroller keeps the reader's place by the run in view, so a page that
  // loads later must not add messages to a run already shown.
  const runs = pages.flatMap(buildRuns);
  // 1:1 chats need no per-run sender headers; the title already says who
  const solo = new Set(runs.filter((r) => !r.me).map((r) => r.sender)).size <= 1;
  return (
    <MessageScrollerProvider>
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport ref={viewportRef}>
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-0 px-6 py-5">
            {runs.map((run, i) => {
              const newDay = runs[i - 1]?.day !== run.day;
              const id = run.messages.at(-1)?.ref;
              return (
                <MessageScrollerItem
                  key={id}
                  messageId={id}
                  className={cn("[content-visibility:visible]", !newDay && "mt-3.5")}
                >
                  {newDay && <DaySeparator day={run.day} />}
                  <RunBlock run={run} flashRef={flashRef} solo={solo} />
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

export function Conversation({
  title,
  meta,
  pages,
  flashRef,
  navigation,
}: {
  title: ReactNode;
  meta: string;
  /** Oldest first, as they were loaded. */
  pages: BankMessage[][];
  flashRef?: string;
  navigation?: ReactNode;
}) {
  const [first, second] = pages.flat();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-baseline gap-2.5 border-b px-6 py-3">
        <span className="truncate text-base font-semibold">{title}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{meta}</span>
      </div>
      {navigation && <div className="flex shrink-0 items-center gap-2 px-6 py-2">{navigation}</div>}
      {first && !second && !flashRef ? (
        <DocumentView m={first} />
      ) : (
        <ChatView pages={pages} flashRef={flashRef} />
      )}
    </div>
  );
}
