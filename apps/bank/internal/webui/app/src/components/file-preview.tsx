import { Button, buttonVariants } from "@aqt/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { PagedList, useOffsetPages } from "@/components/list";
import { getFileMessages, getFileText, RequestError, type Attachment } from "@/lib/api";
import { fmtDay, Highlight } from "@/lib/format";
import { select, useURLParams } from "@/lib/navigation";

export function FilePreview({ file }: { file: Attachment }) {
  const params = useURLParams();
  const phrase = params.get("view") === "attachments";
  const query = params.get(phrase ? "fileText" : "q");
  const preview = useRef<HTMLPreElement>(null);
  const [mediaFailed, setMediaFailed] = useState(false);
  const mime = file.mime_type ?? "";
  const Media = mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : null;
  const source = `/v1/attachments/${file.blake3}/preview`;
  const text = useQuery({
    queryKey: ["file-text", file.blake3],
    queryFn: () => getFileText(file.blake3),
    retry: false,
  });
  const content = text.data?.text ?? "";
  const matchIndex = query ? content.toLowerCase().indexOf(query.toLowerCase()) : -1;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label={`Preview of ${file.filename}`}>
      <h3 className="font-medium break-all">{file.filename}</h3>
      <div className="flex flex-wrap gap-2">
        <a
          href={`/v1/blobs/${file.blake3}`}
          download={file.filename}
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          Download original
        </a>
        {query && content && (!phrase || matchIndex >= 0) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              preview.current?.querySelector("mark")?.scrollIntoView({ block: "center" })
            }
          >
            Jump to match
          </Button>
        )}
      </div>
      {Media && !mediaFailed && (
        <Media
          controls
          preload="metadata"
          src={source}
          className="max-h-96 w-full rounded-lg"
          aria-label={file.filename}
          onError={() => setMediaFailed(true)}
        />
      )}
      {mediaFailed && (
        <p role="status" className="text-sm text-muted-foreground">
          This media cannot be previewed here. Download the original to play it.
        </p>
      )}
      {mime === "application/pdf" && (
        <object
          aria-label={file.filename}
          type="application/pdf"
          data={source}
          className="h-96 w-full rounded border"
        >
          <p>PDF preview is unavailable. Download the original or read the extracted text below.</p>
        </object>
      )}
      {["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime) && (
        <img alt={file.filename} src={source} className="max-h-96 max-w-full object-contain" />
      )}
      {text.isPending ? (
        <p role="status">Loading extracted text…</p>
      ) : text.isError && !(text.error instanceof RequestError && text.error.status === 404) ? (
        <p role="alert" className="text-destructive">
          {text.error.message}
        </p>
      ) : text.data?.text ? (
        <pre
          ref={preview}
          className="max-h-96 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap"
        >
          {phrase && query && matchIndex >= 0 ? (
            <>
              {content.slice(0, matchIndex)}
              <mark className="bg-transparent font-semibold text-amber-500 dark:text-amber-300">
                {content.slice(matchIndex, matchIndex + query.length)}
              </mark>
              {content.slice(matchIndex + query.length)}
            </>
          ) : (
            <Highlight text={content} query={phrase ? undefined : (query ?? undefined)} />
          )}
        </pre>
      ) : (
        <p className="text-sm text-muted-foreground">
          {text.data?.status === "needs_ocr"
            ? "This file needs OCR before its text can be searched."
            : "No extracted text is available. Download the original to read it."}
        </p>
      )}
    </section>
  );
}

export function FileDetail({ file }: { file: Attachment }) {
  const query = useOffsetPages(["file-messages", file.blake3], (offset) =>
    getFileMessages(file.blake3, offset),
  );
  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-6">
      <FilePreview file={file} />
      <h3 className="font-medium">Messages containing this file</h3>
      <PagedList query={query} rows={query.data} more="More messages">
        {(message) => (
          <Button
            key={message.ref}
            variant="outline"
            className="h-auto justify-start whitespace-normal"
            onClick={() => select({ kind: "message", id: message.ref })}
          >
            <span className="flex min-w-0 flex-col gap-1 text-left">
              <span>
                {message.sender} · {fmtDay(message.sent_at)}
              </span>
              <span className="line-clamp-2">{message.subject || message.body}</span>
            </span>
          </Button>
        )}
      </PagedList>
    </div>
  );
}
