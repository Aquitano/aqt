import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { ActionCluster } from "./action-cluster";
import { GallerySearch } from "./gallery-search";
import { ImportProvider } from "./import-provider";
import { Logo } from "./logo";
import { MainNav } from "./main-nav";
import type { ActiveGalleryTab } from "./types";

/** Page frame of the signed-in app. The search box shows on pages that pass
 * `onSearch`. */
export function CosmosShell({
  active,
  children,
  search = "",
  onSearch,
  searchPlaceholder,
}: {
  active: ActiveGalleryTab;
  children: ReactNode;
  search?: string;
  onSearch?: (value: string) => void;
  searchPlaceholder?: string;
}) {
  return (
    <ImportProvider>
      <div className="min-h-svh bg-background text-foreground">
        <header className="sticky top-0 z-30 grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-3 bg-background/85 px-5 py-3.5 backdrop-blur-xl sm:px-8 lg:grid-cols-[1fr_minmax(360px,600px)_1fr]">
          <div className="flex items-center gap-6">
            <Link to="/explore" aria-label="AQT Gallery">
              <Logo className="size-9" />
            </Link>
            <MainNav active={active} />
          </div>
          {onSearch ? (
            <div className="order-last col-span-2 lg:order-none lg:col-span-1">
              <GallerySearch value={search} onChange={onSearch} placeholder={searchPlaceholder} />
            </div>
          ) : null}
          <ActionCluster />
        </header>
        <div className="px-5 pb-24 sm:px-8">{children}</div>
      </div>
    </ImportProvider>
  );
}
