---
name: code-review
description: Performs multi-agent code reviews on jj-view commits using the repository's review rubric (strict TypeScript, theme-defined CSS variables, TestRepo/E2E standards, and component lifecycle invariants) and continuously updates the rubric as new codebase-wide positive or negative patterns are discovered.
---

# JJ View Code Review Rubric & Self-Improving Review Protocol

## When to use this skill

Use this skill before completing any feature, bugfix, refactoring, or
multi-commit Jujutsu stack in `jj-view`, or whenever asked to review local
changes or commits in the `jj-view` repository.

## How to use it

### Step 1: Audit the Commit Stack Structure

1.  Inspect `jj log -r 'main..@' --stat` (always with `--no-pager`).
2.  Ensure `@` is an empty working-copy commit on top of the stack and every
    non-empty commit in `main..@-` is atomic, logically scoped, and has a clean
    conventional commit message (`feat(...)`, `fix(...)`, `test(...)`,
    `docs(...)`, etc.) free of internal codenames, prototype labels, or
    temporary notes.

### Step 2: Spawn 2 Independent Review Subagents Per Commit

For **every** non-empty commit in the stack, launch **2 independent read-only
review subagents** in parallel so each commit gets two orthogonal perspectives:

-   **Reviewer A (Correctness, Algorithms, Lifecycle & Tests)**: Audits business
    logic, parser/state-machine edge cases, external library callback contracts,
    DOM/Shadow DOM lifecycle, resource cleanup (`try / finally`), and unit + E2E
    test coverage.
-   **Reviewer B (Architecture, Strict TypeScript & Theme Fidelity)**: Audits
    strict TypeScript rules, parameter signatures, component boundaries, and
    strict adherence to `jj-view`'s configured theme CSS variables
    (`var(--vscode-...)`).

Instruct both reviewers to read this skill
(`.agents/skills/code-review/SKILL.md`) and `GEMINI.md`, inspect the full diff
(`jj show -r <rev> --git --no-pager`) and full source of touched files, and end
their report with a `### Candidate Rubric Patterns (Positive & Negative)`
section.

--------------------------------------------------------------------------------

## The `jj-view` Code Review Rubric

Every commit in `jj-view` MUST be evaluated against the following four
categories:

### 1. Theme Color & Styling Fidelity (CRITICAL for Web UI & CSS)

-   **Zero Hardcoded Hex or RGB Colors**: Component styles (`.svelte` `<style>`
    blocks, `.css` files outside theme palette definitions, and CSS strings
    injected into Web Component Shadow DOMs) MUST NEVER hardcode hex (`#...`) or
    `rgb()`/`rgba()` values, and MUST NEVER borrow hardcoded theme palettes
    (e.g. orange `#ff7849` or fixed slate backgrounds) from external prototypes.
    Always sweep `<style>` blocks of touched `.svelte` files for residual hex or
    rgba fallbacks.
-   **Configured `jj-view` Theme Variables Only**: All backgrounds, recessed
    surfaces, borders, text, badges, accents, focus rings, and hover states must
    reference `var(--vscode-...)` tokens (populated dynamically by
    `applyAppTheme` in `web/src/diff/highlighter-setup.ts` and
    `web/src/styles/vscode-theme.css` for the user's selected `jj-view` theme):
    -   **Surfaces & Borders**: `var(--vscode-editor-background)`,
        `var(--vscode-sideBar-background)`, `var(--vscode-widget-border)`,
        `var(--vscode-widget-shadow, var(--vscode-foreground))`. (Note: always
        provide a sensible fallback like `var(--vscode-foreground)` for
        `widget-shadow` since it may evaluate to transparent or empty in custom
        web themes).
    -   **Headers & Dividers**:
        `var(--vscode-editorGroupHeader-tabsBackground)`,
        `var(--vscode-editorGroupHeader-tabsBorder)`.
    -   **Inputs, Accents & Focus**: `var(--vscode-input-background)`,
        `var(--vscode-input-border)`, `var(--vscode-input-foreground)`,
        `var(--vscode-focusBorder)`, `var(--vscode-button-background)`,
        `var(--vscode-textLink-foreground)`.
    -   **Lists & Selection**: `var(--vscode-list-activeSelectionBackground)`,
        `var(--vscode-list-activeSelectionForeground)`,
        `var(--vscode-list-hoverBackground)`.
    -   **Typography**: `var(--vscode-foreground)`,
        `var(--vscode-descriptionForeground)`, `var(--vscode-font-family)`,
        `var(--vscode-font-size)`.
-   **Theme-Adaptive Translucent Tints (`color-mix`)**: When deriving subtle
    tints, recessed channels, or accent borders that must work across all dark
    and light `jj-view` themes (`pierre-dark-soft`, `pierre-light-soft`,
    `github-light`, `dracula`, `catppuccin-mocha`, etc.), combine
    `var(--vscode-...)` variables with `color-mix(in srgb, ...)`. For small text
    or badge foregrounds over light surfaces, verify WCAG contrast in both dark
    and light themes by mixing accent tokens with foreground (e.g.,
    `color-mix(in srgb, var(--vscode-charts-orange, var(--vscode-editorWarning-foreground)) 55%, var(--vscode-foreground))`)
    and avoiding color collisions with `.status-modified`:

    ```css
    /* GOOD: Adapts automatically to any configured dark or light jj-view theme */
    --accent-primary: var(--vscode-focusBorder, var(--vscode-button-background));
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
    border-color: color-mix(in srgb, var(--accent-primary) 50%, var(--vscode-input-border));

    /* BAD (Forbidden): Borrowed or hardcoded colors */
    --accent-primary: #ff7849;
    background: rgba(255, 120, 73, 0.12);
    ```
-   **Light & Dark Theme Reactivity**: Components that wrap external renderers
    (such as `@pierre/diffs` `FileDiff` or `CodeView`) must use
    `isLightTheme(effectiveTheme)` consistently and reactively re-apply theme
    styles when the configured theme changes at runtime.
-   **Presentation Hygiene**: Maintain `35px` header heights and `6px`/`4px`
    border radii; never prefix standalone labels with `"JJ View: ..."`, never
    expose raw `jj-view.*` command IDs in user-facing rows, and use crisp inline
    `<svg>` vector icons instead of Unicode emoji or dingbats.

### 2. Strict TypeScript & Code Style (`GEMINI.md`)

-   **Zero `any` / Zero Suppressions / Zero Double Casts**:
    -   Forbidden: `any`, `// @ts-ignore`, `// @ts-expect-error`,
        `// eslint-disable-line`, `// biome-ignore`, `as unknown as Type`.
    -   Required: Use proper type guards, narrowed interfaces, or
        `createMock<T>` / `createVscodeMock` in tests.
    -   Avoid redundant `as Record<string, unknown>` casts after `'prop' in obj`
        checks; rely on direct `'prop' in obj` type narrowing instead, and declare global `Window` test properties (`declare global { interface Window { ... } }`) rather than double-casting `window as unknown as ...` in Playwright `evaluate`/`addInitScript` probes.
-   **No Omnibus Union Parameters (`GEMINI.md:15`)**:
    -   Forbidden: Polymorphic parameter unions
        (`target: Locator | { x: number; y: number }`,
        `optionsOrAction?: Options | string`) that branch on runtime type checks
        (`'x' in target`, `typeof arg === 'string'`).
    -   Required: Split into explicit, single-purpose methods
        (`moveTo(target: Locator)` and `moveToPoint(x: number, y: number)`),
        separate parameters, or a structural interface
        (`event: SeamPointerEventLike` that both `PointerEvent` and `MouseEvent`
        satisfy structurally without a union).
-   **Early Returns & Top-of-File Imports**:
    -   Check error/boundary conditions first and return early rather than
        nesting 4–5 levels of `if` statements.
    -   Place all imports at the top of the file.
-   **Share Host-Agnostic Payload Extraction in `src/core/commands/command-utils.ts`**: Extract pure helpers taking `readonly string[]` (e.g. `extractSelectedOrArgRevisions`) so VS Code and Web payload adapters share identical single-commit, multi-selection, SCM group, and Command Palette behavior without duplication.
-   **Normalize Trailing Column-0 Selections & Tag Core Extractor Sources**: When mapping VS Code `Selection`s to 1-based line ranges, decrement `end.line` if `end.line > start.line && end.character === 0`; when host payload adapters need branch-specific post-processing, return an explicit `sourceKind` tag from `src/core/commands/command-utils.ts` instead of duplicating negative `'prop' in arg` guards.
-   **Never Fall Back to `extractRevision` in Entity-Specific Context Extractors (Anti-Pattern)**: Because `MenuRegistry` merges ancestor `CommitNode` `data-vscode-context` (`changeId`, `commitId`) into child pill contexts, dedicated extractors (`extractWorkspaceName`, `extractBookmarkName`) must check entity-specific keys and return `undefined` when missing rather than falling back to `extractRevision`.
-   **Keep Destructive Safety Guards Symmetric Across Host Paths**: Never enforce pre-deletion checks (active workspace, `.jj/repo` store, symlink, filesystem-root guards) solely in the Go daemon RPC while leaving the TypeScript/Node fallback unguarded.

### 3. Component Lifecycle, Shadow DOM & Virtualized Rendering

-   **Shadow DOM Root Resolution**: Web Components like `@pierre/diffs`'s
    `<diffs-container>` render internal rows and separators inside
    `element.shadowRoot`, while light-DOM test stubs may omit a shadow root.
    Host adapters must resolve `container.shadowRoot ?? container` rather than
    returning the outer light-DOM host element when `shadowRoot` is present.
-   **Library Callback Signatures**: Always verify callback parameter positions
    against `.d.ts` definitions in `node_modules` rather than assuming
    2-argument signatures (for example, `@pierre/diffs`
    `CodeViewOptions.onPostRender` passes `(node, instance, phase, context)`
    where the diff item context is the **4th** argument and
    `phase === 'unmount'` must be ignored).
-   **Pooled / Recycled DOM Node Cleanup**: Virtualized views (`CodeView`) pool
    and recycle `<diffs-container>` elements across different files during
    scrolling. Host controllers attached via `WeakMap<HTMLElement, Host>` must
    clear cached per-file state when `diffItem.item.fileDiff` changes and remove
    custom child elements when a separator or row becomes inactive.
-   **Shadow DOM `adoptedStyleSheets` Without `!important`**: Inject custom Shadow DOM styles via `shadowRoot.adoptedStyleSheets` so unlayered rules win by standard cascade order with zero `!important`; adopt viewer-specific overrides through `adoptedStyleSheets` too (never assume `@layer unsafe` `unsafeCSS` beats unlayered `adoptedStyleSheets`), and match virtualized row metrics with `box-sizing: border-box` + inset `box-shadow` hairlines without fixed-height `:has(...)` rules on ancestor column wrappers.
-   **Scope `:global(...)` Custom-Element Rules & Guard `ResizeObserver` Zero-Width Events**: Prefix Svelte `:global(...)` selectors targeting shared elements (such as `:global(diffs-container)`) with the owning component's root class so single-file height/overflow rules never leak into virtualized `CodeView` containers; keep `ResizeObserver` breakpoint latches inside `$effect` and skip `width <= 0` observations so hidden panes do not override explicit user toggles.
-   **Deterministic Pointer & Subprocess Cleanup**:
    -   Always pair `pointermove`/`pointerup`/`pointercancel` and Playwright
        `page.mouse.down()` with `try { ... } finally { ... }` cleanup so
        aborted gestures or lost captures never leak global listeners, `body`
        classes, or pressed mouse state. Global window drag listeners must
        subscribe to `'pointercancel'` in addition to `'pointerup'`.
    -   In Playwright helpers (`recordGifFlow`, `recordInteractionFlow`), wrap
        post-flow `page.evaluate(...)` teardown in `try { ... } catch {}`
        *before* `fs.rmSync(tempDir)` so a closed/crashed page never leaks
        temporary directories or masks the test failure.
    -   Invoke external binaries (`ffmpeg`) via
        `cp.execFileSync(bin, argsArray)` rather than shell string interpolation
        (`cp.execSync`).
-   **Deduplicate Dual RPC + SSE Broadcast Notifications**: When a backend RPC handler both broadcasts an SSE notification and returns the same payload to the caller, frontend handlers must deduplicate or dismiss existing toasts for the same state before pushing a new notification.
-   **Preserve Cleared Controlled Inputs & Scope Refresh Reasons**: Never use `input.value === ''` as an overwrite trigger on controlled inputs (a cleared draft must stay empty across background refreshes once `_lastKnownChangeId` is initialized), and scope command refresh reasons by target revision (e.g., `revision === '@' ? 'after describe' : \`after describe:${revision}\``) so ancestor mutations never clobber working-copy drafts.
-   **Close Listeners & Mark Shutdown Before Draining Server Clients**: Acquire `mu.Lock()`, enforce idempotent `closed = true`, and close a `onceCloseListener`-wrapped `net.Listener` (so `Start()`/`Listen()` return `http.ErrServerClosed` cleanly and `http.Server.Shutdown(ctx)` does not abort on a second-close `net.ErrClosed`) at the very top of server `Close()` *before* canceling background contexts or draining SSE/WebSocket clients (`handleEvents` must also select on `<-bgDone`).
-   **Guard Marker Directory Probing With `lstat` & `EvalSymlinks` Containment**: Probe non-VCS-reserved workspace marker directories (such as `.citc` and `.citc/modified`) with `lstat` (`os.Lstat` / `fs.lstat`, never `stat`) and verify `filepath.EvalSymlinks` containment before walking so committed symlinks cannot redirect discovery or indexing walks outside the sandbox.
-   **Do Not `await` Actionless Info/Warning Notifications in Core Commands**: In standalone web mode, `NotificationService.showInformation`/`showWarning` without action buttons resolves only after the 5s/8s auto-dismiss timer, stalling `registerWithPayload`'s post-handler `repo.refresh()`; fire confirmations with `void ctx.host.ui.showInformation(...)` and test non-blocking resolution.
-   **Preserve `QuickPick` Item Shapes & Avoid `WeakMap` Across `$state` Boundaries**: In `QuickInputService`, never key a `WeakMap` by `QuickPickItem` objects stored in Svelte 5 `$state` (client mode wraps them in `Proxy`, breaking reference equality); use `$state.raw` for opaque session objects, expose explicit `acceptCustomValue(...)` / `isCustom` tags so picking list items returns the full item `T` while custom inputs preserve `{ label, value, detail, customValue }`, and in VS Code SCM group payloads fall back to `scmProvider.scmModel.snapshot?.ancestors[index]` when `extractRevision` returns `undefined` for an empty `ancestor-<index>` group.
-   **Bound & Guard Single-Target Revision Lookups With `limit: 2`**: Always pass `limit: 2` and reject `entries.length > 1` when resolving user-supplied revision expressions via `jj.getLog`, so multi-commit revsets (`all()`, `::@`) and bare divergent change IDs fail clearly instead of fetching unbounded history or silently selecting `entries[0]`.
-   **Resolve `$(icon)` Classes Exclusively via `resolveIconClass` (Anti-Pattern: Inline `codicon-${name}` Parsing)**: Any standalone web surface rendering `contributes.commands` icons (including `web/src/app/command-palette.ts` and `MenuRegistry`) must use `resolveIconClass` from `web/src/menu/menu-registry.ts` so custom `$(jj-icon-*)` font glyphs resolve properly instead of rendering blank.
-   **Never Fall Back to `'@'` on Unresolved `ancestor-*` `SourceControlResourceGroup` Payloads (Anti-Pattern)**: Empty `ancestor-<index>` `SourceControlResourceGroup` objects (`hideWhenEmpty = false`, `resourceStates = []`) carry no `revision` property; SCM payload creators must look up `isParentResourceGroup` against `scmModel.snapshot.ancestors[index]` and throw if unresolved rather than silently targeting `@`.
-   **Resolve Mutable Revsets Before `saveIfDirty`**: Commands accepting user-supplied revsets (`@`, `@+`, branch names) must resolve and validate uniqueness (`getLog({ revision, limit: 2, omitChanges: true })`) to an immutable `commit_id` *before* flushing dirty buffers (`saveIfDirty`), preventing working-copy snapshots or auto-rebases from shifting the target mid-command.
-   **Return Resolved Relative Paths, Guard `..` / Drive Roots, Use Canonical `HostFs` Paths & Escape Filesets**: Return resolved workspace-relative paths from `HostFs.realpath` containment checks (instead of passing raw `uri.fsPath` to `JjService.toRelative`), check `rel !== '..' && !rel.startsWith('../') && !/^[a-zA-Z]:(?:$|[/\\])/.test(rel)` while halting `realpath` climbs at `/^[a-zA-Z]:([/\\])?$/`, pass `path.join(workspaceRoot, relPath)` to subsequent `HostFs` calls (`stat`/`lstat`) so `RemoteHostFs` sandbox checks operate on canonical paths, and escape exact file targets as `root-file:"..."` (with `--` after flags in `JjService.restore`).
-   **File-Command Payload Active-Document Parity & `explorer/context` Folder Guards**: Web payload creators (`web/src/commands/payloads/`) exposed in `commandPalette` must fall back to `host?.documents.getActiveDocumentUri?.()`, VS Code payload helpers (`src/vscode/payloads/payload-helpers.ts`) must share `tabGroups?.activeTabGroup?.activeTab` resolution (`TabInputTextDiff.modified` / `TabInputCustom.uri`) before `activeTextEditor?.document.uri`, and file-mutating `explorer/context` items must include `!explorerResourceIsFolder` (plus handler directory guards) because `jj` treats bare directory paths as recursive prefix-globs.
-   **Sync External Dirty Clears, Reset Undo/Redo & Isolate Per-Tab Reloads**: Sync `initialDirty: true -> false` in `PierreDiffViewer`/`PierreFileViewer` only when `!isSaving` (re-asserting `onDirtyChange`/`onContentChange` and re-arming `scheduleAutoSave()` if `currentContent !== savingContent` after `onSave`), reset `canUndo`/`canRedo` inside `cleanupInstances()`, and isolate `reloadOpenDocumentTabs()` with `Promise.allSettled` (checking structured `err.code === 'ENOENT'` before OS-locale message substrings).
-   **Stop `onkeydown` Propagation on Nested Action Buttons**: Nested `<button>` elements inside `onkeydown`-handling row containers (`CommitNode.svelte`) must stop `onkeydown` propagation on `Enter`/`Space` alongside `onclick` so parent row selection never hijacks keyboard button activation.
-   **Differentiate `404` vs Transient Errors in `AsyncCache` & Regenerate Schema Files**: Return `undefined` only on confirmed `404`/not-found responses and throw on transient HTTP/process errors so `AsyncCache` (`keepStaleOnError: true`) does not negatively cache failures; regenerate tracked generated files (`web/src/settings/package-settings.generated.ts` via `node tooling/generate-settings-schema.ts`) whenever `package.json` configuration changes.
-   **Resolve Parent Dir Before Leaf `realpath` & Delegate Workspace Path Mapping to `JjService`**: Pass `getFsPathFromUri(uri)` directly to `JjService` (and reuse `normalizeDriveLetter`/`isInsideRelativePath`/`resolveNearestRealPathAsync` in `src/core/uri-utils.ts`) instead of raw `path.relative(workspaceRoot, ...)` in commands; inside `JjService`, check lexical `workspaceRoot` containment first and canonicalize `path.dirname(filePath)` before falling back to `realpath(filePath)` so tracked leaf symlinks are never dereferenced inconsistently.
-   **Identity-Guarded Rejection Cleanup & TOCTOU-Safe Retention for Memoized Discovery Caches**: Clear in-flight discovery/realpath promises (`_workspaceRealPromise`, `_realRootsPromise`, `LruCache` entries via `cache.peek(key) === promise`) on rejection/settlement using identity comparison so transient failures never poison future calls or race with eviction; retain static repo/workspace root caches across `clearCache()` while never gating composite cache insertion on a post-`await` field check over an earlier fallback result.
-   **Route `NodeHostProcess` Scratch Ops Through Injected `HostFs` Inside Cleanup Guards**: Perform scratch-directory `tempDir`/`mkdtemp`/`mkdir`/`exists`/`rm` calls through the injected `HostFs` shared from `NodeHostSystem` (resolving helper scripts before `mkdtemp` and wrapping setup+exec+marker checks inside `try / catch` cleanup).
-   **Single-Pass Discriminated Containment Helpers & Bounded `LruCache` Host Caches**: Return discriminated results (`RealRootResolution`) from `resolvePathAgainstRealRootAsync` so outside-root paths perform at most one ancestor `realpath` walk, and bound unbounded remote metadata caches (such as `RemoteHostFs._realpathCache`) with `LruCache` cleared in `dispose()`.
-   **Keep Queued Save Promises Tracked & Flush Pending Drafts With `rootUri` Before History Mutations**: When chaining serialized async saves (`_currentSavePromise` / `_nextSavePromise`), check `if (this._nextSavePromise) return this._nextSavePromise;` before checking `_currentSavePromise` and promote the queued execution back into `_currentSavePromise` *before* clearing `_nextSavePromise` so neither microtask `.then()` callers nor `flushPendingSave()` ever race past an active queued run; pass `{ revision, rootUri }` from controller save/mutation commands so multi-repo standalone web tabs resolve the owning repo instead of `focusedRepository`, and re-resolve `commit_id` after flushing `jj-edit://` buffers.
-   **Validate Uniform Revisions Across Multi-Selected SCM Resource States Before Path Deduplication**: Inspect raw `JjResourceState` entries before `fsPath` deduplication in multi-file SCM payload extractors and reject mixed `revision` / `getRevisionFromUri` selections instead of collapsing identical filenames across groups or splitting files from adjacent revisions.
-   **Defer Unsettled Webview Updates & Guard Repo Identity/Version Across Async Refreshes**: Return `undefined` from `WebviewRpcReceiver` `getState` until an attached repository's initial refresh settles (`hasSettledState`), set `maxQueueSize: 0` on `WebviewRpcReceiver` so detached prior-repo `_outboundQueue` snapshots cannot flush before unsettled `getState()` checks, skip `sender.update` (in config/theme setters) and visibility-triggered `setCommits` calls while unsettled, and guard async validation/fetch continuations by both repository object identity and a monotonic `_repoChangeVersion` counter (`this._repo !== targetRepo || this._repoChangeVersion !== targetRepoVersion`, bypassing cached `isValid({ force: true })` on explicit refreshes) rather than filesystem path strings alone.
-   **Scope Root Overflow Clamping to Per-Webview Entry CSS & Size Shared Containers Without `100vh`**: Keep `html, body, #root { height: 100%; overflow: hidden; }` inside per-webview entrypoint stylesheets (such as `log-webview.css`, never shared `media/main.css` or `vscode-webview-html.ts` when sibling webviews rely on `body` scrolling), and size shared Svelte flex scroll regions with `flex: 1 1 0; height: 100%; min-height: 0;` rather than `min-height: 100vh` so parent hosts never need `:global(... !important)` overrides.
-   **Buffer Early Host Context Keys & Share URI/Context Extraction Without Forge Leakage**: Buffer `WebHostCommands.setContextKey` values until `App.svelte` binds `ContextKeyService` (gating `HasRepository` on `repoManager ? scmRepositories.length > 0 : ...`), check `contextMenu.file` identity (not `selectedPaths`) when closing stale single-file menus, gate forge-specific path stripping (`/a/`) and global host overrides by forge applicability, and use `::remote_bookmarks()` + deterministic single-parent queries alongside `mode=uploaded` / `revision=none` / deleted `side=right` checks in revision resolution.
-   **Lexical Fast-Path Symlink Fallback & Monotonic Revalidation Guards**: When checking tracked/containment status across workspace entries, query lexical workspace-relative paths first (zero `realpath` calls for normal files/tracked symlinks) and run `resolvePathAgainstRealRootAsync` only on misses; guard overlapping fire-and-forget revalidations with a dedicated monotonic revalidation counter alongside identity-guarded `.then`/`.catch` map cleanup.
-   **Platform-Gated Path Helpers Over Unconditional `pathe` / Backslash Normalization (`Anti-Pattern`)**: Because `\` is valid inside POSIX filenames while `pathe` and `.replace(/\\/g, '/')` unconditionally convert `\` to `/`, use platform-aware helpers in `src/core/path-utils.ts` (handling UNC `//server/share` roots cleanly) and `runtime.GOOS == "windows"` in Go, threading `HostPlatform` into browser components where `process.platform` is `undefined`.
-   **Boundary-Checked URI Prefixes & Exact Fileset Restoration**: Prefix-based workspace/URI mappers (`createRevisionUri`, `getWorkspaceRelativePath`) must normalize `..` segments, gate case-insensitive matching on `win32`/`darwin`, and enforce a separator boundary after the root, while single-file commands (`restore`, `hasFileAtRevision`) must pass `'--'` plus `root-file:"..."` exact filesets rather than prefix globs.
-   **Unwatch Config Handles & Normalize Sandbox Root Removal**: Unwatch `configStore` handles before `os.RemoveAll`, and normalize Windows casing (`strings.ToLower` on `runtime.GOOS == "windows"`) plus nearest-ancestor symlink resolution in `SandboxManager.RemoveAllowedRoot` so post-delete cleanup removes canonical and lexical entries alike.
-   **Resolve Intermediate Symlinks Unconditionally in Sandbox Containment (Anti-Pattern: Leaf-Only `os.Lstat` Checks)**: Gating `filepath.EvalSymlinks` on `fi.Mode()&os.ModeSymlink != 0` misses symlinks in intermediate path segments (`<allowedRoot>/symlink/realSubdir`); resolve symlinks unconditionally on existing paths (and on the nearest existing ancestor for non-existent paths) before checking root containment.
-   **Keep Go Daemon & Node Host Capability Guards Symmetric**: Whenever a host capability (`HostForgeClient`, path sandboxing, config precedence) is implemented in both the Go server and `NodeHostSystem`, keep method allowlists, stdout/response size bounds, `PATH` binary resolution (for mtime recycling), and explicit empty-string config overrides symmetric across both implementations; serialize RPC payloads before registering in pending maps so encoding errors fail fast without tearing down a healthy warm daemon.
-   **Drain `StderrPipe` Before `cmd.Wait()` and Pending Waiters Before `close(done)` in Go Subprocess Daemons**: Never call `cmd.Wait()` concurrently with a `StderrPipe` reader (`<-stderrDone` first), never return from a stdout read loop on a non-EOF error (e.g. oversized line) without closing `stdin`/killing the child first, and always deliver failure errors to all pending waiters *before* closing `done` so crash stderr diagnostics are never lost to a select race.
-   **Epoch-Guard & Atomically Publish Multi-Pass Async Status Caches**: Capture a monotonic invalidation epoch before `await`ing forge RPCs and stage Pass-1/Pass-2 enrichment (`resolveLocalUploadedDetails` / `verifyLocalContentSync`) in a local overlay before publishing atomically after re-checking the epoch, so UI readers never observe half-populated entries and concurrent invalidations/workspace switches are never clobbered.
-   **Guard Reconnecting Client Map Evictions by Pointer Identity & Drain Post-`Listen` Loops Against `ctx.Done()`**: When clients reuse stable IDs across reconnects (`s.sseClients`), close any replaced prior client on insert and check `if s.sseClients[clientID] == client` before deleting in `defer` so exiting stale handlers never evict live sessions; start periodic server loops in `Listen()` under `s.mu` after `net.Listen` binds (`bgWg.Add(1)` after `!s.closed`) and bound `bgWg.Wait()` against `ctx.Done()` in `Close(ctx)`.
-   **Scope Multi-Host Forge Auth via `authScopeId` & Snapshot Host/Repo State Across Async Boundaries**: Separate provider identity (`id`) from per-host credential/skip-preference scope (`authScopeId = "${id}:${hostKey}"`, `secretTokenKey = "${prefix}:${hostKey}"`, tracked in `trackedSecretKeys`), snapshot `{ owner, repo, host }` across `await` and into detached callbacks (`promptForPat`), guard `process.env` reads in `src/core/`, and normalize SSH host aliases (`ssh.<tenant>.ghe.com`) on both `gitWebUrl` and fallback remote parsers.

### 4. Testing & Visual Verification Quality

-   **Never Mock `JjService`**: Always use a real `TestRepo` and a real
    `JjService` instance in unit and integration tests.
-   **No Arbitrary Sleeps in Playwright Specs**: Use web-first Playwright
    assertions (`await expect(locator).toBeVisible()`,
    `await expect(locator).toHaveCount(0)`) instead of
    `page.waitForTimeout(...)`.
-   **Deterministic Frame Capture**: Avoid wall-clock CSS transitions on virtual
    cursor overlays during frame-by-frame screenshot recording
    (`recordInteractionFlow`) so `page.screenshot()` captures exact
    deterministic states on every frame.
-   **Domain-Neutral Test Fixtures**: Use self-contained, generic code fixtures
    in tests (never project-external codenames or unrelated proprietary
    symbols).
-   **No Hardcoded Absolute Paths in Tests**: Never hardcode developer home
    paths or personal directories in test specs or fixtures; always import and
    use `ARTIFACT_DIR` from `./standalone-fixture` (or
    `process.env.SCREENSHOT_OUT_DIR`).
-   **Visual Artifact Freshness**: Whenever styling or theme variables change,
    re-capture all screenshots, GIFs, and MP4s and visually inspect them (both
    dark and light themes) before finishing.
-   **Await Process Exit Before Deleting Temp Directories (Anti-Pattern)**: Never gate teardown cleanup on `proc.killed` (Node sets it synchronously when sending a signal, before the child exits); check `proc.exitCode !== null || proc.signalCode !== null` and await `'exit'`.
-   **No Non-Idempotent Actions in `.toPass()` Retries (Anti-Pattern)**: Never put additive actions like `pressSequentially` inside a `.toPass()` retry loop; retry only idempotent state/focus checks.
-   **Isolate Binaries for Self-Mutating E2E Tests**: When testing self-updating or binary-mutating daemon workflows in Playwright E2E specs (`StandaloneServer`), always set `copyBinaryToTemp: true` so the test spawns, overwrites, and reloads an isolated binary copy rather than mutating the shared `dist/bin/jj-view` workspace binary.
-   **Disable Live Watchers & Drain Constructor Refreshes in Repository Unit Tests**: Inject a no-op `HostWatcher` via `NodeHostSystem`, `await repo.watcher.dispose()`, and `await repo.activeRefresh` after constructing `JjRepository`/`VsCodeScmProvider` so live `@parcel/watcher` events, 5s `Poller` ticks, and constructor-kicked refreshes never coalesce with test assertions.
-   **Isolate Subprocess Env Vars & Fake Timers in Watcher/Daemon Tests**: Strip ambient `JJ_VIEW_*`, `ANTIGRAVITY_*`, and proxy env vars (with isolated `HOME`/`USERPROFILE` and `--user-data-dir`) when spawning daemon binaries in Go tests, and test deferred timer logic under `vi.useFakeTimers()` (`vi.advanceTimersByTimeAsync`) rather than real wall-clock waits.
-   **Pin `host.system.platform` in `FakeHostEnvironment` Unit Tests**: Explicitly set `host.system = { ...host.system, platform: 'linux' }` when unit-testing POSIX-specific host logic (such as `.citc` discovery) so `windows-latest` CI runners do not inherit `process.platform === 'win32'` and fail or pass vacuously.
-   **Never Compare `fs.realpathSync(uri.fsPath) === fs.realpathSync(rawPath)` Directly (Anti-Pattern)**: On Windows, `Uri.file(...).fsPath` lowercases the drive letter (`c:\...`) while `os.tmpdir()`/`ScopedTestRepo` returns uppercase (`C:\...`), and Node's JS `fs.realpathSync` preserves input drive-letter case (`'c:\...' !== 'C:\...'`). Always use `.toBeSameFsPath(...)` / `expect.toBeSameFsPath(...)` or `fs.realpathSync.native` + lowercase normalization on `win32` inside mock predicates.
-   **Dispose `TestRepo` and Clear Web Notifications in `afterEach`/`finally`**: Call `await repo.dispose()` (and `hostEnvironment?.notifications.clearAll(); hostEnvironment?.dispose()` for `WebHostEnvironment`) in `afterEach`/`finally`—entering `try` immediately after `new TestRepo()` before `init()`/`buildGraph()`—so temp repos, `~/.config/jj/repos/*` entries, and 5s/8s notification timers never leak on setup errors or across tests.
-   **Verify `QuickInput` Custom-Value Flows Through `QuickInputService` (Anti-Pattern: Spy-Only `showQuickPick` Mocks)**: Never rely solely on mocking `ui.showQuickPick` to `undefined` when testing prompt-based commands; drive `QuickInputService` (`accept(...)`) directly so `pickItems` wrapping/unwrapping and `acceptCustomValue` contracts are exercised end-to-end.
-   **Attach Node Error Codes via `Object.assign` in Tests**: Prefer `Object.assign(new Error(...), { code: 'ENOENT' })` over `as Error & { code: string }` type assertions when constructing synthetic filesystem/process errors in tests.
-   **Subclass `NodeHostProcess` Instead of Object-Spreading & Delete Restored `undefined` Env Vars**: When stubbing single host commands in tests, subclass `NodeHostProcess` (avoiding `{ ...baseSystem.process }`, which drops prototype methods like `execFileInScratchDir`); when restoring `process.env.KEY` in `afterEach`, `delete process.env.KEY` if the saved original value was `undefined` instead of assigning `"undefined"`.
-   **Never Inspect `@pierre/diffs` Shadow DOM via One-Shot `locator.evaluate` (Anti-Pattern)**: Async Shiki worker highlights and `Editor.edit()` trigger `FileDiff.rerender()`, detaching separator/line nodes between `ElementHandle` resolution and evaluation (`el.getRootNode()` then returns the detached subtree instead of `ShadowRoot`); query live `diffs-container` `shadowRoot` state inside `page.evaluate()` wrapped in `expect(...).toPass()`.
-   **Use Reactive Polling Instead of Fixed `setTimeout` Sleeps in Component Tests**: Drive `happy-dom` Svelte component assertions with `expect.poll(...)` or `flushSync()` (and deferred promise latches inside `NodeHostProcess` subclasses for in-flight state checks) rather than fixed `setTimeout` sleep helpers.
-   **Run `svelte-check` and Assert Zero `pageerror` Events for Touched `.svelte` Components (Anti-Pattern: Relying Only on `tsc --noEmit` & SSR Tests)**: `tsc --noEmit` ignores `.svelte` `<script>` blocks and `svelte/server` SSR tests do not execute `$effect()` blocks or client mount listeners; verify modified Svelte components with `pnpm exec svelte-check --tsconfig web/tsconfig.json` and assert zero `pageerror` events in Playwright E2E tests.
-   **Isolate Temp-Dir Leak Tests With `ScopedTempDir` + `NodeHostFs(tempDir)` & Guard `expect.poll` File Reads Against `ENOENT`**: Never scan shared `os.tmpdir()` in Vitest leak checks; inject an isolated `ScopedTempDir` via `NodeHostFs(scratchRoot.path)` and assert non-vacuous `mkdtemp` placement with `.toBeSameFsPath`, and use `TestRepo.readFileIfExists` (backed by `isNodeErrorWithCode(err, 'ENOENT')`) inside Playwright `expect.poll` so transient unlink+rename windows retry cleanly instead of aborting.
-   **Restore Shared Worker Viewport/Pane/Theme State & Walk Dynamic Ancestors in Scroll E2E Tests**: In worker-scoped VS Code E2E tests (`vscodeWorker`), save and restore `page.viewportSize()`, collapsed workbench panes, and `workbench.colorTheme` inside `try / finally`, verify light-theme invariants unconditionally in CI without ad-hoc recording flags, and check scroll containment across all dynamically walked DOM ancestors (including `SplitPane` wrappers) rather than a static selector subset.
-   **Escape OS Paths in Playwright CSS Attribute Selectors**: Escape `\` and `"` before interpolating `path.join(...)` / `fsPath` strings into CSS attribute selectors (`[aria-label="..."]`) so Windows backslashes are not parsed as CSS escape sequences.
-   **Keep All Custom-Scheme URI Builders Aligned on Full Repository Paths**: Whenever constructing `jj-view://` or `jj-edit://` diff/editor URIs (`leftUri`, `rightUri`, `createRevisionUri`, `createUploadedFileUri`, and `ScmModel.getOriginalResourceUri` for QuickDiff), build `.path` via `createRepoFileUri` so `leftUri.path === rightUri.path` against `file://` URIs and VS Code's `MultiDiffEditor` never misclassifies modified files as renamed; however, non-working-copy SCM `SourceControlResourceState.resourceUri` MUST keep a repo-relative `.path` (tagged with `relative=1` alongside `root` in the fragment so `getFsPathFromUri` never misidentifies leading repo segments under short roots like `/app` or `/src` and `resourceUri` never collides with `rightUri` in `decorationMap`) so VS Code's SCM `ResourceTree` and `resourceLabelFormatters` never display full filesystem paths for ancestor revisions (registering both `state.resourceUri` and `state.rightUri` in `VsCodeScmProvider` decorations). Pass explicit `oldLabel`/`status` metadata for genuine renames, and guard `JjDecorationModel.getWorkspaceRelativePath` against mismatched embedded `root` params or escaping relative paths.
-   **Never Override Explicit `fileStatus` With Empty-Content Diff Heuristics**: In `@pierre/diffs` viewers (`PierreMultiDiffViewer`), only fall back to content-based `added`/`deleted` inference when `file.fileStatus` is omitted; overriding `'renamed'`, `'copied'`, or `'modified'` passes `null` to `parseDiffFromFile` and strips `prevName` or mislabels files on empty↔non-empty transitions.
-   **Pass `undefined` for Absent Sides in `vscode.changes` & Register Only Deleted `leftUri` Decorations**: Map `'added'` to `[rightUri, undefined, rightUri]` and `'deleted'` to `[leftUri, leftUri, undefined]` in `VsCodeHostNavigation.openMultiDiff` so VS Code derives A/D headers natively, and register `state.leftUri` in `VsCodeScmProvider`'s `decorationMap` only for `'deleted'` entries (matching conflicting paths with `conflicted: true`).
-   **Never Toggle Persistent VS Code Panes From One-Shot `.count() === 0` Checks (Anti-Pattern)**: Inspect the pane container's actual computed visibility/width (not lazy child item counts) before calling a `StorageScope.APPLICATION` toggle command like `multiDiffEditor.toggleFileList`, and flip restore flags only *after* the toggle resolves.
-   **Make Direct-URI Decoration Tests Discriminating (Anti-Pattern: Fallback-Masked Assertions)**: Because `JjDecorationModel.getScmStatusDecoration` falls back to relative-path status before checking `jj-view`/`jj-edit` schemes, unit tests verifying direct `decorationMap` entries (`state.leftUri`) must assert map membership directly or include a colliding working-copy status on the same path.
-   **Use Raw Cache Keys in Cache-Hygiene Tests & Avoid Tautological Assertions (Anti-Pattern)**: Pass raw `commit_id` keys (asserting `hasCachedLogEntry(commitId) === true`) when testing `_stripChangesForCache` instead of revset wrappers like `commit_id("...")` that miss the cache; never assert `expect(actual).toBe(derivedFromOutput)` or `.some(...) === false` without asserting the expected boolean and positive element counts.
-   **Key DAG Ancestor Queries by `commit_id` With Synchronous Promise Memoization**: Build `visibleByCommitId` maps (`commit_id -> change_id`) and memoize per-parent revset promises synchronously before `await` so divergent/hidden siblings never collide and shared missing ancestors spawn once; assign synthetic elision rows collision-free `(sourceCommitId, targetId)` keys for Svelte `{#each}` loops.
-   **Preserve Custom-Scheme UNC Authorities and POSIX Backslashes Against `vscode-uri` Normalization**: `vscode-uri`'s `uri.fsPath` getter drops `//${uri.authority}` for non-`file` schemes (`jj-view://`, `jj-edit://`), and `Uri.file(...)` unconditionally converts `\` to `/` when running on Windows; reconstruct UNC `authority` for `isJjScheme(uri)` in `getUriFsPathForPlatform`, gate `Uri.file(...)` behind `isWindowsPlatform(platform)`, and resolve URIs via `getPathForUri` rather than raw `.fsPath`.
-   **Avoid Consecutive Optional `string`-Compatible Positional Parameters**: Prefer an options object (`{ fragment?: string; platform?: HostPlatform | string }`) over adjacent optional string arguments (`createRepoFileUri`); omitting a middle argument silently shifts `platform` into `fragment` without a TypeScript error.
-   **Template-Driven `jj` Queries & Separate `stdout`/Config Isolation in Tests**: Query `jj` in test helpers using `--ignore-working-copy --color never -T 'json(...) ++ "\n"'` returning typed values instead of parsing human-readable stdout, and in Go CLI test helpers capture `Stdout`/`Stderr` separately with `JJ_CONFIG=` isolated rather than feeding `CombinedOutput()` to `json.Unmarshal`.
-   **Never `go <nonBlockingLauncher>()` Right Before `main()` Exit**: Call non-blocking `cmd.Start()` launchers (such as `openBrowser`) synchronously on CLI exit paths so `main()` cannot terminate before the spawn runs.
-   **Reorder Subcommand Flags Before Positional Args (`reorderFlagsFirst`)**: In Go `flag.FlagSet` subcommands that accept both flags and a positional path, call `reorderFlagsFirst(fs, args)` before `fs.Parse(...)` so trailing flags after a positional path are parsed properly.
-   **Never Use `cmd /c start` for Multi-Parameter URLs on Windows (Anti-Pattern)**: `cmd.exe` splits `&` query separators into shell commands and expands `%VAR%`; launch browser URLs on Windows with `rundll32 url.dll,FileProtocolHandler <url>` instead.
-   **Await `'close'` (Not `'exit'`) When Capturing Child Process Stdio in Node Tests**: `ChildProcess` `'exit'` can fire before `stdout`/`stderr` pipes flush; always resolve CLI capture helpers on `'close'` so printed output checks cannot truncate.
-   **Defer Shared-Directory Side Effects Until After `Listen()` Binds**: Never spawn background writes to shared per-user temp directories (e.g., `EnsureScriptsExtracted`) or index warmers in `NewServer()` before `Listen()` binds, so an `EADDRINUSE` short-circuit cannot race with or truncate a live daemon's files.
-   **Audit `jj diff` & Run `gofmt` After Architecture Pivots**: After reverting or replacing a prototype approach, inspect `jj diff` across all modified files and run `gofmt` so stray blank-line diffs, formatting churn, and dead helper paths do not linger in the final commit.
-   **Don't Rely Solely on Mutable Host Caches for RPC Eligibility Guards**: When a webview RPC handler enforces an eligibility guard (such as blocking `root()`), do not fall through on a miss in `this._commits`; fall back to a bounded `jj.getLog({ revision, limit: 1, omitChanges: true })` lookup guarded across `await` by disposal and repository identity/version checks.
-   **Keep Protocol Sentinels & Codicon Prefixes Outside `t(...)`**: Never wrap machine-parsed line prefixes (e.g. `'JJ: '`) or UI codicon tokens (`$(sign-in)`, `$(key)`, `$(trash)`) inside translatable strings; prepend them at the callsite and strip any self-referential app prefixes (`JJ View: `) via a single manifest resolver.
-   **No Vacuous Conditional E2E Assertions or Stale-DOM Theme Polls (Anti-Pattern)**: Never wrap primary Playwright assertions in `if (metric > 0)` or `if (cols.length === 2)` guards that silently pass when an element fails to render, and after runtime theme switches poll a theme-specific Shadow DOM / computed-style signal before asserting or taking screenshots.
-   **Give Node Helper Scripts in Cross-Platform Go Tests a `.js`/`.mjs` Extension**: Never write extensionless `#!/usr/bin/env node` fake daemon/CLI scripts in Go tests when Windows fallback execution dispatches on `.js`/`.mjs`/`.cjs` suffixes.
-   **Guard Reactive Configuration Listeners Against Reload Churn**: In standalone hosts, track the last applied configuration value inside `onDidChangeConfiguration` so `config.reload()` calls on workspace focus changes neither overwrite explicit `?lang=` overrides nor trigger redundant full-model refreshes.
-   **Order `t.Cleanup` Mock Teardown Before `startServerWithConfig` & Join Continuous SSE Test Readers**: Never pair `defer mock.Close()` with `t.Cleanup(srv.Close)` (Go runs `defer` before `t.Cleanup`) and never call `defer resp.Body.Close()` concurrently with a continuous SSE reader goroutine; register `t.Cleanup(mock.Close)` *before* `startServerWithConfig`, attach a cancellable request context to the SSE client, guard channel sends on `<-ctx.Done()`, and cancel + join `<-readerDone` before closing `resp.Body`.
-   **Keep Outer Fallback Watchdogs Longer Than Inner Kill Headroom & Join Go Escalation Goroutines**: Derive outer timeout watchdogs from the shared remote kill-headroom constant (`FALLBACK_TIMEOUT_GRACE_MS = REMOTE_KILL_HEADROOM_MS + margin`), join Go cancel-escalation goroutines with `sync.WaitGroup.Wait()` before `ExecFile` returns, and keep Node `SIGTERM -> SIGKILL` escalation armed across leader `'exit'` until `'close'` while guarding `appendChunk` with `if (settled) return;` and detaching/destroying pipes in `cleanup()`.
-   **Use Structured `timedOut` Flags Across RPC Boundaries & POSIX `syscall.Kill(pid, 0)` Liveness Checks**: Carry explicit `timedOut: boolean` fields on `ProcessExitError` and JSON-RPC responses instead of matching stderr prefixes + exit code `124`, pass a bounded `timeout` to Windows `taskkill` in both Node and Go (with `HideWindow: true`), and check POSIX process liveness with `syscall.Kill(pid, 0)` (`ESRCH`) rather than Linux-only `/proc/<pid>`.
-   **Validate Intermediate Symlinks & Keep Helper Sentinels Outside Copied Trees**: In file-writing helpers (`batch-edit`), canonicalize the target root with `EvalSymlinks` and reject symlinks/reparse points in every existing parent component before `MkdirAll`/`OpenFile`; on Windows symlink-copy fallbacks, write link target text rather than copying external targets; remove/store completion sentinels outside copied trees so tracked `.complete` files cannot mask failures.
-   **Use Single-Pass Multi-Token Replacement & Stage Concurrent Binary Builds Atomically**: Substitute multi-token templates (`{{scratchDir}}`, `{{helperExecutable}}`, `{{helperArgsToml}}`) in one pass (`strings.NewReplacer` or single regex `.replace`) so earlier values are never re-expanded; stage cross-compiled helper binaries in a temp file/dir and rename atomically (never wiping `dist/helper` upfront), serialize shared build prerequisites outside `npm-run-all -p`, and use explicit OS/arch maps rather than silent `linux`/`amd64` fallback ternaries.
-   **Never Dereference `info.Mode()` on Non-Nil `os.Stat` Error in Go Tests (Anti-Pattern)**: Split `if info, err := os.Stat(...); err != nil { ... } else if info.Mode()...` so a missing file fails cleanly instead of panicking on a nil `FileInfo`.
-   **Use `toFsComparisonKey` for All Scoped `repoRoot` and File-Path Map Keys**: Never compare `repo.rootUri.fsPath !== options.repoRoot` directly (Windows lowercases `Uri.file().fsPath` drive letters while `os.tmpdir()`/`TestRepo.path` keep uppercase); always normalize via `toFsComparisonKey(path, platform)` from `src/core/path-utils.ts`.
-   **Guard Post-`await` Svelte Save Handlers With `isDestroyed` and Close Tabs Only on Matching `editVersion`**: Track `isDestroyed` in `onDestroy` before calling `onDirtyChange(false)` / `scheduleAutoSave()` after `await onSave(...)` so A→B→A tab switches never let an unmounted instance clear a live tab's dirty flag, and compare `editVersion` before closing tabs in `handleCompleteMerge`.
-   **Omit Truncated Streams on Go `maxBuffer` Overflow & Guard `seconds * 1000` Against 32-Bit `setTimeout` Overflow**: Return `ExitCode: 1` with empty `Stdout`/`Stderr` on `limitedBuffer` overflow so callers surface the error message rather than 100 MiB of raw stdout, and check `Number.isFinite(ms) && ms > 0 && ms <= 2_147_483_647` when converting timeout settings to milliseconds.
-   **Call `runInternal(..., { isMutation: true })` Inside `runMutation(...)` & Always Invalidate + Epoch-Guard After Snapshotting Reads**: Avoid deadlocking `_mutationMutex` in compound mutations by calling `runInternal` inside `runMutation`, always call `clearCache()` in `finally` after a snapshotting read (never gating solely on `opHeadsBefore !== opHeadsAfter`, which misses prior advances), and epoch-guard async `_diffContentCache` writes.
-   **Release Single-Flight Guards Before `await showJjError(...)` (Anti-Pattern)**: Because VS Code error toasts stay pending until dismissed, put `try { ... } finally { guard.delete(key); }` *inside* the outer `try / catch` so failed operations can be retried immediately.
-   **Never Compare `u.fsPath === rawPath` in Tests & Separate Concurrent Partial-Squash Lines >= 7 Apart**: `Uri.file().fsPath` lowercases Windows drive letters while `path.join` keeps uppercase (use `toFsComparisonKey` or `.toBeSameFsPath`), and placing concurrently squashed hunks within `-U3` context masks stale `_diffContentCache` reads inside `PatchHelper.applySelectedLines`.
-   **Ownership-Tag Shared Temp Metadata & Use `toFsComparisonKey`/`pathJoin` Over Unconditional `pathe` Lowercasing**: Tag shared temp metadata with `workspaceRoot` so foreign repos never unlink/close another repo's files/tabs, and thread `platform` with `toFsComparisonKey`/`pathJoin` rather than `pathe.normalize(...).toLowerCase()`.
-   **Never Rely on Heuristic `-n` Limits or Depth-Capped Logs Alone for Client-Side DAG BFS or Multi-Hop Reachability**: `jj log -n` emits reverse topological order (not BFS distance order), so add an on-demand `fetchMissingEntries` fallback for truncated siblings and boundary single-parent capability checks, and upper-clamp numeric config values serialized via `.toString()` to `-n` flags.
-   **Test Multi-Repo `ScmPane` With `repositories.length >= 2` & Keyed `{#each}` Safety in Client Mode (Anti-Pattern)**: `isMultiRepo` requires `> 1` entries, and Svelte 5's `svelte/server` `render()` drops `{#each}` keys completely; verify duplicate-key safety via `mount()` (`happy-dom`) or Playwright E2E asserting zero `pageerror` events.
-   **Separate Dual Cache Epochs (`_cacheEpoch` vs `_immutableCacheEpoch`) & Guard `AsyncCache.onEvict` Sibling Deletes**: Retain only full 40/64-hex `commit_id`/blob-SHA caches across automatic `clearCache()` (skipping caching on transient error-swallowing fallbacks), clear TTL-memoized config caches in every manual refresh entrypoint (not just `JjRepository.refresh`), and guard sibling memory-cache deletes inside `AsyncCache.onEvict(value, key)` with `peek(key) === undefined` so orphaned invalidated fetches never wipe live replacements.
-   **Never Equate a `cacheEpoch` Delta With External `op_heads` Freshness or Use Unanchored Prefix Matching on `present(...)` Unions**: `jj.cacheEpoch !== lastCacheEpoch` fails on cold starts (`-1`), early-return runs, and `op1 → clear(op2) → external(op3)` sequences; trust cached metadata only when `op_heads` did not change, and anchor batched revset validity checks to disjoint strictly lowercase ID patterns (`commit_id` hex vs `change_id` `[k-z]`).
-   **Update Single-Repo and Multi-Repo Host Paths Symmetrically for Stateful Helpers**: Once a helper (`DiffTabCleaner`) caches per-`JjService` signatures/generations, key multi-repo maps via `toFsComparisonKey` + verify `repo` object identity, and recreate the single-repo instance inside `onDidChangeRepository`.
-   **Op-Head Guard Mutable `getLog` Metadata Caches & Keep Internal Disposal Errors Untranslated**: Verify `op_heads` (captured *before* spawning `jj log`) on `_logEntryCache` lookups/stores so external `jj` commands never return stale `@`/`change_id` metadata before watcher-triggered `clearCache()`, and throw plain untranslated errors (e.g., `new Error('JjService is disposed')`) for internal disposal guards so `l10n-integrity.test.ts` stays clean across all locale bundles.
-   **Escape `|` in Markdown Table Cells & Wrap Multi-Line Revsets With Newlines**: Escape `|` as `\|` in `README.md` settings tables (keeping plain-text `package.nls*.json` unescaped) so GFM parsers do not split rows, and wrap interpolated user/config revsets in `(\n${revset}\n)` alongside strict `mutableCommit === false` / `isCommitMutable` guards so trailing comments or stale `jj-edit://` tabs never break parsing or expose mutating actions on immutable commits.
-   **Never Use Short `setTimeout` Sleeps for Negative Async-Refresh Assertions (Anti-Pattern)**: Checking `expect(snapshots).toHaveLength(...)` after `setTimeout(25)` can vacuously pass when real `jj` subprocesses take longer than 25ms; spy synchronously on the model's update entrypoint (`updateSnapshot`) and disable live watchers / drain `activeRefresh` on every secondary `TestRepo` registered mid-test.
-   **Exact Working-Copy Matching & Post-`await` Re-Checks in Virtual FS `readFile` (Anti-Pattern: `isWorkingCopyRevision`)**: Never route virtual-FS reads to live disk via broad prefix/suffix matching (`isWorkingCopyRevision`), which matches bookmarks (`work`, `trunk`), revsets (`<wcChangeId>-`), and hidden/divergent siblings sharing a base `change_id`; match exact `commit_id` / `change_id` (and re-anchor `leftUri` to `change_id` when upgrading a `commit_id`-addressed WC diff to `file://`), and re-check `_isDisposed` and pending write buffers after every `await` in `readFile`.
-   **Case-Fold Slow-Path Exclusions & Attribute Dual-Side Reload Errors**: When a lexical fast path uses `toFsComparisonKey`, apply matching platform-gated lowercasing (`win32`/`darwin`) to symlink-resolved relative paths before checking `.jj/`; in `Promise.allSettled([left, right])` reloads, skip `console.error` on superseded generations, close tabs only when the `right` side hits `ENOENT`, clean up per-tab generation maps on preview eviction, and never conflate explicit `{ repo: undefined }` with omitted `repo` in multi-repo `refresh(options)` APIs.
-   **Keep `query` Exclusive Over `fragment` & Clear `query: ''` for Notebook-Safe URIs**: When host editor APIs (like VS Code Notebook `CellUri`) overwrite `uri.fragment`, route extension metadata to `uri.query` with `fragment: ''` (and pass `forceQuery` across both sides of `.txt` ↔ `.ipynb` renames), return `new URLSearchParams(queryStr)` without concatenating `fragmentStr` when `queryStr` is non-empty so injected fragment keys cannot hijack parameters, and clear `query: ''` in `.with({ scheme, fragment })` conversions (e.g., `openMergeEditor`).
-   **Ignore `vscode-notebook-cell://` in Active-Editor Payload Resolution & Share Guarded `TabInput*` Helpers**: Centralize `isTabInput*` / `isDiffTabInput` and `getNonCellActiveTextEditorUri` in `src/vscode/payloads/payload-helpers.ts` so payload creators (`toggle-diff-editable`, `remote-file-url`) fall back to `activeTab` / `activeNotebookEditor` instead of virtual notebook cell documents; expose readonly VS Code test properties (like `activeNotebookEditor`) via getter + `setActiveNotebookEditor` helper in `vscode-mock.ts`.
-   **Clear Cached Pointer Coordinates on Bounds-Exit & Pair Positive/Negative Style Assertions**: When lifted hover state syncs via rAF-coalesced `elementFromPoint`, clear both the hovered ID (`commit_id`) and cached pointer coordinates when `!withinVisibleContent` (canceling pending rAF on exit/blur/hidden/drag-start and re-syncing on drag-end), and assert computed styles against active theme tokens (`var(--vscode-...)` probe) instead of one-sided `rgba(0, 0, 0, 0)` or `htmlBg === bodyBg` checks.
-   **Restore Patched DOM Globals via Property Descriptors & Test `ResizeObserver` Directly**: Capture `Object.getOwnPropertyDescriptor(target, key)` and `Reflect.deleteProperty` in `finally` when the original own descriptor was absent (never unconditional `Object.defineProperty` with `{ value: orig }`), and invoke `ResizeObserver` callbacks directly in component tests rather than substituting `scroll` events.
-   **Keep Capture-vs-Bubble Shortcut Guards Aligned & Swallow `e.repeat` After `stopImmediatePropagation`**: When a shared component intercepts a close chord (`Cmd+W`) in capture phase with `defaultPrevented`, `isComposing`, and exclusive-modifier guards, enforce the same guards in the standalone host shell's bubble-phase handler (`web/src/App.svelte`); call `e.preventDefault()` and `e.stopImmediatePropagation()` before returning early on `e.repeat`.
-   **Scope Per-Panel `tabGroups.close` Fallbacks, Dispose Pending Controllers & Reset `*Once` Mock Queues**: In custom editor close handlers, match active `panelGroup` -> `panel.active && activeTabGroup.activeTab` -> inactive `panelGroup` -> cross-group scan only when panel count <= 1; order `closeDisposable` before `messengerDisposable`, dispose microtask-pending controllers tracked in side-car ownership maps inside `provider.dispose()`, and call `mockReset()` (not just `vi.clearAllMocks()`) in `finally` for shared mocks using `*Once`.
-   **Default Test Hosts to No-Op Watchers & Clear/Unref Teardown Watchdogs**: Default `FakeHostEnvironment` to `NOOP_HOST_WATCHER` (opting real watcher suites into `new NodeHostSystem()` explicitly), and always `unref?.()`, `clearTimeout` in `finally`, and attach a trailing `.catch(() => {})` on the losing branch when racing `unsubscribe()` against a fallback `setTimeout`.
-   **Verify Tracked Paths Before Lock-Held Go Watcher I/O & Keep Post-Drop E2E Assertions Outside `.toPass()`**: Check that `changedPath` matches a tracked entry before calling `os.ReadFile`/JSON parsing under `s.mu.Lock()` in Go `fsnotify` handlers; in Playwright `dragAndDrop`, assert `overlay.toBeHidden()` *after* `.toPass()` exits (never re-firing `mouse.up()`) and move off drop targets before releasing in abort `finally` cleanup.

--------------------------------------------------------------------------------

## Continuous Self-Improvement Directive (Positive & Negative Patterns)

This skill is a **living document** for the `jj-view` codebase. After every code
review cycle (whether conducted by review subagents or triggered by user
feedback):

1.  **Evaluate Newly Discovered Patterns for Codebase-Wide Generalizability**:
    -   Ask: *"Does this bug class, anti-pattern, or clean solution apply across
        the `jj-view` codebase beyond the single file just edited?"*
    -   **Negative Patterns (Anti-Patterns & Defect Classes)**: When a review
        catches a generalizable trap in `jj-view` (e.g., hardcoded/borrowed
        colors bypassing `var(--vscode-...)`, polymorphic union parameters,
        Shadow DOM vs. light DOM mismatches, virtualizer DOM recycling leaks,
        string/comment order-of-operations bugs, or flaky E2E patterns), add a
        concise rule and counter-example to the rubric above.
    -   **Positive Patterns (Exemplars & Idioms)**: When a review identifies a
        clean architectural pattern worth standardizing across `jj-view` (e.g.,
        `color-mix(in srgb, var(--vscode-...) ..., ...)` for theme-adaptive
        surfaces, structural event interfaces that avoid union types,
        optimistic + async renderer `Math.max` state reconciliation, or
        `recordInteractionFlow` for 24fps E2E captures), codify it in the rubric
        above so future features adopt it from the start.
2.  **Update `.agents/skills/code-review/SKILL.md` Before Closing the Task**:
    -   Whenever 1 or more generalizable `jj-view` patterns (positive or
        negative) are identified during a review cycle, edit
        `.agents/skills/code-review/SKILL.md` (and `GEMINI.md` if it establishes
        a top-level repo invariant) to record the pattern as part of completing
        the review. Only add patterns that generalize across multiple components,
        services, or test suites. Never add feature-specific CSS geometry,
        parser algorithm details, or one-off bug post-mortems, and keep each
        entry to 1–2 concise lines.

--------------------------------------------------------------------------------

## Checklist

-   [ ] Were **2 independent review subagents** spawned for **each** commit in
    `main..@-`?
-   [ ] Are **100% of component and Shadow DOM styles** using
    `var(--vscode-...)` tokens (and `color-mix`) with **zero** hardcoded or
    borrowed hex/rgba colors?
-   [ ] Were both **dark and light `jj-view` themes** verified visually?
-   [ ] Are there **zero** `any` types, type suppressions, double casts
    (`as unknown as`), or omnibus union parameters?
-   [ ] Were all P0–P3 findings fixed and squashed into their target commits via
    the Bottom-Up JJ Squash Workflow (`jj new <rev>`, test,
    `jj squash --into <rev> -u`, leaving `@` empty)?
-   [ ] Were any newly discovered codebase-wide **positive or negative
    patterns** added to `.agents/skills/code-review/SKILL.md`?
