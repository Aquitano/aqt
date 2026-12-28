import { cn } from "@aqt/ui/lib/utils";
import { ImageIcon } from "lucide-react";

import { apiImageUrl } from "@/utils/api-image-url";

/** A cropped artwork image, or a placeholder of the same size without one. */
export function ArtworkThumb({
  artwork,
  className,
}: {
  artwork: { thumbnailUrl: string | null };
  className?: string;
}) {
  const src = apiImageUrl(artwork.thumbnailUrl);
  if (src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        draggable={false}
        className={cn("shrink-0 rounded-lg object-cover", className)}
      />
    );
  }
  return (
    <div
      className={cn(
        "grid shrink-0 place-items-center rounded-lg bg-secondary text-muted-foreground",
        className,
      )}
    >
      <ImageIcon className="size-4" aria-hidden="true" />
    </div>
  );
}
