import { useQuery } from "@tanstack/react-query";

import { Choice } from "@/components/form";
import { getMailboxes } from "@/lib/api";

const ALL_FOLDERS = "all";

export function MailboxSelect({
  source,
  value,
  onChange,
}: {
  source?: string;
  value?: number;
  onChange: (id: number | undefined) => void;
}) {
  const query = useQuery({
    queryKey: ["mailboxes", source],
    queryFn: () => getMailboxes(source ?? ""),
    enabled: Boolean(source),
  });
  if (!source) return null;
  return (
    <div className="flex flex-col gap-1">
      <Choice
        size="sm"
        className="w-fit"
        label="Historically observed folder"
        value={value ? String(value) : ALL_FOLDERS}
        onChange={(id) => onChange(id === ALL_FOLDERS ? undefined : Number(id))}
        disabled={!query.isSuccess}
        options={[
          { value: ALL_FOLDERS, label: "All observed folders" },
          ...(query.data ?? []).map((folder) => ({
            value: String(folder.id),
            label: `${folder.path} (${folder.kind}, ${folder.n})`,
          })),
        ]}
      />
      <p className="text-xs text-muted-foreground">
        {query.isError
          ? query.error.message
          : "Folders are historical observations, not live mailbox state."}
      </p>
    </div>
  );
}
