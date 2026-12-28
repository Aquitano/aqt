import { Badge } from "@aqt/ui/components/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@aqt/ui/components/card";

import { useStats } from "@/lib/api";
import { fmtDay, SourceBadge } from "@/lib/format";
import { navigate } from "@/lib/navigation";

function openSource(source: string) {
  navigate((params) => {
    params.set("browseSource", source);
    params.set("view", "browse");
  });
}

export function StatsView() {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 overflow-y-auto p-5">
      {useStats().data?.map((s) => (
        <Card
          key={s.source}
          className="cursor-pointer gap-3 py-4 transition-colors hover:border-primary/50"
          onClick={() => openSource(s.source)}
        >
          <CardHeader>
            <CardTitle>
              <SourceBadge source={s.source} />
            </CardTitle>
            {s.stale && (
              <CardAction>
                <Badge variant="outline">No recent imports</Badge>
              </CardAction>
            )}
          </CardHeader>
          <CardContent>
            <div className="mt-1.5 text-2xl font-bold tabular-nums">
              {s.messages.toLocaleString("en")}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {fmtDay(s.earliest)} → {fmtDay(s.latest)}
              {s.undated > 0 && ` · ${s.undated.toLocaleString("en")} undated`}
            </div>
            <div className="text-xs text-muted-foreground">
              Last import: {fmtDay(s.last_ingest)}
            </div>
            <div className="text-xs text-muted-foreground">
              Last sync: {s.last_sync ? fmtDay(s.last_sync) : "not recorded"}
            </div>
            {s.note && <p className="mt-3 text-sm text-muted-foreground">{s.note}</p>}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
