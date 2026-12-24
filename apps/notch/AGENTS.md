# Agent Memory & Project Context

## 1. Project Patterns & Conventions

- Native macOS 26 app generated with XcodeGen from `project.yml`. Foundation-only logic (models, policies, parsers, wire types, the preferences document, persistence) lives in the local SwiftPM package `Packages/NotchCore`, which the app, `notch-hook` and the Xcode test bundle import with `package` access (`SWIFT_PACKAGE_NAME: notchcore`). External packages: the pinned, embedded-but-unlinked media bridge, Sparkle, and KeyboardShortcuts for the toggle hotkey (stored in UserDefaults, not `preferences.json`).
- Managers are `@MainActor @Observable` classes; views read them with `@Environment(Type.self)`, non-view observers use `watch()` (Platform/Watch.swift) over `Observations`. No Combine. File/process/network work runs off-main and returns to the main actor only to publish state. Sources are grouped by feature (`Notch/Shell`, `Notch/Features/*`, `Notch/Platform`).
- Build with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` because the system-selected developer directory may point at Command Line Tools.
- Keep the main app, `notch-hook`, the NotchCore package (`swift test` in `Packages/NotchCore`) and the host-less `NotchTests` bundle (SwiftUI-dependent pieces: NotchState, NotchCoordinator, HitRegion) independently buildable. All targets are in Swift 6 language mode.

## 2. Lessons Learned & Gotchas

- Preferences are one versioned `Preferences` document (`preferences.json`, merged over defaults on load); `Settings` exposes one tracked property per group (`settings.agents.notifyStarted`). Adding a preference is one line in its group struct. Recovered failures go to `Diagnostics` (Settings > Diagnostics tab), not `try?`.
- Grace timers in `NotchState`, `ActivityManager` and `TimerManager` sleep on an injected `Clock`; tests drive them with `Tests/ManualClock.swift`.
- The checked-in Xcode project must be regenerated after adding source or asset files: `xcodegen generate`.
- macOS XCTest execution needs access to `testmanagerd`; restricted sandboxes can compile tests but cannot run them.
- The `NotchTests` bundle still compiles four app source files directly (listed in `project.yml`); everything else it needs comes from NotchCore. New core types used from the app need `package` visibility and, for structs, an explicit `package init`.
- Agent integration mutates user-owned CLI configuration; writes must be coordinated and preserve concurrent edits.
- `MediaRemoteAdapter.framework` must be embedded + signed but never linked into Notch; `/usr/bin/perl` loads its executable and the `get` response gates activation.
- App semantic iconography uses `PixelIcon`: crisp 7×7 glyphs keyed by existing semantic symbol names. Keep SF Symbols out of custom notch surfaces; retain real artwork and file thumbnails as content.
- The compact live audio meter uses ScreenCaptureKit audio-only capture through `AudioVisualizerManager`; keep capture opt-in and active only while compact media is visible, playing, and unobscured. Analyze mono PCM off-main and publish no faster than 30 fps.
- `LSMultipleInstancesProhibited` makes Xcode Run fail immediately with `IDELaunchErrorDomain` code 20 when a prior Notch menu-bar process is still alive. Quit/terminate the existing Notch instance before launching under Xcode; the error is not necessarily a signing failure.
- The physical notch-sized `.compact` presentation is the persistent hover target even when it has no side content. Reserve `.hidden` for the explicit menu/hotkey toggle; hiding on an empty activity queue makes hover reopening impossible.
- Agent notification sounds use the synthesized 8-bit square-wave palette in `AgentSoundPlayer`; keep cues short, rate-limited, and generated in code, and normalize legacy macOS sound names when reading settings.
- Opening a separate app window from the expanded notch must call `NotchState.collapseImmediately()` before activating that window; hover-exit collapse has an intentional grace delay and is not a reliable dismissal mechanism for explicit navigation.
- Keep window hit-region snapshots sourced from the same aggregate layout properties as SwiftUI (`Settings.hasInfoRowWidgets`); duplicating individual widget flags makes newly added rows visible but click-through.
- The master agent-watch switch pauses providers and the Unix socket without uninstalling per-agent hooks. Stop/start must invalidate queued socket events and discard transient provider sessions so stale activity cannot return after resume.
- Multi-display presentation: `NotchCoordinator` owns one `NotchState` per display and keeps expansion exclusive through a synchronous `onExpand` hook; app-level commands (status item, hotkey, agent attention) go to the coordinator, never to a host. Hover is geometric: the window controller derives it from the pointer against the content's hit rect, so views carry no `.onHover` for expand/collapse. Only the active primary host may own HUD and shared rendering lifecycle work.
- In-notch permission approval is off build-wide (`AgentFeatures.permissionApproval`): requests are answered "ask" at once. The two rules below apply to the code that stays behind that switch.
- Treat structured agent permission payloads as untrusted at both ends: the hook allowlists, sanitizes, and caps fields, while the app independently validates schema, request-ID correlation, deadlines, and sizes before lexical path/risk analysis. Never log command or path content.
- Permission approvals are capability-gated per provider and modeled as one-way state transitions. Disable controls before socket delivery, publish success only after confirmed delivery, and fall back to the terminal on expiry or transport failure.
- Tray payloads are always materialized inside the managed storage root before publishing metadata. Store migrations retain the original JSON for one clean launch, quarantine missing/unreadable payloads without deleting folders, and route every durable ingress through `TrayIngestionPipeline`.
- The macOS Quick Look panel APIs live in `QuickLookUI`, not `QuickLook`; keep its data-source conformance explicitly preconcurrency while the controller remains main-actor isolated, and latch the owning notch host for the full preview lifetime.
- Tray expiry cleanup uses a nearest-deadline one-shot task plus lifecycle notifications. Delete payloads off-main and publish only successful deletions; failed cleanup remains modeled and visible for a later event-driven retry.
- Option-move is opt-in and accepts only original writable file URLs. Same-volume moves use a coordinated recoverable pipeline transaction; cross-volume moves copy into managed storage, verify readability/size, then coordinate source deletion.
- Screenshot candidates are opt-in and event-driven: snapshot the configured screenshot folder before watching it, accept only new recent image files with screenshot-name evidence after a stable-size/readability debounce, and never materialize bytes until the user chooses Add to Shelf.
- Center `PixelIcon` grids without flooring odd leftover points; Retina half-points are physical pixels, while flooring biases 12/15/17-point glyphs toward the top-left. Add every visible semantic name to `PixelGlyph.resolve` instead of letting controls silently fall back to the sparkle glyph.
- Keyboard-capable custom surfaces may use `.focusable()` for key routing while suppressing the container halo with `.focusEffectDisabled()` when selection already supplies the visible focus affordance.
- `Resources/Toggle Low Power Mode.shortcut` is a pre-signed binary (Shortcuts refuses unsigned imports). To regenerate: author the `WFWorkflowActions` plist (single action `is.workflow.actions.lowpowermode` with `operation: toggle`), `plutil -convert binary1`, then `shortcuts sign --mode anyone --input … --output …`.
- Not yet checked by hand: importing the Low Power Mode shortcut, the consuming HUD tap, a custom screenshot folder, and the live-source media matrix in `docs/MEDIA_ADAPTER.md`.
- The HUD's consuming tap must never swallow a media key it could not apply (unwritable device, external-display brightness); returning the event to the system is the guard against the "key eaten but nothing happens" failure class.
- TCC grants (Input Monitoring, Accessibility) bind to the signing identity: a `CODE_SIGNING_ALLOWED=NO` build can compile-check but must never be the one launched for feature testing — media keys silently stay dead. Launch the `run.sh` signed Debug build.
- The floating tab bar detaches the strip from the blob: `NotchLayout.contentSize` shrinks the blob by `tabStripAllowance` and `HitRegion` extends the clickable rect by `floatingDockGap + floatingDockHeight`; the dock view itself needs its own `.onHover` or crossing the gap collapses the panel mid-click.

## 3. User Preferences

- Fix release blockers comprehensively, verify them, and commit the completed work.
- Prefer the retro pixel-art visual language from the agent activity animation across all icons and lightweight state motion.
