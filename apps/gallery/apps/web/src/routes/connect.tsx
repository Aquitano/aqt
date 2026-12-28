import { env } from "@aqt/gallery-env/web";
import { Badge } from "@aqt/ui/components/badge";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { NativeSelect, NativeSelectOption } from "@aqt/ui/components/native-select";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Check, Copy, KeyRound, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/gallery/confirm-dialog";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { FormField } from "@/components/gallery/form-field";
import { SectionLabel } from "@/components/gallery/section-label";
import { requireUser } from "@/functions/require-user";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/connect")({
  component: RouteComponent,
  beforeLoad: requireUser,
});

function RouteComponent() {
  return (
    <CosmosShell active="connect">
      <ConnectBody />
    </CosmosShell>
  );
}

const ENDPOINT = `${env.VITE_SERVER_URL}/mcp`;

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast.error("Couldn't copy to clipboard");
      return;
    }
    toast.success("Copied");
    setDone(true);
    setTimeout(() => setDone(false), 1200);
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label="Copy"
      onClick={() => void copy()}
    >
      {done ? <Check className="text-foreground" /> : <Copy />}
    </Button>
  );
}

function CodeBlock({ text }: { text: string }) {
  return (
    <div className="flex items-start justify-between gap-2 rounded-xl bg-card px-4 py-3">
      <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-[13px] break-all whitespace-pre-wrap text-foreground">
        {text}
      </pre>
      <CopyButton text={text} />
    </div>
  );
}

function ConnectBody() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const tokens = useQuery(trpc.apiTokens.list.queryOptions());
  const createToken = useMutation(trpc.apiTokens.create.mutationOptions());
  const revokeToken = useMutation(trpc.apiTokens.revoke.mutationOptions());

  const [name, setName] = useState("");
  const [expiresInDays, setExpiresInDays] = useState(90);
  // The plaintext token is returned exactly once on creation; we hold it in
  // memory only until the user navigates away.
  const [fresh, setFresh] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);

  const busy = createToken.isPending || revokeToken.isPending;
  const tokenForSnippets = fresh ?? "YOUR_TOKEN";

  const refresh = () => queryClient.invalidateQueries(trpc.apiTokens.pathFilter());
  const trimmed = name.trim();
  const create = async () => {
    if (!trimmed) return;
    const { token } = await createToken.mutateAsync({ name: trimmed, expiresInDays });
    setName("");
    setFresh(token);
    await refresh();
  };
  const revoke = async (id: string) => {
    await revokeToken.mutateAsync({ id });
    setRevoking(null);
    toast.success("Token revoked");
    await refresh();
  };

  const cliCommand = `claude mcp add --transport http aqt-gallery ${ENDPOINT} \\\n  --header "Authorization: Bearer ${tokenForSnippets}"`;
  const jsonConfig = `{
  "mcpServers": {
    "aqt-gallery": {
      "type": "http",
      "url": "${ENDPOINT}",
      "headers": { "Authorization": "Bearer ${tokenForSnippets}" }
    }
  }
}`;

  return (
    <div className="mx-auto flex w-full max-w-[820px] flex-col gap-8 pt-6">
      <div>
        <h1 className="text-3xl font-semibold tracking-[-0.03em]">Connect an agent</h1>
        <p className="mt-3 max-w-prose text-sm text-muted-foreground">
          Give an AI agent (Claude, or any MCP client) access to your gallery so it can import
          artworks, fill in their details, and build exhibitions for you, all from a chat. It
          connects over the Model Context Protocol using a personal access token.
        </p>
      </div>

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <KeyRound className="size-4 text-muted-foreground" />
          <SectionLabel>1 · Create an access token</SectionLabel>
        </div>

        <div className="flex items-end gap-2">
          <FormField id="token-name" label="Token name" className="flex-1">
            <Input
              id="token-name"
              placeholder="e.g. Claude on my laptop"
              value={name}
              maxLength={100}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
          </FormField>
          <FormField id="token-expiry" label="Expires">
            <NativeSelect
              id="token-expiry"
              value={expiresInDays}
              disabled={busy}
              onChange={(e) => setExpiresInDays(Number(e.target.value))}
            >
              <NativeSelectOption value={30}>30 days</NativeSelectOption>
              <NativeSelectOption value={90}>90 days</NativeSelectOption>
              <NativeSelectOption value={365}>1 year</NativeSelectOption>
            </NativeSelect>
          </FormField>
          <Button type="button" disabled={busy || !trimmed} onClick={() => void create()}>
            <Plus data-icon="inline-start" />
            Create token
          </Button>
        </div>

        {fresh ? (
          <div className="flex flex-col gap-3 rounded-2xl bg-secondary p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <TriangleAlert className="size-4" />
              Copy this token now. It will not be shown again.
            </div>
            <CodeBlock text={fresh} />
          </div>
        ) : null}

        {tokens.data && tokens.data.length > 0 ? (
          <ul className="flex flex-col rounded-2xl bg-card p-2">
            {tokens.data.map((t) => (
              <li
                key={t.id}
                className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors hover:bg-secondary/60"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{t.name}</p>
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    {t.prefix}…{" · "}
                    {t.lastUsedAt
                      ? `last used ${new Date(t.lastUsedAt).toLocaleDateString()}`
                      : "never used"}
                    {t.expiresAt
                      ? ` · ${
                          new Date(t.expiresAt).getTime() <= Date.now()
                            ? "expired"
                            : `expires ${new Date(t.expiresAt).toLocaleDateString()}`
                        }`
                      : " · no expiry"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Revoke ${t.name}`}
                  className="hover:text-destructive"
                  disabled={busy}
                  onClick={() => setRevoking(t)}
                >
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        ) : tokens.isSuccess ? (
          <p className="text-sm text-muted-foreground">
            No tokens yet. Create one above to connect an agent.
          </p>
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <SectionLabel>2 · Point your agent at the server</SectionLabel>
        <p className="text-sm text-muted-foreground">The endpoint your agent connects to:</p>
        <CodeBlock text={ENDPOINT} />

        <div className="mt-2 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">Claude Code</span>
            <Badge variant="secondary">CLI</Badge>
          </div>
          <CodeBlock text={cliCommand} />
        </div>

        <div className="mt-2 flex flex-col gap-2">
          <span className="text-sm font-medium">Other MCP clients (config file)</span>
          <CodeBlock text={jsonConfig} />
        </div>

        <p className="mt-1 text-sm text-muted-foreground">
          {fresh
            ? "The snippets above include your new token."
            : "Replace YOUR_TOKEN with the token you created above."}{" "}
          Then ask your agent: “import these paintings and build me an exhibition”.
        </p>
      </section>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={() => setRevoking(null)}
        title={`Revoke "${revoking?.name ?? ""}"?`}
        description="Any agent using it loses access."
        confirmLabel="Revoke"
        pending={revokeToken.isPending}
        onConfirm={() => revoking && void revoke(revoking.id)}
      />
    </div>
  );
}
