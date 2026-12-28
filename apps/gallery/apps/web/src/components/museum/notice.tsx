import { cn } from "@aqt/ui/lib/utils";
import { Link } from "@tanstack/react-router";

const BUTTON =
  "rounded-full border px-7 py-3 text-[12px] tracking-[0.26em] uppercase transition-colors";

/** Full-page message in the museum's dark dress. */
export function MuseumNotice({
  title,
  body,
  onRetry,
  inLobby = false,
}: {
  title: string;
  body: string;
  onRetry?: () => void;
  inLobby?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center bg-[#0b0a09] px-6 text-center",
        inLobby ? "min-h-[60vh]" : "h-screen",
      )}
    >
      <p className="font-museum text-4xl text-[#e8e2d5]">{title}</p>
      <p className="mt-4 max-w-md text-sm leading-relaxed text-white/50">{body}</p>
      <div className="mt-8 flex items-center gap-4">
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className={cn(BUTTON, "border-[#cbb87f]/50 text-[#e9dcb4] hover:bg-[#cbb87f]/15")}
          >
            Try again
          </button>
        ) : null}
        {inLobby ? null : (
          <Link
            to="/museum"
            className={cn(
              BUTTON,
              "border-white/20 text-white/70 hover:border-white/50 hover:text-white",
            )}
          >
            Back to the lobby
          </Link>
        )}
      </div>
    </div>
  );
}
