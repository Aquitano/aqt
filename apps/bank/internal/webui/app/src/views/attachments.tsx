import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";

import { formValues } from "@/components/form";
import { PagedList, Row, useOffsetPages } from "@/components/list";
import { getAttachments, type AttachmentFilters } from "@/lib/api";
import { fmtBytes, Highlight } from "@/lib/format";
import { navigate, useURLParams, writeSelection } from "@/lib/navigation";

const fields = [
  { key: "fileName", label: "Filename", type: "text" },
  { key: "fileText", label: "Contents contain", type: "text" },
  { key: "fileType", label: "File type (pdf, image…)", type: "text" },
  { key: "filePerson", label: "Contact name", type: "text" },
  { key: "fileSince", label: "From date", type: "date" },
  { key: "fileUntil", label: "Before date", type: "date" },
];

export function AttachmentsView() {
  const url = useURLParams();
  const text = (key: string) => url.get(key) ?? "";
  const filters: AttachmentFilters = {
    q: text("fileName"),
    text: text("fileText"),
    type: text("fileType"),
    person: text("filePerson"),
    since: text("fileSince"),
    until: text("fileUntil"),
  };
  const query = useOffsetPages(["library", filters], (offset) => getAttachments(filters, offset));
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <h2 className="mb-3 font-semibold">Attachment library</h2>
      <form
        key={JSON.stringify(filters)}
        className="mb-4 grid grid-cols-2 gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const value = formValues(event.currentTarget);
          navigate((params) => {
            for (const { key } of fields) {
              if (value(key)) params.set(key, value(key));
              else params.delete(key);
            }
            writeSelection(params, null);
          });
        }}
      >
        {fields.map(({ key, label, type }) => (
          <label key={key} className="text-xs text-muted-foreground">
            {label}
            <Input className="mt-1" type={type} name={key} defaultValue={text(key)} />
          </label>
        ))}
        <Button type="submit" className="col-span-2">
          Find files
        </Button>
      </form>
      <PagedList
        query={query}
        rows={query.data}
        empty={<p className="text-sm text-muted-foreground">No files match these filters.</p>}
        more="More files"
      >
        {(file) => (
          <Row key={file.blake3} target={{ kind: "file", file }} className="text-sm">
            <span className="block font-medium break-all">{file.filename}</span>
            <span className="text-xs text-muted-foreground">
              {file.mime_type || "Unknown type"} · {fmtBytes(file.size_bytes)} · {file.messages}{" "}
              messages
            </span>
            {file.snippet && (
              <span className="mt-2 line-clamp-3 block text-xs text-muted-foreground">
                <Highlight text={file.snippet} query={filters.text} />
              </span>
            )}
          </Row>
        )}
      </PagedList>
    </div>
  );
}
