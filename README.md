<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="docs/assets/banner-compact-dark.svg">
  <source media="(max-width: 600px)" srcset="docs/assets/banner-compact-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" alt="aqt. software for one. the tools I wanted and couldn't find." width="100%">
</picture>

<p align="center">
  <a href="#apps-in-this-repo">Apps</a> ·
  <a href="#other-repositories">Other repos</a> ·
  <a href="#development">Development</a>
</p>

## Apps in this repo

- [Turnstash](apps/turnstash/) shows coding agent sessions and their costs in a web dashboard.
- [Bank](apps/bank/) searches mail, chats and files from the terminal or a browser.
- [Tracker](apps/tracker/) records pages in Chromium and app usage on macOS and Windows.
- [Notch](apps/notch/) shows in the MacBook notch when a coding agent needs you.
- [Starboard](apps/starboard/) switches Mac apps with the right Command key and a letter.
- [Gallery](apps/gallery/) turns an art collection into a 3D museum in the browser.
- [Album](apps/img/) is a drag-and-drop web editor for photo books.

## Other repositories

- [Rig](https://github.com/Aquitano/aqt-rig) sets up dotfiles, tools and agent skills on each machine.
- [Sync](https://github.com/Aquitano/aqt-sync) encrypts files and Git backups before upload.
- [Health](https://github.com/Aquitano/aqt-health) shows sleep and workout data in the terminal.
- [Aura](https://github.com/Aquitano/aqt-aura) hides recommendations and comments on YouTube.
- [UI](https://github.com/Aquitano/aqt-ui) adds multi-selects and buttons with confirmation to shadcn projects.

## Development

[Layout](#layout) · [Setup](#setup) · [Checks](#checks) · [Dependency updates](#dependency-updates)

### Layout

Each app has its own build and README.

| Path                   | What                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `apps/`                | Products, one directory each, each with its own build system                                                       |
| `packages/<language>/` | Shared code, created only when two apps need it. Go extraction and Postgres migrations, shared TypeScript packages |
| `tools/`               | Development tooling, including the lint plugin                                                                     |

### Setup

```sh
brew install mise
mise install
bun install
```

mise pins Node.js, Bun, Go, golangci-lint, swiftformat, swiftlint and xcodegen. Activate it in your shell (`mise activate`) or prefix commands with `mise exec --`.

### Checks

Use the directory name for `<app>`. For example, Album lives in [`apps/img/`](apps/img/), so its check runs with `mise run img:check`.

```sh
mise tasks              # list every entry point
mise run <app>:check    # one app's lint, typecheck and tests, with its native tools
mise run <app>:dev      # run one app locally
mise run ts:check       # TypeScript only, including existing tests
mise run check          # everything
mise run test:affected  # only the TypeScript and Go tests your change reaches
mise run test:all       # every TypeScript and Go test
```

`test:affected` compares the working tree with `origin/main`. For TypeScript it tests each changed
workspace package and the packages that depend on it. A change outside `apps/` and the packages,
such as the lockfile, the toolchain or CI config, tests everything, and so does a comparison that Git
cannot make. For Go it relies on Go's test cache, which reruns a package's tests when its code, its
dependencies, the files it reads or its environment differ from the last pass. The cache cannot see
a database starting or changing, so run `test:all` after that. Swift tests run through each app's
check on macOS.

Pull requests to bank, tracker and turnstash use the same selection. Runs on main test everything.
The `ts` and `shared-go` workflows always test everything.

Each task wraps the app's own tooling (`go test`, `bun run`, `xcodebuild`). TypeScript app checks include lint, formatting, types, and existing tests, plus checks of shared TypeScript packages. mise runs each shared task once per invocation. Go checks can run alongside TypeScript checks.

Tasks live in `mise.toml` and `tools/tasks/*.toml`. The stack generator registers each new app there after its checks and build pass. Root `check` discovers `*:check` tasks, and `ts:check` discovers `*:ts` tasks, so new apps join both aggregates automatically. `workspace:check` covers formatting outside app and shared-package tasks.

Put mise flags before the task name, for example `mise run -n check` to preview the graph. App-specific scripts remain available inside each app.

Vite+ runs the TypeScript toolchain. The root `vite.config.ts` holds the lint and
format settings for the whole repository, with `overrides` for package-specific rules,
and lists the Vitest projects. `vp` finds it from any directory. App Vite configs keep
their framework plugins, proxies, build settings and test includes.

```sh
bun run check       # formatting, type-aware lint and TypeScript diagnostics
bun run typecheck   # explicit package checks, including project references
bun run test        # the Vitest projects
```

Tests use Vitest and import from `vite-plus/test`. Code that needs Bun APIs keeps
`bun:test`. Where an app has both, its `bunfig.toml` excludes the Vitest directories,
so Bun collects every other test. A package's `test` script runs its runner, and a test file that
no `test` script covers fails the test run.

### Dependency updates

Dependabot covers Bun, Go modules, Dockerfiles, Compose images and GitHub Actions.
Tooling updates are separate from application dependencies. Check catalog entries with
`bun outdated` after each update and keep related Effect packages on one version.
Dependabot skips `vite-plus` and its `vite` alias because they move together: set `vite-plus`
in the root catalog, set `vite` to what `npm view vite-plus@<version> dependencies.vite`
prints, and run `bun install`. It also skips the root `overrides`. Keep
`@effect/platform-node-shared` and `@tanstack/query-core` on the versions that
`@effect/platform-bun` and `@tanstack/react-query` depend on.
The weekly `swift-dependencies` workflow checks version-tagged Swift dependencies
in XcodeGen `project.yml` files. It skips dependencies pinned to audited Git revisions,
which require manual review. Dependabot does not read XcodeGen manifests.

Database images share the same ParadeDB extension version. Keep each deployment's
PostgreSQL major unchanged when updating an image: turnstash uses 17, and bank
and tracker use 18. Changing the major needs a separate data migration.
