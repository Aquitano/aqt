import { PillLink, PillNav } from "./pill-nav";
import type { ExploreView } from "./types";

const views: { id: ExploreView; label: string }[] = [
  { id: "artworks", label: "Artworks" },
  { id: "spaces", label: "Galleries & museums" },
];

export function ExploreSwitch({
  active,
  to = "/explore",
}: {
  active: ExploreView;
  to?: "/explore" | "/dev/wall";
}) {
  return (
    <PillNav label="Explore view">
      {views.map((view) => (
        <PillLink key={view.id} to={to} search={{ view: view.id }} current={active === view.id}>
          {view.label}
        </PillLink>
      ))}
    </PillNav>
  );
}
