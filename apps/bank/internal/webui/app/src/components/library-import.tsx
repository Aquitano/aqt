import { Alert, AlertDescription, AlertTitle } from "@aqt/ui/components/alert";
import { Button } from "@aqt/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@aqt/ui/components/card";
import { FieldDescription, FieldGroup } from "@aqt/ui/components/field";
import { Input } from "@aqt/ui/components/input";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useRef, useState } from "react";

import { Choice, FormField } from "@/components/form";
import { ImportReport } from "@/components/import-report";
import { ErrorNotice } from "@/components/library-common";
import { importLibrary } from "@/lib/library-api";

const FORMATS = [
  {
    value: "netflix",
    label: "Netflix viewing history (.csv)",
    accept: ".csv",
    hint: "Netflix provides dates without a time. The original precision is preserved.",
  },
  {
    value: "youtube-media",
    label: "YouTube Takeout",
    accept: ".zip,.json,.html,.csv",
    hint: "Upload a Takeout ZIP, watch-history JSON/HTML, or playlist CSV.",
  },
  {
    value: "library",
    label: "Library bundle (.json)",
    accept: ".json",
    hint: "A versioned JSON bundle of library records.",
  },
];

export function LibraryImportForm() {
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState("netflix");
  const [account, setAccount] = useState("");
  const [file, setFile] = useState<File>();
  const format = FORMATS.find(({ value }) => value === kind);
  const mutation = useMutation({
    mutationFn: (chosen: File) => importLibrary(kind, chosen, account),
    onSuccess: async () => {
      setFile(undefined);
      if (input.current) input.current.value = "";
      await Promise.all(
        ["library", "find", "raw-inputs", "stats"].map((key) =>
          client.invalidateQueries({ queryKey: [key] }),
        ),
      );
    },
  });
  return (
    <Card className="mb-7">
      <CardHeader>
        <CardTitle>Import a media export</CardTitle>
        <CardDescription>
          Preserve source history and playlists alongside your personal tracking.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (file) mutation.mutate(file);
          }}
        >
          <FieldGroup className="gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Format">
                {(id) => (
                  <Choice
                    id={id}
                    label="Import format"
                    value={kind}
                    onChange={(value) => {
                      setKind(value);
                      mutation.reset();
                    }}
                    options={FORMATS}
                  />
                )}
              </FormField>
              <FormField label="Account or profile">
                {(id) => (
                  <>
                    <Input
                      id={id}
                      value={account}
                      onChange={(event) => setAccount(event.target.value)}
                      placeholder="e.g. Thomas"
                    />
                    <FieldDescription>
                      Use the same name when importing this account again.
                    </FieldDescription>
                  </>
                )}
              </FormField>
            </div>
            <FormField label="Export file">
              {(id) => (
                <>
                  <Input
                    ref={input}
                    id={id}
                    type="file"
                    required
                    accept={format?.accept}
                    onChange={(event) => {
                      setFile(event.target.files?.[0]);
                      mutation.reset();
                    }}
                  />
                  <FieldDescription>{format?.hint}</FieldDescription>
                </>
              )}
            </FormField>
          </FieldGroup>
          <Button type="submit" className="self-start" disabled={!file || mutation.isPending}>
            <Upload data-icon="inline-start" />
            {mutation.isPending ? "Importing…" : "Import export"}
          </Button>
          {mutation.isError && <ErrorNotice error={mutation.error} />}
          {mutation.isSuccess && (
            <Alert>
              <AlertTitle>Import completed</AlertTitle>
              <AlertDescription>
                <ImportReport report={mutation.data.report} />
              </AlertDescription>
            </Alert>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
