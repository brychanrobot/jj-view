# Changelog

## 4.2.0

### Features

#### Common

- **Commit Details**:
    - Add `Open File in Working Copy`, `Copy Path`, and `Copy Relative Path` actions to the file context menu, with workspace containment checks, support for filenames with leading or trailing spaces, and a non-blocking warning when a file is absent from the working copy (#424).
    - Add an accessible horizontal splitter between the message editor and changed-files list supporting pointer drag, `ArrowUp`/`ArrowDown` keyboard resizing, and double-click or `Home` reset (#424).
    - Support opening file diffs in a split editor beside Commit Details via Alt-click (or Alt+Enter/Space) or the new `jj-view.openCommitDiffBeside` setting (default `false`), reusing the split group as a focused preview tab (#729).
- **Commands**:
    - Add `New Change (No Edit)`, `New Change Before (No Edit)`, and `New Change After (No Edit)` (`jj-view.newNoEdit`, `jj-view.newBeforeNoEdit`, `jj-view.newAfterNoEdit`) to the Command Palette to create changes without moving `@` (#430).
- **Absorb**:
    - Show Jujutsu's absorb summary in a non-blocking information notification instead of a generic status bar message (#438).
- **SCM View**:
    - Add `jj-view.scm.ancestorsRevset` (default `""`) to configure which ancestor commits appear in the SCM view, supporting `"revsets.log"` or custom revsets with gap-tolerant labels, immutable read-only protection, and a fallback warning on invalid revsets (#733, #596).
    - Automatically reload SCM snapshots when `jj-view.maxMutableAncestors`, `jj-view.scm.ancestorsRevset`, or `jj-view.minChangeIdLength` change.
- **Configuration**:
    - Add `jj-view.operationUsername` (default `""`) to set `JJ_OP_USERNAME` on Jujutsu operations initiated by JJ View so they can be distinguished in `jj op log` (#664).
    - Add `jj-view.mutationTimeoutSeconds` (default `60`) to configure timeouts for mutating Jujutsu operations (#443).

### Fixes

#### Common

- **Log View**:
    - Fix graph edge paint order so higher-lane curves merging into lane 0 render behind lower-lane straight rails.
    - Render terminal elision rows for discontinuous branches by resolving nearest visible ancestors by exact `commit_id` instead of drawing edges into unrelated branches (#666).
    - Sync commit row hover state on scroll, resize, data updates, and drag end (keyed by `commit_id` for divergent copies), clear highlights when leaving the pane, match `html`/`body` root background to `var(--vscode-sideBar-background)`, and remove legacy CSS hover rules (#597).
    - Disable native text selection on draggable commit rows and bookmarks, clean up stale drag listeners on `pointerdown`, ignore secondary pointers, and harden drop cleanup.
- **SCM View**:
    - Traverse the mutable ancestor DAG past merge commits (with on-demand recovery for wide merges) while keeping single-parent squash checks accurate and enabling ancestor squashing across DAG reachability (#668).
- **Partial Squash**:
    - Serialize `squashSelectionIntoParent` inside the mutation mutex, snapshot the working copy before computing diffs when targeting `@`, flush dirty editors before hunk or selection squashes, and epoch-guard diff content caching (#398).
- **Squash Message (`SQUASH_MSG`)**:
    - Write `SQUASH_META.json` with workspace ownership before opening `SQUASH_MSG`, validate ownership across multiple repositories with platform-aware path handling, and show non-blocking completion/abort notifications (#398).
- **Discard Change**:
    - Prevent concurrent duplicate discard invocations for the same file while releasing the guard immediately on error so failed discards can be retried (#398).
- **Editable Diffs**:
    - Preserve binary/non-UTF-8 content during editable diff writes by routing `Uint8Array` buffers through a binary-safe write path (#443).
    - Track per-URI stat metadata, write sequences, and self-written commit IDs in `JjEditFsService` to prevent spurious reloads, stale-write races, and Windows drive-letter casing mismatches (#443).
- **Working-Copy Diffs**:
    - Route `JjEditFsService` reads to live disk when addressed by exact working-copy `commit_id` or `change_id`, restore live `file://` URIs when enabling editing on read-only working-copy diffs, and normalize save-event filtering with symlink and case-insensitive `.jj/` handling (#575).
- **Commit Details**:
    - Intercept macOS `Cmd+W` in capture phase (ignoring repeats, IME composition, and extra modifiers) and route it through a dedicated `closePanel` RPC to prevent double-closing tabs (#674).
- **Process & Timeout Handling**:
    - Terminate the full process group and wait for exit before releasing the mutation mutex on timeout or cancellation (`SIGTERM` with 2s `SIGKILL` escalation on POSIX, `taskkill /T /F` on Windows), enforce `maxBuffer`, and clear caches on mutation timeout (#322).
    - Guard read and mutation timeouts against non-finite values and Node's 32-bit timer limit (#443).
- **File Watcher**:
    - Clear and `unref` the 2-second unsubscribe fallback timeout and guard trailing rejections in `DirectoryWatcher` and `NodeHostWatcher`.

#### VS Code

- **Multi-Diff View**:
    - Pass `undefined` for absent sides in `vscode.changes` multi-diff entries and scope deleted-entry decorations to `leftUri` so added and deleted files show accurate `A`/`D` status labels even when paths are re-added in `@` (#732).
- **Jupyter Notebooks (`.ipynb`)**:
    - Store `.ipynb` URI metadata in `uri.query` instead of `uri.fragment` (which VS Code's notebook cell URIs overwrite), add notebook tab/document/save support, and ignore `vscode-notebook-cell://` active text editors in URI helpers and payload builders (#610).
- **Commit Details Editor**:
    - Close only the targeted Commit Details panel tab on `closePanel` (with an in-flight lock), fix listener disposal ordering to prevent re-entrant disposal, share and cleanly dispose one host environment per controller, and guard async loads against disposal (#674).
    - Scope Commit Details refreshes per repository and refresh open editors for non-focused repositories on status changes (#575).

#### Web

- **Diff & File Viewers**:
    - Content-hash `@pierre/diffs` cache keys so equal-length edits never collide in syntax highlight caches (#575).
    - Isolate cross-tab saves and merge-completion tab closes with per-tab `editVersion` and bound tab IDs so editing or saving one tab cannot clobber another (#443).
- **Tab Management**:
    - Track reloads per tab, refresh clean `file://` diff tabs on reactivation without clobbering edits, attribute missing-file errors specifically to the right-hand side, and force working-copy snapshots when saving `file://` tabs (#575).
    - Wire matching `Cmd+W` `closePanel` guards into standalone web tab closing (#674).
- **Standalone Server & Daemon**:
    - Raise the Go daemon output buffer ceiling to 100 MiB and fail cleanly with empty streams on overflow so callers surface the buffer-limit error instead of truncated output (#443).
    - Configure process-group cancellation and structured `timedOut` reporting in the Go daemon, clean up scratch directories on timeout, and add transport/watchdog headroom (`REMOTE_KILL_HEADROOM_MS`) for remote web calls (#322).
    - Serialize JSONC config file reads under lock in the Go server watcher to prevent a TOCTOU race during concurrent updates.

### Performance

#### Common

- **Subprocess & Cache Efficiency**:
    - Retain immutable full `commit_id`/blob SHA caches (diffs, git blob hashes/content, commit details, range files) and `revsets.log` (60s TTL) across automatic cache clears while still clearing all mutable metadata caches on every refresh (#700).
    - Collapse `ScmModel` snapshot updates from 4 to 2 `jj` calls by reusing the bulk log for `@`, checking children with `-n 1`, and querying conflicts only when `@` has conflicts (#700).
    - Skip redundant status checks and tracked-status revalidation on normal file saves when operation heads are unchanged and no ignore file changed, and pass `--ignore-working-copy` when resolving the Git root (#700).
    - Batch uncached lookups in `DiffTabCleaner` and reuse cached log entries when operation heads are unchanged (#700).
    - Avoid forcing active provider re-detection on automatic refreshes and focus changes (#700).

#### Web

- **Diff Tab Cleanup**:
    - Persist `DiffTabCleaner` instances per repository across multi-repo and single-repo modes to retain warm lookup caches (#700).

### Chores & Internal

- **Cross-Platform Helper Binary**:
    - Replace all six platform-specific `.sh`/`.bat` helper scripts (`batch-diff`, `batch-edit`, `conflict-capture`) with a shared stdlib-only Go package (`internal/jjhelper`), bundled as `cmd/jj-view-helper` across all 6 OS/arch targets in the universal VSIX and dispatched via `jj-view __helper` in the standalone daemon.
    - Add JSON `--manifest` mode for `batch-edit`, symlink/reparse-point containment checks, atomic helper binary builds, and VSIX verification assertions.
- **Testing & CI**:
    - Stabilize recurring E2E, Vitest, and Go CI flakes with no-op default test watchers, environment restoration and notification cleanup between tests, ghost-menu and drag-and-drop hardening, and exact per-line workspace matching.

## 4.1.0

### Features

#### Common

- **GitHub Enterprise**:
    - Add native support for GitHub Enterprise Server (via `jj-view.github.host` or VS Code's `github-enterprise.uri`) and GitHub Enterprise Cloud (`*.ghe.com`), including PR status, comments, stack operations, and remote file links.
    - Isolate authentication and credentials per host, with support for `JJ_VIEW_GITHUB_ENTERPRISE_TOKEN` and VS Code's GitHub Enterprise OAuth provider.

#### VS Code

- **Remote File Links**:
    - Add `Open File on Remote` and `Copy Remote File Link` to the editor line number context menu (#713).

### Fixes

#### Common

- **Security**:
    - Harden Jujutsu CLI argument handling to prevent user-controlled inputs from being interpreted as flags.

#### Web

- **Standalone Server & Updates**:
    - Periodically check for new releases in the background so long-lived web and sidecar sessions receive update notifications without manual reloads.
    - Fix an SSE reconnect race where a reconnecting client could close an active session.
- **Security**:
    - Harden standalone and sidecar daemon authentication, CORS/CSRF validation, external URL handling, filesystem sandboxing, and subprocess environment filtering.

### Chores & Internal

- **Testing**:
    - Update test helpers and graph layout tests for `jj 0.48.0` compatibility.

## 4.0.0

### Breaking Changes

- **Custom Code Forge Adapter API (`jj-view.codeForge.adapterCommand`)**:
    - Replaced one-shot CLI subcommand invocation (`detect`, `statuses`, `upload`, `get-file-content`, `list-comments`, `reply-comment`, `resolve-comment`) with a persistent newline-delimited JSON-RPC 2.0 stdio daemon launched via `<adapterCommand> serve`.
    - RPC methods now use camelCase names (`detect`, `statuses`, `upload`, `prepareStack`, `syncStack`, `listComments`, `replyComment`, `resolveComment`, `getFileContent`) and support `$/cancelRequest` cancellation notifications. Existing custom code forge adapters must be updated to implement the `<adapterCommand> serve` JSON-RPC 2.0 protocol.

### Features

#### Common

- **Code Forge**:
    - Run custom code forge adapters as managed persistent JSON-RPC 2.0 daemons across VS Code and the standalone web server, with lazy startup, binary mtime-based recycling, request cancellation, and exponential crash backoff.
    - Add stack-sync support (`supportsStackSync`, `prepareStack`, `syncStack`, and `remoteBaseRefName`) for custom code forge adapters, with bookmark-keyed status caching, partial error reporting, and post-sync status refreshes during stack uploads.
- **Localization**:
    - Localize commands, settings, SCM and log views, Commit Details, and shared webviews across 9 languages: English, Simplified Chinese (`zh-cn`), Traditional Chinese (`zh-tw`), Japanese (`ja`), Korean (`ko`), German (`de`), Spanish (`es`), French (`fr`), and Portuguese (Brazil) (`pt-br`), automatically following VS Code's display language or the browser locale.
- **Log View**:
    - Add dedicated handling for `root()`: render it with a solid diamond node, omit epoch-0 timestamps from tooltips, prevent opening Commit Details on the root commit, and hide inapplicable diff and duplicate actions (#719).
- **SCM View**:
    - Display the first line of the working copy's commit description in the SCM Working Copy group label when set, matching the ancestor group format.

#### Web

- **Localization**:
    - Add an `appearance.language` setting and `Select Display Language` Quick Pick with live language switching in the standalone web app.
- **Standalone App & CLI**:
    - Add a standalone SVG favicon (`/favicon.ico`) and reactive browser window titles reflecting the active tab, dirty state, and disambiguated repository name.
    - Track running standalone server instances on disk so running `jj-view` on an occupied port or running `jj-view open` registers the repository and opens it in a new browser tab without disrupting existing tabs.

### Fixes

#### Common

- **Workspaces**:
    - Extract workspace names reliably in workspace actions so merged workspace pills and commit contexts no longer fall back to full 32-character change IDs, and show concise workspace names and shortest change IDs in delete and forget confirmation dialogs.

#### VS Code

- **SCM View**:
    - Restore repository-relative paths for ancestor revision files in the VS Code SCM view while preserving full repository paths in multi-diff comparisons and status decorations on both SCM rows and diff tabs (#714).

#### Web

- **Diff & File Viewers**:
    - Fix vertical collapse of files with collapsed hunk separators in the web multi-diff viewer, restore smooth scrolling and virtualization by mounting `CodeView` directly on the bounded scroll container, render mixed text and image diffs together, auto-switch to unified view in narrow panes, and reserve header padding so the Split/Unified toggle no longer obscures diff stats.
- **Workspaces**:
    - Support deleting workspace directories on disk via a server-verified `workspace.delete` RPC with safety guards protecting active workspaces, ancestors, symlinks, non-`.jj` directories, and `.jj/repo`.

### Chores & Internal

- **Testing & Release Tooling**:
    - Update workspace test helpers to query workspace names via `jj workspace list` JSON templates and isolate Go `jj` test helper environments.
    - Keep `cmd/jj-view/version.generated.go` synchronized with `package.json` and decouple the update CLI test.

## 3.1.0

### Features

#### Common

- **Commit Details Editor**:
    - Prompt for an arbitrary revision when running `JJ View: Show Commit Details` without a selection, supporting visible revision picking and revset expressions (#434).
    - Split selected files into a new commit before (`Split Files Before...`) or after (`Split Files After...`) the target revision via multi-select and a context menu in Commit Details as well as the SCM pane (#612).
- **Commands & Navigation**:
    - Add `JJ View: Simplify Parents` (`jj-view.simplifyParents`) to prune redundant parent edges on mutable merge commits and multi-selections (#110).
    - Add `JJ View: Squash Revision into Parent (Use Destination Message)` and `JJ View: Squash Revision into Ancestor (Use Destination Message)...` (`jj squash -u`) to squash commits while keeping the destination description without opening the squash editor (#669).
    - Add `JJ View: Restore File from Revision...` (`jj-view.restoreFileFrom`) to the Command Palette, editor, tab, and explorer context menus to restore workspace files from any visible revision (#615).
    - Add `JJ View: Open File on Remote` (`jj-view.openFileOnRemote`) and `JJ View: Copy Remote File Link` (`jj-view.copyRemoteFileUrl`) to open or copy remote repository URLs for files and line selections (#670).
    - Add `jj-view.pickChange` to prompt for a change ID (with an optional `revset` argument) for use in `tasks.json` and `launch.json` `${command:jj-view.pickChange}` variables.
- **Diff & File Viewers**:
    - Add the `jj-view.editableMutableDiffs` setting (defaulting to `true`) to control whether mutable non-working-copy diffs open as editable or read-only by default, along with `Edit Revision File` (`jj-view.enableDiffEditing`) and `Switch Revision File to Read-Only` (`jj-view.disableDiffEditing`) commands to toggle open revision diffs and file tabs (#671).
- **Code Forge & Review**:
    - Compare local changes and commit descriptions directly against uploaded remote revisions across Gerrit, GitHub, GitLab, and custom CLI forges, isolating rebase noise and surfacing inline diff actions in JJ Log and sync banners in Commit Details.
    - Add `jj-view.codeForge.pollIntervalSeconds` and `jj-view.codeForge.minRefreshIntervalSeconds` settings to control code forge polling frequency and throttle background API usage.

#### Web

- **Standalone App & CLI**:
    - Add `jj-view update` CLI self-update and in-app web release notifications with SHA-256 verified binary downloads and automatic hot-reload.

### Fixes

#### Common

- **Log View**:
    - Show theme-adaptive empty and error states in the Log View when no Jujutsu repository is open or when loading commit history fails (#250).
    - Eliminate duplicate outer scrollbars in the Log View so long commit histories scroll strictly within the commit list container (#397).
- **Diff & File Viewers**:
    - Construct full repository filesystem paths for `jj-view://` and `jj-edit://` URIs so modified files in working-copy and revision multi-diff views display as Modified instead of Renamed while preserving genuine rename indicators (#655).
- **SCM & Repository**:
    - Preserve literal backslashes (`\`) in POSIX file names across SCM, Commit Details, diff/edit URIs, file decorations, and standalone web/daemon path handling instead of rewriting them as directory separators (#435).
    - Resolve workspace paths accurately when `workspaceRoot` or ancestor directories contain symlinks without dereferencing tracked leaf symlinks (#323).
    - Skip recursive sub-repository scans inside virtualized `.citc` workspaces (while continuing to scan non-`.citc` folders) and scope `.citc` fuzzy indexing to modified paths.
    - Skip no-op status change notifications during unchanged background refreshes and preserve unsaved SCM description edits across working-copy file snapshots.

#### VS Code

- **Explorer Decorations**:
    - Resolve symlinked directory targets when checking tracked file status so tracked and modified files inside symlinked folders show accurate decorations instead of appearing Ignored (#202).

#### Web

- **Standalone Server**:
    - Synchronize server shutdown and extend port-rebind retries to eliminate fast `SIGHUP` reload races on macOS.

### Performance

#### Common

- **SCM & Repository**:
    - Retain static repository and workspace root caches in `JjService` across mutations, deduplicate outside-root `realpath` walks into a single ancestor climb, and bound `RemoteHostFs` realpath caching with an LRU cache.

### Chores & Internal

- **Web & Server Architecture**:
    - Modularize `internal/server` (`auth`, `assets`, `sse`, `sidecar`, `rpc_dispatch`) and extract tab management, editor workspace, and SCM resource lookup helpers from `App.svelte`.
- **Testing & CI**:
    - Stabilize E2E and unit test suites against live OS watchers, shared temp-directory races, transient `ENOENT` windows during file restores, and hunk-expansion checks, and extend `build-outputs` CI artifact retention.

## 3.0.0

### Features

#### Common

- **Log View**:
    - Support drag-and-drop revision insertion before (`B` / `Shift+B`) or after (`A` / `Shift+A`) a target commit in the log graph, with top/bottom boundary drop indicators and a dynamic `+n children` badge when rebasing descendants (#609).
    - Add a Sync button (`jj-view.sync`) to the JJ Log title bar and a `jj-view.syncCommand` setting (defaulting to `git fetch`) to synchronize with remotes and refresh repository and Code Forge state.
- **Commands & Navigation**:
    - Add `JJ View: Previous Change` (`jj-view.prev`) and `JJ View: Next Change` (`jj-view.next`) commands to step the working copy backward and forward through commit history (#665).
    - Truncate multi-diff tab titles to 100 characters to prevent overly long commit descriptions from crowding the tab bar (#648).
- **Code Forge & Review Comments**:
    - Add a `jj-view.codeForge.enableComments` setting to optionally disable fetching and displaying review comments from code forges (#611).
    - Add a custom CLI code forge adapter (`jj-view.codeForge.adapterCommand`) to integrate external code review tools via subcommands (`detect`, `statuses`, `upload`, `list-comments`, `reply-comment`, `resolve-comment`).
    - Adjust inline review comment line numbers automatically across local working-copy edits and patchset drift so comments stay anchored to the right lines.

#### Web

- **Standalone App & Daemon**:
    - Introduce a standalone `jj-view` binary and web application for Linux, macOS, and Windows (AMD64 and ARM64) that brings the full JJ View experience—SCM pane, Log graph, Commit Details, Command Palette, Quick Pick, Output and Process Monitor views, and multi-repository workspaces—to any browser.
    - Add a `jj-view config` CLI backed by a 4-layer configuration hierarchy across `.jj-view` and `.vscode` user/workspace settings, plus 42 UI and syntax themes.
- **Diff, File & Merge Editors**:
    - Add web diff and file viewers with in-place editing, line-range squashing (`Squash Selection into Parent`), progressive AST `+Block` and drag-peeling hidden line expansion, inline review comment threads, and Quick Open (`Ctrl/Cmd+P`) fuzzy file search.
    - Add an interactive 3-way merge editor and interactive image diff viewer (2-Up, Swipe, Onion skin, Difference).
- **Antigravity Sidecar**:
    - Support running as an Antigravity UI sidecar (`jj-view install-antigravity-plugin`) with a responsive Auxiliary Pane layout, AI agent commit description drafting, and `Ctrl/Cmd+L` selection forwarding to chat.

### Fixes

#### Common

- **Log View**:
    - Prevent webview-originated `selectionChange` events from echoing `setSelection` back to the webview, fixing a multi-select race condition where Ctrl+clicking multiple commits could reset the selection and hide `New Merge Change`.
- **Commit Details Editor**:
    - Forward commit description edits typed into the server-rendered textarea before webview hydration completes so early keystrokes mark the editor dirty and are preserved on save.
- **Diff & File Viewers**:
    - Remove leading slashes from repository-relative directory paths in the multi-diff editor (#654).
- **Code Forge**:
    - Fix Gerrit upload dirty-state detection across non-colocated repositories, secondary workspaces, immutable parent commits, deleted/renamed files, and `Link:` trailers.
- **SCM & Repository**:
    - Support custom Jujutsu backends without `.jj/repo/op_heads/heads` by falling back to watching `.jj/working_copy`.

#### VS Code

- **Authentication**:
    - Skip silent OAuth session probes when the backing provider extension (such as GitLab Workflow) is not installed, avoiding multi-second delays when opening the authentication quick pick.

### Performance

#### Common

- **Code Forge**:
    - Halve GitHub GraphQL query cost for non-forked repositories by checking `isFork` before querying the `parent` repository block.
- **SCM & Repository**:
    - Memoize `realpath`, revset config, diff content, and concurrent `jj root` lookups in `JjService`, and only clear caches on repository refresh when operation heads actually changed.

### Chores & Internal

- **Release & CI**:
    - Build and publish standalone multi-platform `jj-view` binaries alongside VSIX packages on tagged releases and prereleases.
    - Update Playwright to `^1.64.1` for native Ubuntu 26.04 (`ubuntu-latest`) CI runner support.
- **Testing & Tooling**:
    - Add Playwright E2E test suites for the standalone web UI and 24fps interaction flow recording utilities, and stabilize E2E tests across 100x repeat runs.
    - Make `ScopedTestRepo` synchronous disposal wait for directory removal (`rmSync`) so rapid back-to-back test runs never collide with background cleanup.

## 2.10.0

### Features

- **Commit Details Editor**:
    - Add alternating zebra striping to the changed files list using standard VS Code theme tokens to visually separate file entries and improve horizontal scanability.
- **Log View**:
    - Represent draft comments and draft replies directly on commit nodes in the log graph with a consolidated status button and pencil indicator.
- **SCM & Repository**:
    - Automatically refresh repository state when the editor window becomes active, ensuring external repository modifications are detected promptly across desktop and web environments.
    - Throttle window activity refreshes and defer execution while local file writes are active to avoid redundant snapshots.

### Fixes

- **Commit Details Editor**:
    - Remove extra whitespace between directory path prefixes and filenames in the changed files list so file paths display seamlessly without gaps.
- **Log View**:
    - Unify change ID and commit ID styling in commit node hover tooltips using Mathematical Sans-Serif glyphs to prevent serif typewriter font fallbacks on macOS and Windows, and shorten dividers to prevent text wrapping.
- **Code Forge**:
    - Preserve cached review and change information across repository refreshes to prevent UI status badges and review details from temporarily disappearing during background updates.

### Performance

- **Code Forge**:
    - Deduplicate concurrent comment requests and cache comments and drafts with a short-lived TTL to eliminate redundant network queries.

### Chores & Internal

- **Testing & Tooling**:
    - Remove redundant retry wrapper around authentication button clicks in GitLab E2E tests to prevent duplicate quick pick invocations.

## 2.9.0

### Features

- **Commit Details Editor**:
    - Modernize Commit Details panel with a clean flat layout resting seamlessly on the editor background without card borders or redundant headers.
    - Implement a dynamic surplus-lending layout where the commit message editor and changed files list adapt to unconstrained content, falling back to a balanced split with independent scrolling when constrained.
    - Mark conflicted files in the changed files list with warning icons, conflict status colors, and `<N>-way conflict` badges across rebase and merge conflicts.
    - Highlight the shortest unique Change ID prefix in bold with dimmed trailing characters matching the log view styling.
    - Keep commit details tabs open when deselecting commits in the log view, allowing native VS Code preview tab navigation.
    - Add visual checkmark confirmation feedback when copying Change ID or Commit ID to clipboard.
- **Log View**:
    - Add rich multi-line native tooltips for commit nodes displaying change ID, commit hash, bold shortest prefixes, conflict/divergent status badges, relative and absolute timestamps, bookmarks, and full descriptions.
- **Quick Pick**:
    - Highlight and scroll to matching commit nodes in the log graph in real time as you navigate QuickPick revision items or type arbitrary revision queries.
    - Streamline revision selection prompts to a single-line layout that filters directly on change prefixes, bookmarks, and commit descriptions.
- **Working Copy & Virtual Filesystem**:
    - Open working copy diffs with native `file://` URIs for live editor updates and edits.

### Fixes

- **Commit Details Editor**:
    - Preserve in-flight commit description keystrokes typed during save operations and prevent save completion from clobbering edits.
    - Serialize concurrent save requests to prevent Jujutsu repository lock conflicts.
    - Polish changed files list layout and align conflict indicators flush with editor margins.
- **Quick Diff & SCM**:
    - Fix start-of-file pure deletion line ranges (line 0..0) being overwritten instead of inserted when discarding quick diff hunks.
    - Gracefully handle deleted files under symlinked workspace roots.
- **Code Forge & Upload**:
    - Support `-c`/`--change` flags in upload commands and automatically fall back to parent revision (`@-`) when uploading an empty working copy.
    - Decouple forge sync state evaluation per commit ID to prevent crosstalk between divergent commits sharing a change ID.

### Performance

- **Commit Details Editor**:
    - Server-render initial webview HTML shell from the extension host for instant painting without flicker, streaming file diffs progressively in the background.
- **Memory & Caching**:
    - Bound module-level cache maps across URI, credential, and webview utilities with `LruCache` to prevent memory growth.
    - Guard `AsyncCache` against stale data resurrection across cache resets and index cached log entries strictly by immutable commit IDs.
- **Code Forge & Upload**:
    - Parallelize GitLab merge request queries, creation, and retargeting with concurrent requests.
    - Reuse pre-resolved stack commits across upload commands to eliminate redundant `jj log` subprocess invocations.
    - Speed up Gerrit sync queries with boolean OR filtering and blob hash memoization.
    - Prioritize fast-path URL detection for GitHub and GitLab to bypass subprocess and filesystem probes.
- **SCM & Repository**:
    - Batch mutable ancestor queries and strip diffs from log metadata queries during SCM refreshes.
    - Memoize git root resolution per repository service instance.

### Chores & Internal

- **Tooling & CI**:
    - Migrate CI workflows to standalone `pnpm/setup@v2` with toolchain caching and jj binary caching.
    - Optimize Windows CI runners with filesystem exclusions and process tuning.
    - Deflake E2E test suites with fixture-level active UI dismissal and resilient retry loops.
    - Optimize test repository setup and teardown with batched configuration commands and asynchronous cleanup.

## 2.8.0

### Features

- **Code Forge & Upload**:
    - Add stacked PR and MR upload support for GitHub and GitLab, automatically creating, chaining, and retargeting PR/MR bases across the commit stack.
    - Add explicit `JJ View: Upload Stack` command to the command palette and context menus.
    - Add `jj-view.alwaysUploadStack` setting to automatically upload entire stacks by default.
    - Auto-detect stacked uploads from the log view cloud upload button when commits in the stack have bookmarks.
- **Log View**:
    - Display bookmark pills on a dedicated forge row for tracked commits to improve visual separation from commit descriptions.

### Fixes

- **Merge Editor**:
    - Fix 3-way merge editor opening blank and prevent working copy files from being overwritten with empty content during conflict resolution by properly mapping merge output URIs to the repository and deduplicating concurrent conflict capture requests.
- **File Watcher**:
    - Auto-recover and reconnect `DirectoryWatcher` using exponential backoff when file watching daemons disconnect or sockets drop.
    - Fall back gracefully to polling mode upon permanent file watcher failure.
- **Commit Details Editor**:
    - Resolve infinite loading spinner when reopening commit details tabs by registering webview listeners prior to initial load.
    - Properly isolate editor controllers across multi-root workspaces.
- **Code Forge & Gerrit Integration**:
    - Target the exact patchset of parent comments when replying to or resolving comments in Gerrit to prevent 400 Bad Request errors.
    - Eliminate redundant network roundtrips during Gerrit comment thread replies and resolutions by passing thread metadata.
- **Code Forge & Upload**:
    - Isolate PR/MR synchronization errors from git push failures with user-facing warnings.
    - Refine upload error propagation and command resolution.

### Chores & Internal

- **Documentation**:
    - Recommend lower Watchman `idle_reap_age_seconds` and document configuration to prevent watch buildup.
- **Testing & Tooling**:
    - Enforce `toBeSameFsPath` in test assertions with a dedicated linter to prevent cross-platform test failures.
    - Migrate webview test suites to `createMockWebviewClient` and rename log webview integration tests for clarity.

## 2.7.0

### Features

- **Log Themes**:
    - Add six new built-in log themes (`nord`, `dracula`, `forest`, `solarized`, `autumn`, and `matrix`) for graph lane color visualization.

### Fixes

- **Background Operations & Refresh**:
    - Prevent repository refresh deadlocks by unifying debounced refreshes and task flushing into a single `DebouncingQueue`.
    - Prevent extension deadlocks by decoupling interactive authentication prompts from the blocking refresh queue.
    - Make obsolete revision diff tab cleanup non-blocking during SCM refreshes.
    - Add request timeouts to GCE metadata checks during Gerrit authentication.
- **Revision Diff Editor**:
    - Prevent file corruption and synchronization mismatches during editable diff saves on ancestor commits and large files by serializing batch edit flushes.
- **Jujutsu Compatibility**:
    - Support `FsPath` in Jujutsu 0.44 workspace templates using the built-in `json()` templating function.
- **Commands & Queries**:
    - Restrict interactive ancestor squash and bookmark advance prompts to mutable revisions.
- **Log Themes**:
    - Strip alpha channel transparency from default orange graph lane colors using a CSS Relative Color Syntax polyfill to prevent faint rendering on VS Code themes.
- **Commit Details Editor**:
    - Preserve uncommitted draft description edits and dirty state across background repository reloads.
- **Drag & Drop**:
    - Fix change ID formatting in the drag preview overlay to properly highlight unique prefix characters.

### Chores & Internal

- **Architecture**:
    - Reorganize core domain logic and webview modules into `src/core/` with core isolation lint enforcement.
    - Decouple commands, SCM providers, and services behind a unified `HostEnvironment` contract.
    - Standardize webview RPC messaging semantics around sender and receiver abstractions with bidirectional queuing and Zod validation.
- **Documentation**:
    - Reorganize feature documentation and add automated promotional screenshots.
- **Accessibility**:
    - Add ARIA attributes to bookmark and tag pills and optimize icon rendering in log view.

## 2.6.0

### Features

- **Drag & Drop**:
    - Add keyboard modifier shortcuts during drag and drop in log view (`R` to rebase revision, `S` to squash into, `Shift+S` to squash onto, `D` to duplicate onto, `M` to merge).
    - Display an active key hint matrix overlay in drag preview.

### Fixes

- **Commit Details Editor**:
    - Fix handling of file paths containing spaces in commit detail views.
- **Background Operations & Refresh**:
    - Prevent nested queue deadlocks during SCM updates and ensure scheduler error recovery.
- **Code Forge Integration**:
    - Make Code Forge detection non-blocking to prevent multi-repository workspace initialization hangs.

## 2.5.1

### Fixes

- **Process Monitor**:
    - Ensure status bar indicator respects `jj-view.showProcessMonitorPanel` setting and configuration changes.

### Chores & Testing

- **Testing**:
    - Improve SCM integration test stability and tree item locators.

## 2.5.0

### Features

- **Process Monitor**:
    - Introduce process tracker and diagnostic panel to monitor running Jujutsu background operations.
- **File Viewer**:
    - Add option to open files directly in the active working copy from history and diff views.

### Fixes

- **Gerrit Integration**:
    - Save comments and thread resolutions as draft comments.
- **Background Operations & Refresh**:
    - Recover gracefully from read operation timeouts, mutex rejections, and ensure pending timers are cleared upon completion during repository refreshes.

### Performance

- **Repository Service**:
    - Memoize working copy file change queries to speed up status updates.

### Chores & Testing

- **Repository Service**:
    - Generalize caching strategy across services using a unified `AsyncCache` utility.
- **Configuration**:
    - Standardize workspace setting lookups using central configuration utilities.
    - Dynamically evaluate refresh scheduler debounce configuration.
- **Testing**:
    - Introduce `FakeConfigStore` utility to simplify configuration stubs in unit tests.
    - Improve E2E test worker teardown stability and socket reload handling.

## 2.4.0

### Features

- **File Viewer**:
    - Add command and context menu items to view any workspace file at a specific Jujutsu revision.
- **Log View**:
    - Add change description to the tooltip of commit nodes.
    - Add context menu action to open a workspace folder.
- **Code Review Comments**:
    - Add direct reply actions to SCM comment threads.
    - Add command to copy unresolved code review comments to clipboard.
- **Gerrit Integration**:
    - Support authenticated API calls for Gerrit.

### Fixes

- **Gerrit Integration**:
    - Periodically refresh stale authentication credentials.

### Chores & Testing

- **Testing**:
    - Add E2E test coverage for workspace log context menu actions.
    - Avoid binary-utils unit test flakiness.
    - Resolve intermittent integration test flake in `openMergeEditor`.
- **CI/CD**:
    - Upgrade GitHub Actions workflows to latest versions.
    - Expose compiled extension VSIX in pull requests.

## 2.3.0

### Features

- **Code Forge Provider Comments**:
    - Integrate code review comments directly into the editor.
- **Bookmarks**:
    - Implement "Advance Bookmark" and "Advance Bookmark & Upload" actions to simplify branch-centric workflows.

### Fixes

- **Commit Details**:
    - Synchronize the dirty indicator state and parallelize queries.

### Chores & Testing

- **Logging**:
    - Adopt VS Code `LogOutputChannel` with explicit log levels for clearer diagnostics.
- **Payload Validation**:
    - Validate SCM and forge payloads with Zod schemas to ensure type-safe integration.
- **Revision Prompting**:
    - Unify revision prompting across commands.
- **Performance**:
    - Optimize `setFilesContent` using concurrent file writes.
- **Testing**:
    - Modernize resource cleanup and stubbing via ERM and Sinon wrappers.
    - Remove obsolete `TestRepo` dispose method and unwrap try-finally blocks.
    - Optimize E2E webview caching and handle background sync errors.

## 2.2.0

### Features

- **Repository Scanning**:
    - Parallelize repository scanning to improve load times and responsiveness when scanning workspace folders.

### Fixes

- **Merge Editor**:
    - Restrict merge editor to the conflict resource group to prevent accidental actions on non-conflicting resources.

### Chores & Testing

- **Tooling**:
    - Update the `sync` alias in `repo-config.toml` to target `main@origin` instead of `main` for correct remote synchronizations.
- **Testing**:
    - Optimize end-to-end tests by sharing a single VS Code window instance.
    - Improve E2E test speed and reliability by implementing webview caching and shared refresh awaits.

## 2.1.0

### Features

- **Commands**:
    - Update `jj-view.showDetails` to default to `@` (active working copy) when invoked without arguments.
    - Retire the obsolete `jj-view.showCurrentChange` command.

### Fixes

- **Repository Discovery**:
    - Resolve repository resolution under nested symlinked directories by verifying the real path of the `.jj` directory.
    - Restrict repository registration to paths residing within or ancestral to active workspace folders to prevent unrelated repository registrations.
    - Standardize repository path comparisons case-insensitively to prevent duplicate repository instances.
    - Ensure repository detection for open editors respects the auto-detection configuration.
    - Optimize repository scanning by verifying directory paths on disk before instantiating repository classes.
- **Tooling**:
    - Silence Biome formatting errors on ignored assets in esbuild by adding `--no-errors-on-unmatched` flag.

### Chores & Testing

- **Testing**:
    - Refactor unit tests to utilize `TestRepo` and a real `JjService` instead of mock methods.

## 2.0.0

### Features

- **Multi-Repository**: Support multi-repository workspaces and recursive repository discovery.
- **Bookmarks**: Add delete bookmark functionality.
- **SCM**:
    - Support tracking PR/MR from forks targeting mainline repositories.
    - Add focus SCM description input command.
- **Diff Editor**: Automatically close diff editors for invalid or abandoned revisions.

### Fixes

- **Multi-Repository**: Use forge provider cache during active repository switches.
- **SCM**: Show only the subject line of ancestor commit descriptions in SCM group headers.
- **File Watcher**: Check for watchman availability on PATH to avoid flashing the terminal window on Windows.

### Chores & Testing

- **Testing**:
    - Add test coverage for `JjEditFileSystemProvider`, `canAbsorbCommit`, `isMutableCommit`, and `canSquashCommit`.
    - Stabilize E2E tests by refining timing, adding retries, and reducing flakiness in divergent, workspace, and arbitrary diff spec suites.

## 1.29.0

### Features

- **Code Forge Provider System**: Introduced a unified integration system that adds support for **GitHub** and **GitLab** alongside the existing **Gerrit** integration:
    - Displays pull request (GitHub), merge request (GitLab), and change list (Gerrit) status badges directly in the Source Control view.
    - Adds credential and API token management in the Source Control panel.
    - Automatically prompts to install helper extensions (such as GitLab Workflow) when needed.
    - Improves host auto-detection and error recovery across all providers.

### Fixes

- **Squash Actions**:
    - Reordered the inline SCM resource group actions.
    - Fixed path handling issues on Windows during partial squash operations.
- **SCM**: Fixed context values for command keybindings to resolve keybinding triggers in some situations.

### Chores & Maintenance

- Updated dependencies and resolved test stability issues.

## 1.28.0

### Features

- **QuickPick**: Support searching revision QuickPick by description and detail to allow native VS Code filtering to match against descriptions and long change IDs.
- **Squash**: Simplify squash completion workflow by removing the custom confirmation dialog and relying entirely on VS Code's native file save and tab closure behavior.
- **Diff**: Fix diff gutter for renamed files by correctly mapping the original resource to the file's previous path.
- **Gerrit**: Detect outdated Gerrit parent pointers after rebases to identify commits as "Needs Upload" when their local parent pointers no longer match the latest patchsets on the server.

### Fixes

- **Squash**:
    - Standardize squash operations and terminology to unify internal service methods, command logic, and user-facing command names for "Revision", "File", and "Hunk" operations.
    - Refactor partial move to "Squash Partial" with performance gains by consolidating commands and utilizing cached diffs to eliminate redundant CLI calls.
- **Log View**: Hide Edit action for current working copy to remove redundant UI actions when the selected commit is already the working copy.
- **CLI**: Improve cross-platform non-interactive command execution to ensure commands never hang or prompt for interactive input, particularly on Windows.

### Chores & Maintenance

- **Tooling**: Ensure `watch:themes` task completes in VS Code by logging a completion message so the task does not hang.


## 1.27.0

### Features

- **Ghost Nodes**: Implement ghost node visualization for hidden commits in the graph.
- **Diff**: Add `jj-view.openDiffOnClick` configuration option. When enabled (default), clicking a file in the SCM view opens the diff editor; when disabled, the regular file editor is opened instead.
- **Gerrit**: Support `Link:` trailers for more robust Gerrit CL identification and sync status.
- **Workspace**: Automatically hide the `.jj` directory from the VS Code explorer.

### Chores & Maintenance

- **Testing**: Significant stability improvements and expanded coverage for E2E tests.
- **Tooling**: Migrate tooling scripts to native Node.js TypeScript support and automate asset generation.


## 1.26.0

### Features

- **File Comparison**: Compare specific files from an arbitrary revision to the working copy.
- **Multi-File Diff**: View changes across the entire repository from an arbitrary revision to the working copy.
- **Drag Rebase**: Add progress notification for drag rebase operations.
- **Commit Description**: Add option to format description body on save.
- **File Revert**: Support reverting file changes on mutable ancestor commits.

### Fixes

- **Quick Diff**: Fix discarding middle of file deletions in quick diff.
- **Workspace**: Handle serialization of atypical workspace names in getLog.
- **Commit Graph**: Refactor commit graph layout to use renderdag.

### Chores & Maintenance

- **Tooling**: Migrate linting and formatting to Biome.


## 1.25.0

### Features

- **Log View**:
    - Added the ability to **hide commit hover actions** via a right-click context menu, matching native VS Code behavior.

### Improvements & Refactors

- **UI**:
    - Refined **metadata pill responsiveness** (bookmarks, tags, workspaces) to allow graceful shrinking and prevent layout clipping in narrow views.

### Chores & Maintenance

- **Tooling**:
    - Made **automatic bookmarks** (e.g. `up-123`) shorter for better readability in the log view.
    - Decoupled format and license checks from the `lint` script to make dev and CI faster.

## 1.24.0

### Features

- **Workspaces**:
    - Added **Workspace Management** support, allowing you to forget or delete workspaces directly from a new **context menu on workspace pills** in the Log View.
    - Introduced the **Add Workspace** command to easily create new Jujutsu workspaces, accessible via the command palette or a new **button in the JJ Log view title**.
    - New `jj-view.workspacesLocation` setting for customizing where new workspaces are created.
- **SCM & Commit Details**:
    - **Deleted Files**: Improved handling of deleted files in the SCM view and Commit Details, ensuring they can be opened for diffing and display the correct red 'diff-removed' icons.
    - **Copied Files**: Added explicit support for copied files in Commit Details, showing the green 'diff-added' icon.

### Fixes

- **UI**:
    - Ensured the **Log View** automatically refreshes when returning to focus, keeping Gerrit status and repo changes up-to-date.
    - Added an automatic SCM refresh after a successful **Upload**.

### Chores & Maintenance

- **Testing**: Significant stabilization of **E2E tests** for Log and Commit Details views, with improved webview frame handling and diagnostic logging.
- **Repository**: Added periodic stale check configuration to the repository.

## 1.23.0

### Features

- **Log View**:
    - Added support for **dynamic graph themes** (Oceanic, Sunset, Neon, Pastel, Monochrome).
    - Implement **Redo** command, accessible from the view title and context menus.

### Fixes

- **Log View**:
    - Improved **compact graph label alignment** to prevent overlapping with vertical graph edges.
    - Fixed vertical alignment of **bookmarks and status pills**, ensuring a consistent UI in both log and detail views.
- **Workspaces**: Fixed op_heads change detection in secondary Jujutsu workspaces by correctly resolving repository store paths from file links.

### Chores & Maintenance

- **Tooling**: Introduces a repository-specific JJ configuration system to automate code formatting and simplify upload workflows.
- **Publishing**: Added --no-dependencies to Open VSX publication to support pnpm's symlinked node_modules structure.
- **CI**: Optimized the CI pipeline by **parallelizing test execution** and sharing build artifacts across jobs.
- **Testing**:
    - Stabilized E2E tests for the **Settings editor**, ensuring robust detection across different VS Code layouts.
    - Significant cleanup of Playwright test output and refactoring of `TestRepo` metadata helpers.

## 1.22.0

### Features

- **Log View**: Implement **visual graph elision** to hide large gaps in commit history.
- **Log View**: Support **multi-workspace pills**, identifying all working copies associated with a commit.
- **Log View**: Add visualization for **divergent commits**, including purple highlights and change ID offsets (e.g., `/1`).
- **SCM**: Add **"Upload"** action to the commit context menu for easier Gerrit/Git pushing.
- **Configuration**: New `jj-view.binaryPath` setting to manually specify the `jj` location, with active validation on startup.

### Fixes

- **Quick Diff**: Migrated to a native `FileSystemProvider` to eliminate flaky gutter decoration refreshes.
- **Quick Diff**: Fixed "Added" decorations incorrectly showing for untracked or ignored files.
- **Commit Details**: Resolved an issue where selected text was unreadable due to the backdrop highlight pattern.
- **Log View**: Fixed selection state remaining active on the graph after closing a commit details panel.

### Improvements & Refactors

- **Commit Details**: Large-scale refactor for **typing performance**, implementing an uncontrolled textarea and a debounced bridge to VS Code’s native Undo/Redo API.
- **SCM**: Refactored upload command logic to improve flexibility for custom `uploadCommand` configurations.

### Chores & Maintenance

- **Project**: Fully migrated the repository from npm to **pnpm**.
- **CI**: Updated all GitHub Actions to latest major versions and standardized on **Node.js 24**.
- **Testing**: Significant stabilization of E2E and integration tests, particularly on **Windows CI**, using path canonicalization and robust event synchronization.
- **Formatting**: Integrated `@trivago/prettier-plugin-sort-imports` for consistent project-wide import ordering.
- **Build**: Skip `@parcel/watcher` binary downloads if correct version is already present.

## 1.21.1

### Fixes

- **Windows Diff Views**: Fix empty left-side diff view on Windows by simplifying URI paths.
- **Move to Child**: Dynamically resolve the actual child commit and prompt when multiple exist.
- **File Explorer Decorations**: Eliminate visual flicker of ignored files during SCM refreshes.

## 1.21.0

### Features

- Add "New After" command and group context menu items
- Migrate Commit Details to Custom Editor API
- Add compact graph label alignment config option
- Prompt to save unsaved description on commit details close
- Add dirty state indicators to Commit Details view
- Show ignored file decorations in the Explorer pane
- Add `JJ_VIEW_EXTENSION` environment variable for conditional config
- Exclude immutable commits from the SCM pane
- Add action to delete stale `.git/index.lock` on error
- Add more time units to the relative time string (up to years) for
  author/committer timestamps.
- Improve commit description formatting using Prettier
- Recommend disabling built-in Git extension when exploring git-colocated repositories

### Fixes

- Allow explicitly empty commit descriptions
- Hide editor actions for immutable commits
- Fix commit details dirty indicator for empty descriptions
- Ellipsize long emails in commit details header
- Fix CLI invocations by explicitly disabling UI formatting
- Fix error handling and add tests for checkTrackedPaths
- Fix flaky file watcher e2e test by forcing explorer refresh

### Chores

- Docs: update README with missing features and commands
- Test: run `TestRepo.exec` without user configs

## 1.20.0

### Features

- **Commit Details**: Show commit author, committer, and tags in details view.

### Fixes

- **Styling**: Improve styling and alignment of status and bookmark pills.
- **Auto-Update**: The commit details panel now automatically updates when the underlying commit changes or is abandoned.
- **Graph Layout**: Curve graph edges around intersecting nodes to prevent lines drawing through unrelated nodes.
- **Diff Cache Resolution**: Fixed an issue where diff views and merge conflicts would fail to load when a VS Code workspace is a subdirectory of a jj repository. The extension now correctly maps absolute workspace paths to repo-relative paths for bulk diff cache lookups.
- **Initialization**: Prevent the extension from trying to initialize file watchers when a workspace does not contain a `.jj` directory in its root.

## 1.19.0

### Features

- Enhance Commit Details page with new features and UI refinements
    - Add rich header info (Author, relative timestamp)
    - Display status badges (Immutable, Conflict, Empty) and Bookmarks
    - Show individual and total file diff stats (additions/deletions)
    - Implement configurable title and body width rulers with Settings deep link
    - Add "Format Body" button to automatically wrap commit descriptions
    - Add click-to-copy utility for the commit ID
    - Refine text area styling and ruler highlighting for character length overages
    - Enhance overall page layout and button placement for better readability

## 1.18.1

### Fixes

- Improve JJ Log graph layout to match native `jj log` behavior and fix visual bugs:
    - Collapse converging branches to the left lane
    - Allow secondary parents to reuse freed lanes to prevent unnecessary graph expansion
    - Ensure left swim lanes always appear on top
    - Use diamond shape for immutable commits
    - Fix lines drawing through hollow commit nodes

## 1.18.0

### Features

- Add theme support for JJ log webview
- Add formatting to other commands

### Chores & Improvements

- Add several skills to help with development
- Run prettier

## 1.17.0

### Features

- Implement "Squash into Ancestor" feature
- Show multiple ancestors in the SCM pane
- Implement `jj-view.minChangeIdLength` setting

### Fixes

- **Gerrit**:
    - Fix upload error ("r.substring is not a function")
    - Ensure children inherit `needsUpload` status from parents
- Prevent `.git/index.lock` contention in `getGitBlobHashes`
- Fix visibility of "Squash" inline actions

### Chores & Improvements

- Tune the performance of refreshes
- Refine gitignore pattern parsing for file watcher
- Added E2E Playwright tests that run against the VSIX

## 1.16.1

### Fixes

- **Gerrit**: The Upload button now correctly appears when you modify a commit's description. Previously, it only detected changes to file contents.

## 1.16.0

### Features

- Added `describe-prompt` command, which allows users to set a change description using a quick input dialog instead of opening a full text editor.

### Fixes

- Fixed broken save description button.
- Removed the redundant "Committed change" toast notification that appeared after using the commit prompt, for a cleaner and less intrusive user experience.

### Chores

- Cleaned up vitest logs by silencing intentionally triggered console errors.

## 1.15.3

### Fixed

- **CI/CD**: Fixed an issue where the extension artifact was not correctly attached to GitHub releases.

## 1.15.2

### Fixed

- **Fixed Silent Failures in Diffs and Merge Conflicts**: Moved `diffedit` operations—used to capture changes for **diff views** and **merge conflict resolution**—to platform-native shell and batch scripts. This resolves a bug where the extension would fail silently if the `node` binary was not explicitly in the system `PATH`, resulting in broken diff views and unresponsive merge conflict resolution.
