import { join, resolve } from "node:path";

const directory = resolve(process.argv[2] ?? "dist");
const system = process.platform === "win32" ? "windows" : process.platform;

await Bun.build({
  entrypoints: [join(import.meta.dir, "../src/main.ts")],
  compile: {
    // Machine code instead of a bundled script starts three times as fast and takes half the memory.
    aot: true,
    outfile: join(directory, `turnstash-${system}-${process.arch}`),
    // An agent runs the command inside any repository. Its .env must not choose the server a token goes to.
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
});
