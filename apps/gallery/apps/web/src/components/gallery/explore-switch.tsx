import { PillLink, PillNav } from "./pill-nav";
import type { ExploreView } from "./types";

const views: { id: ExploreView; label: string }[] = [
  { id: "artworks", label: "Artworks" },
  { id: "spaces", label: "Galleries & museums" },
];

export function ExploreSwitch({ active }: { active: ExploreView }) {
  return (
    <PillNav label="Explore view">
      {views.map((view) => (
        <PillLink
          key={view.id}
          to="/explore"
          search={{ view: view.id }}
          current={active === view.id}
        >
          {view.label}
        </PillLink>
      ))}
    </PillNav>
  );
}
