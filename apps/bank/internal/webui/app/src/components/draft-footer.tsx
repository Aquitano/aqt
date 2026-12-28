import { Alert, AlertDescription, AlertTitle } from "@aqt/ui/components/alert";
import { Button } from "@aqt/ui/components/button";
import { useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { ErrorNotice } from "@/components/library-common";
import { RequestError } from "@/lib/api";
import type { useDraft } from "@/lib/draft";

/** The end of a draft's form: save errors, recovery from a newer revision, and the save button. */
export function DraftFooter<T>({
  draft,
  mutation,
  queryKey,
  label,
  disabled = false,
  children,
}: {
  draft: ReturnType<typeof useDraft<T>>;
  mutation: UseMutationResult<unknown, Error, T>;
  queryKey: readonly string[];
  label: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const client = useQueryClient();
  const refused = mutation.error instanceof RequestError && mutation.error.status === 409;
  const pending = mutation.isPending;
  return (
    <>
      {mutation.isError && <ErrorNotice error={mutation.error} />}
      {(draft.newer || (draft.dirty && refused)) && (
        <Alert>
          <AlertTitle>The saved version changed</AlertTitle>
          <AlertDescription>
            <p>Your draft is preserved. Review the current values before saving it again.</p>
            {draft.newer ? (
              <details className="w-full">
                <summary className="cursor-pointer">Review current saved values</summary>
                <div className="mt-3 flex flex-col gap-3">
                  {children}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={pending}
                      onClick={() => {
                        draft.reapply();
                        mutation.reset();
                      }}
                    >
                      Reapply draft to current revision
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={pending}
                      onClick={() => {
                        draft.reset();
                        mutation.reset();
                      }}
                    >
                      Discard draft and use current values
                    </Button>
                  </div>
                </div>
              </details>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => void client.invalidateQueries({ queryKey })}
              >
                Load current values for review
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={disabled || pending || draft.newer}>
          {pending ? "Saving…" : label}
        </Button>
        {draft.dirty && <span className="text-xs text-muted-foreground">Unsaved draft</span>}
      </div>
    </>
  );
}
