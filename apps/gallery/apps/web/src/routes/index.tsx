import { Button } from "@aqt/ui/components/button";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";

import { Logo } from "@/components/gallery/logo";
import { getUser } from "@/functions/get-user";

export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    if (await getUser()) throw redirect({ to: "/explore", search: { view: "artworks" } });
  },
  component: HomeComponent,
});

function HomeComponent() {
  return (
    <main className="grid min-h-svh place-items-center bg-background px-6 text-foreground">
      <section className="flex max-w-md flex-col items-center gap-5 text-center">
        <Logo className="size-[68px]" />
        <h1 className="text-4xl font-semibold tracking-[-0.03em]">AQT Gallery</h1>
        <p className="text-[15px] leading-relaxed text-muted-foreground">
          Archive the art you meet, hang it in galleries and museums you can walk through, and keep
          a private journal for every work.
        </p>
        <div className="mt-2 flex items-center gap-3">
          <Button nativeButton={false} render={<Link to="/login">Enter archive</Link>} />
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link to="/museum">Visit the museum</Link>}
          />
        </div>
      </section>
    </main>
  );
}
