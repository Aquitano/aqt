import { join, resolve } from "node:path";

const directory = resolve(process.argv[2] ?? "dist");

// The x64 builds also run on processors without AVX2.
const executables = {
  "turnstash-linux-x64": "bun-linux-x64-baseline",
  "turnstash-linux-arm64": "bun-linux-arm64",
  "turnstash-darwin-x64": "bun-darwin-x64",
  "turnstash-darwin-arm64": "bun-darwin-arm64",
  "turnstash-windows-x64.exe": "bun-windows-x64-baseline",
  "turnstash-windows-arm64.exe": "bun-windows-arm64",
} as const;

await Promise.all(
  Object.entries(executables).map(([name, target]) =>
    Bun.build({
      entrypoints: [join(import.meta.dir, "../src/main.ts")],
      compile: {
        target,
        outfile: join(directory, name),
        // An agent runs the command inside any repository. Its .env must not choose the server a token goes to.
        autoloadDotenv: false,
        autoloadBunfig: false,
      },
    }),
  ),
);
