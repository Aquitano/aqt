import { Button } from "@aqt/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@aqt/ui/components/dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownWideNarrow, ChevronDown, Globe, Shapes, Tag, User } from "lucide-react";
import type { ReactNode } from "react";

import { useTRPC } from "@/utils/trpc";

import { ARTWORK_TYPES, type ArtworkType } from "./types";

/** The filter inputs of `artworks.list`; an absent one is off. */
export type ArchiveFilters = {
  scope?: "mine" | "all";
  sort: "newest" | "oldest" | "title" | "rating";
  artworkType?: ArtworkType;
  tagId?: string;
  artistId?: string;
};

const SORTS: Option<ArchiveFilters["sort"]>[] = [
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "title", label: "Title A–Z" },
  { value: "rating", label: "Top rated" },
];

const SCOPES: Option<NonNullable<ArchiveFilters["scope"]>>[] = [
  { value: "all", label: "Everyone" },
  { value: "mine", label: "Mine" },
];

const byName = ({ id, name }: { id: string; name: string }) => ({ value: id, label: name });

type Option<T extends string> = { value: T; label: string };

function FilterMenu<T extends string>({
  icon,
  options,
  value,
  onChange,
  active = false,
}: {
  icon: ReactNode;
  options: Option<T>[];
  value: T;
  onChange: (value: T) => void;
  active?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant={active ? "secondary" : "outline"} size="sm" />}>
        {icon}
        {options.find((option) => option.value === value)?.label ?? options[0]?.label}
        <ChevronDown className="text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 min-w-40">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A filter that can be off, listed first as `allLabel`. */
function OptionalFilter<T extends string>({
  allLabel,
  options,
  value,
  onChange,
  icon,
}: {
  allLabel: string;
  options: Option<T>[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
  icon: ReactNode;
}) {
  return (
    <FilterMenu<T | "all">
      icon={icon}
      options={[{ value: "all", label: allLabel }, ...options]}
      value={value ?? "all"}
      onChange={(next) => onChange(next === "all" ? undefined : next)}
      active={value !== undefined}
    />
  );
}

/** Filter and sort toolbar for the archive views. The scope menu shows where
 * `filters` carries a scope, and the tag and artist menus once there are any. */
export function ArchiveControls({
  lead,
  filters,
  onFilters,
  count,
  action,
}: {
  lead?: ReactNode;
  filters: ArchiveFilters;
  onFilters: (filters: ArchiveFilters) => void;
  count?: number;
  action?: ReactNode;
}) {
  const trpc = useTRPC();
  const { data: tags = [] } = useQuery(trpc.tags.list.queryOptions());
  const { data: artists = [] } = useQuery(trpc.artists.list.queryOptions());

  return (
    <div className="flex flex-wrap items-center gap-2 py-4">
      {lead ? <div className="mr-2">{lead}</div> : null}
      {filters.scope ? (
        <FilterMenu
          icon={<Globe />}
          options={SCOPES}
          value={filters.scope}
          onChange={(scope) => onFilters({ ...filters, scope })}
          active={filters.scope === "mine"}
        />
      ) : null}
      <FilterMenu
        icon={<ArrowDownWideNarrow />}
        options={SORTS}
        value={filters.sort}
        onChange={(sort) => onFilters({ ...filters, sort })}
      />
      <OptionalFilter
        icon={<Shapes />}
        allLabel="All types"
        options={ARTWORK_TYPES}
        value={filters.artworkType}
        onChange={(artworkType) => onFilters({ ...filters, artworkType })}
      />
      {artists.length > 0 ? (
        <OptionalFilter
          icon={<User />}
          allLabel="All artists"
          options={artists.map(byName)}
          value={filters.artistId}
          onChange={(artistId) => onFilters({ ...filters, artistId })}
        />
      ) : null}
      {tags.length > 0 ? (
        <OptionalFilter
          icon={<Tag />}
          allLabel="All tags"
          options={tags.map(byName)}
          value={filters.tagId}
          onChange={(tagId) => onFilters({ ...filters, tagId })}
        />
      ) : null}
      <div className="ml-auto flex items-center gap-3">
        {count === undefined ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {count} {count === 1 ? "work" : "works"}
          </span>
        )}
        {action}
      </div>
    </div>
  );
}
