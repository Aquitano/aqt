import { Button } from "@aqt/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@aqt/ui/components/card";
import { FieldGroup } from "@aqt/ui/components/field";
import { Input } from "@aqt/ui/components/input";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { Choice, FormField, formValues, plainOptions } from "@/components/form";
import { ErrorNotice } from "@/components/library-common";
import { select } from "@/lib/navigation";

/** The new-record form above a library list; it opens what it created. */
export function CreateRecord({
  record,
  heading,
  kinds,
  defaultKind,
  create,
  onClose,
  children,
}: {
  record: "item" | "collection";
  heading: string;
  kinds: string[];
  defaultKind: string;
  create: (value: (name: string) => string) => Promise<{ id: string }>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: create,
    onSuccess: async ({ id }) => {
      await client.invalidateQueries({ queryKey: ["library"] });
      select({ kind: record, id });
      onClose();
    },
  });
  return (
    <Card className="m-4 mt-0">
      <CardHeader>
        <CardTitle>{heading}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate(formValues(event.currentTarget));
          }}
        >
          <FieldGroup className="gap-3">
            <FormField label="Title">
              {(id) => <Input id={id} name="title" required pattern=".*\S.*" />}
            </FormField>
            <FormField label="Kind">
              {(id) => (
                <Choice
                  id={id}
                  name="kind"
                  label="Kind"
                  defaultValue={defaultKind}
                  options={plainOptions(kinds)}
                />
              )}
            </FormField>
            {children}
          </FieldGroup>
          {mutation.isError && <ErrorNotice error={mutation.error} />}
          <div className="flex gap-2">
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? "Saving…" : "Create"}
            </Button>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
