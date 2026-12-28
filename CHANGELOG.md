# Changelog

## Unreleased

### Fixed

- figma-cli Make saves now attempt to add the chat entry needed for new comments, and report its state separately from save success. New `make comments status` and `make comments repair` check or repair an earlier save without making another version. See REFERENCE.md, "Comments after a save". Update every copy of figma-cli that saves or deploys to Make to 2.2.5-make.7 or later: a save from a copy older than 2.2.5-make.6 still leaves new comments off, and so can a plain `make save-version` from 2.2.5-make.6 after Make restarted the file's sandbox.
- `make comments repair`, and the entry after a save, no longer fail when the version before is gone from Make's sandbox, as happens after a sandbox restart. The entry then names no files, and `fileList: none` says so; the field is absent when the file list was read normally. Any other read failure still adds nothing. `--retry-unresolved` no longer reloads the Make tab when it finds unsaved work or cannot read this version's saved files; it cannot see an edit that only the open tab holds and Make does not list. A present entry is now reported as `commenting UI unverified` instead of `Comments: on`, because the entry does not prove that Make's comment box opens.
- The first save of a Make file, and `make mode team|solo`, no longer end with an error, and with comments off, when figma-cli only read the mode of a changed file wrongly. Make's file list shows no modes, so a changed file was taken as 100644, while Make keeps the mode the file had. The check now expects exactly that: every content must match, an existing file keeps its earlier mode, a new file is 100644, and any other difference is an error. The result names such files under `modeOnly`.
- `make deploy status` and the writer-lock refusals now say what happened to an interrupted deploy. A dead runner reads `died, not alive: lease expired` instead of `exit pending`, `expected finish` is left out when the writer cannot finish (a runner that is not alive, or no runner and no live lease), and a `lease` line (`lease live until T (run X)`, `lease expired at T (run X)` (no time once a status read or refusal has fenced it) or `no lease`) shows even with `runner: none`; the lease is read without fencing or renewing it and `--json` adds `lease {state, runId, leaseUntil}` (no token). `DEPLOY_WRITER_LOCKED` names the holder (run ID, PID when known, lease end) and says a live writer renews every 30 s, so check status and wait; `DEPLOY_STALE_LOCK` says the lease expired (with the time unless an earlier read already fenced it) and to run `--resume <receipt> --clear-stale-lock` once. The lock rules, lease design and heartbeat are unchanged; `skills/figma-make` and `skills/figma-make-team` gain an interrupted-deploy row with the retry rule. See REFERENCE.md, "Deploying main to Make".
- A path Make keeps listing as pending after its identical content was saved no longer blocks `make status`, `make save-version`'s post-save check, `make drift`, `make sync`, `make export-delta` or the `make atomicaui` clean checks (the AtomicAUI 7.1.1 release saved all 84 files, but the one new file stayed listed, so the save read-back timed out and `make atomicaui release` refused). A listed path counts as stale only when the saved version and the working copy hold the same blob and mode for it and Make's client VFS holds the saved blob; an edit, a failed client-VFS read or a pending set that changes during the check keeps it pending. `make status --json` reports `pendingCount`/`pendingPaths` without stale paths, lists them in `stalePendingPaths` and keeps Make's own list in `rawPendingCount`/`rawPendingPaths`; `make drift` prints both counts. `make save-version` re-reads a stale path from the client VFS just before saving and refuses when it differs, so its `changedFiles` may name that path, and `make atomicaui release --resume` refuses a release folder that is saved but still listed. The CLI never changes Make's pending list. See REFERENCE.md, "Make saving modes and write commands".
- `make deploy` works with Make's server-side checkpoint saves (Make changed between 2026-11-26 and 2026-12-02). Such a save keeps the sandbox HEAD at the checkpoint's `sourceCommit` and leaves every file the checkpoint added listed as pending, so a deploy timed out waiting for nothing pending, `--verify` recorded `saved-drift` and later deploys refused. Normal deploy readiness, the save and its post-save check, `--resume`, `--abort` and every `--verify` now accept that state only when HEAD is on `refs/heads/main` at the `sourceCommit` named by the saved commit's `Figma-Checkpoint-Metadata` and each listed addition's working content equals its saved blob; a plain saved commit still needs nothing pending and HEAD at the saved pointer. Missing or invalid metadata, a moved HEAD, changed content and any other pending path still stop the deploy (`DEPLOY_CHECKPOINT_METADATA`, `DEPLOY_MAKE_STATE`, `DEPLOY_MAKE_AHEAD`), so edits made in Make are still caught. A `tag-pending` receipt whose saved baseline fails (an unsaved Make edit, for example) stays at `tag-pending` and pushes its tag on a later `--verify`. See REFERENCE.md, "Deploying main to Make".
- `make mode team|solo` and a normal `make deploy` no longer refuse with `MAKE_MODE_OTHER_PENDING` or `DEPLOY_MAKE_AHEAD` when only Make's own config under `.figma/make/` differs from the saved version, for example a saved `.figma/make/site.json` of `{}` while Make's working copy holds the full settings. Their unsaved-edit checks (deploy readiness, resume, abort, the save and the drift check) skip that config; the version Make creates carries its working copy, and deploy still never writes, creates or deletes it. `--override-make` and `make save-version --first-version` keep their exact checks.
- `make status`, `make drift`, `make deploy` (plan, re-plan, reconcile, save checks, drift check, `--verify`, `--resume`) and every other whole-project or vendor inventory send their directory listings and file reads to Make eight at a time instead of one at a time, applying the results in queue order, so the overlapped requests go about five times faster (scratch Make file: the same 43 requests took 15.8 s one at a time and 3.1 s eight in flight, same SHA-256 per path). The whole project read, end to end, measured about 2.3 times faster on that file, because the connect, the wait for the filesystem socket and the git-object reads are not overlapped. The requests, the bytes hashed, the saved-version and pending-set check before and after each batch of 24, the entry limit and the output order are unchanged. A read-only inventory or status read is also taken again once, in a new operation, when Make's filesystem socket closes under it, whether a request was in flight or the next one found the socket closed (a lost socket mid-read turned a good deploy into `DEPLOY_DRIFT`); a second close, a timeout and a project change are raised as before, and writes, deletes and saves are never retried. See `_vaults/figma-cli/wiki/make/filesystem-bridge.md`.
- `make deploy --apply` no longer spends minutes on the lockfile of a dependency change. Make's own install rewrites the lockfile as soon as `package.json` lands, so the lockfile write, which carried the plan's before hash, was refused once and paid a second idle wait and a whole-project re-read before the real write (about 2 s). The lockfile now starts from the hash Make holds when the wait after `package.json` ends: measured on the scratch Make file the step took 2 s instead of 37 s, and the old cost grew with project size. The lockfile is still written last, alone, through the client, with a hash precondition; when Make changes it again before the write, the deploy waits, re-checks every unsaved path against the plan and tries again as before. The deploy also waits for Make once, not twice, after the last dependency write when the check before the save waits itself. Plans, saved content, receipts and recovery are unchanged. See REFERENCE.md, "Deploying main to Make".
- `make deploy`, solo `make atomicaui add`/`upgrade`, `make sync --apply` and `make atomicaui release` write files in batches of at most 25 (and 8 MiB) instead of one full durable operation per file. A batch scans Make's file tree once before and once after, reads its files' current content concurrently, writes them one at a time in the given order, reads each file back from the client VFS and the sandbox, and settles Make's change tracker once; measured on the scratch Make file this is about 1 s per file instead of 5-9 s. Every file keeps its own sha256 precondition and byte-equality check, the tree check still proves exactly the expected added, changed and removed paths (level and row height included), `VENDOR.json` and dependency files (`package.json`, lockfiles) are never inside a batch and stay single writes: `VENDOR.json` is the last write of a kit install, upgrade or sync and a single write at its plan position in a deploy, and deploy order is unchanged. A failure after a batch's first write carries the confirmed writes and the uncertain files; nothing is retried inside a batch. When a batch's writes or the read-back after them fail, the deploy confirms every file the batch wrote with one fresh read-only operation that also settles Make's change tracker, as it does for a single uncertain write, and continues when every one holds main's content; it does not confirm when the timed-out read-back last saw Make's editor differ or the file tree not show the change, and it stops for a page refusal and a tracker or cleanup failure (`--resume` continues). The deploy receipt marks every file of a batch uncertain before it starts and confirms them after; `--override-make` writes stay one file at a time. See `_vaults/figma-cli/wiki/make/write-cost.md`.
- The first durable write into a new folder no longer waits 5 s per missing folder level (about 10 s for a folder two levels deep). The sandbox absence check starts at the nearest ancestor folder the file tree already shows and confirms its listing has no entry for the next path segment; if that listing fails or holds that segment it walks up as before, with the same 5 s cap per request.
- `make deploy --apply` no longer times out at its first write on a Make tab whose file tree is collapsed. The tree scan now waits (up to 2 s) for a clicked folder's lazily loaded children instead of restarting, and the deploy expands the whole tree once before the first write as its own bounded operation; if that fails it stops with `DEPLOY_WRITE_FAILED` before any write. The durable pre-write check is unchanged.
- `make status` now has a 300 s (5 minute) default wall budget that covers connecting to a large Make project as well as its existing 120 s operation cap, so connection time no longer cuts into a 120 s read. An explicit `--timeout` still wins and bounds connection and the Make read together, and its timeout error now suggests leaving `--timeout` out for the longer default; other Make command budgets and filesystem request caps are unchanged.
- `make deploy` (normal and `--override-make`) no longer reports a false difference, or withholds an override plan, for a tracked, unchanged `.npmrc` that the project inventory never reads, and a deploy save no longer refuses a file that differs from the sandbox head only by its executable bit. An override now backs up kept Make-only files whose served copy differs from Make's saved one before writing, so `--abort` can restore them after a reload. See REFERENCE.md, "Deploying main to Make".
- `make write` no longer leaves the caller to recover a write that timed out after Make accepted the bytes, as when modifying an existing deep vendor file. It reads the path once more from the client VFS and the session sandbox; both equal to the target confirm the write (`verification: "vfs-sandbox-matched-after-uncertain-write"`), and anything else keeps the uncertain error with what each view held (`readBack`). Nothing is written again, and a write the page refused, or whose last check saw a mounted editor with different bytes or a new file missing from the tree, is not read back.
- `make atomicaui release` no longer times out before writing on a large kit. Its pre-write reads list the file tree once and read `package.json` and `latest.json` in one sandbox batch, and a new file's absence check reuses the tree listing its ancestor check just made, so each step stays inside the per-operation timeout. A failed read still stops before any write.
- `make atomicaui add`/`upgrade` no longer add a second, fixed-light `AuiIdentityProvider` around `<App />` when the app already renders one elsewhere (for example a theme-aware one in `App.tsx`). Any app script under `src/` outside the vendor folder counts; the result then carries a `notes` line naming the file.
- `make preview` no longer stops with "Make Browser workspace tab is unavailable or ambiguous" when the Browser tab is open (the Lab Management Application preview check). Make retitles that tab with the previewed page's title, so the CLI now takes the one workspace tab that is not a Files tab instead of a tab titled `Browser`; with no Browser tab, or more than one, it still refuses and says how many it found, and it never opens or closes tabs. It also reads Make's cached Browser preview (`<id>-figmacachedpreview.figma.site`) as well as the live `makeproxy` preview, matching the preview frame by origin because the app routes away from the frame's one-time tokenized address.
- `make deploy --apply` no longer stops with "Make cannot prove public/fonts/OFL.txt absent" when the plan deletes a top-level folder's only file and adds files below it (the Lab Management Application deploy). Deletes now run after the new and changed files, before the root `package.json` and lockfiles, and `--abort` restores written and deleted files before it removes added ones. A durable create below a top-level folder that a planned path names may proceed when that folder has left Make's tree and Make's `fetchEntry` finds no file there, so `--resume` and `--abort` of a deploy that already emptied such a folder finish; receipts are unchanged, and new top-level folders and root files are refused as before.
- `make mode team`, and the durable `make write`, `make delete` and `make deploy` paths, no longer fail with `TypeError: vfs.getFileEntryByPath is not a function` on current Make clients. The durable page action reads through Make's async `fetchEntry` (the old lookup only when it is absent), refuses directories and non-text entries instead of treating them as missing, and still rechecks the exact current bytes before every write or delete.
- `make deploy` skips the repo-only project vault `_vaults/**`, as it skips `.npmrc` and `.figma/design-context/`, instead of refusing it with `DEPLOY_UNSUPPORTED_PATH` (Make cannot create a new top-level folder); `make status` leaves it out of its comparison too.
- `make deploy`, `make deploy --abort`, `make write` and `make delete` no longer stop with "Make file tree changed before the requested action" when a new file creates folders or a delete empties them. The guarded tree check rereads once and accepts only the written file and its new ancestor folders, or the deleted file and ancestor folders left empty; any other tree change still refuses.
- `team save` never changes vendored files: every file in a `VENDOR.json` folder or listed in one is put back byte for byte (mode included) after the project's `format` and `build` scripts, also when a script fails, and the result counts them (`vendoredKept`, `vendoredRestored`).
- `team pr` writes a short body (each file only when there are at most 10, otherwise counts by kind and top folder) with a review line, and says why no reviewer was requested (`noReviewerRequested`: no areas map, no area covers the files, or you own them all).
- `team review` counts empty new or deleted files and mode-only changes in its change summary, taking their path from the `diff --git` header.
- `team feedback` and `team address` say when the author's own comments are not listed (`authorCommentsHidden`), instead of "No comments from reviewers yet".
- `team review` keeps its review copies out of the clone's saves with `.figma-cli/reviews/.gitignore` and never writes the clone's shared `.git/info/exclude`.
- A bare `figma-cli` with no command prints the connection status and how to connect; it no longer patches, quits or restarts Figma Desktop.
- Toolchain notices from `.mise.toml`, `engines` and `packageManager` appear once per clone (remembered as hashes in `~/.figma-cli/notices.json`) instead of on every `make clone`, `make install`, `make pull` and `team review`, and mise's own missing-tool notice is off (`MISE_STATUS_MESSAGE_MISSING_TOOLS=never`, unless set) for the processes figma-cli starts.
- A durable write to root `pnpm-lock.yaml` or `package-lock.json` no longer times out: Make leaves those files out of its rendered tree, so, as for dotfiles, the client VFS and sandbox agreeing is the read-back proof.
- `make write` and `make delete` no longer stall on Markdown files, which Make shows as a preview without an editor. A file Make shows no editor for (Markdown, or a source file Make has not opened, as in `make deploy`) is verified on the client VFS, session sandbox and file tree (`verification: "tree-vfs-sandbox-matched"`); a mounted editor of the file must still match. A read-back that never agrees fails at the timeout and names each view's state. A new file directly under the project root or in a new top-level folder is refused up front, because its absence cannot be proven through the filesystem bridge.
- `make save-version` accepts root `AGENTS.md` and `CLAUDE.md` in the expected set even though Make leaves them out of its pending list. Their bytes are captured from the client VFS and sandbox before the save and read back after it, and reported under `unlistedFiles`. Unexpected pending paths and missing ordinary paths are still refused.

### Added

- Skills `atomicaui-release` and `atomicaui-upgrade-prototype`. The release skill takes the AtomicAUI components and guides from the workspace's `main` into the AtomicAUI Make kit (preferably one `make sync` from an unbound component-only package, with file-by-file `make write` as the fallback), verifies the saved kit, cuts the release with `make atomicaui release` and `verify-release`, stops for the person's Unpublish/Publish click, then checks the hosted release and the two-way proof. It stops on any Core token change, drift, a pending set other than the expected one, an uncertain outcome (read back, never replay) and a `text/html` answer from the site. The upgrade skill runs `make atomicaui upgrade` in a team clone (a pull request), stops for people to review and merge it, and only on the person's word deploys `main` with the guarded `make deploy`. Neither skill merges a pull request or writes `src/vendor/atomic-aui/` any other way, and both ask for the Make link instead of carrying organisation identifiers.
- `src/make-atomicaui-kit.js`, offline helpers for a kit update run with Node: `transform` turns workspace component-class docs into kit guides (the transform recorded in `VENDOR.json.guidance`), `check` replays existing kit guides from their source commit and recorded hashes, and `vendor` writes the next `VENDOR.json` (proving the base library reproduces the baseline, refusing Core token changes with `KIT_TOKEN_GATE`, keeping the file order and format) and, with `--candidate-dir`, the candidate folder for `make sync` and `make export-delta`. See [REFERENCE.md](REFERENCE.md#atomicaui-site-releases-and-installs).
- `make deploy` prints warn-only reminders (no change to results, exit codes or what is written): reload the Make file after a saved version, close and reopen a tab that is behind Make, and a deploy version with no `make-deploy` tag on GitHub (known only from a local receipt). See REFERENCE.md, "Deploying main to Make".
- `make sync` accepts an unbound package (`generationManifest: null`, from a workspace that has never committed `generated.manifest.json`) for a component-only scope when Make's generated token tree equals the package tree byte for byte (path set including hidden files, byte counts, SHA-256). Token scope still requires a bound committed manifest. The plan and receipt record `generationManifest` explicitly (the bound reference or `null`); dry run, plan digest, expected-hash checks, conflict refusal, backups and receipt are otherwise unchanged.
- `make write --vendor-tree-fallback`, the option `make sync` and solo installs pass internally, for `src/vendor/atomic-aui/` paths. It no longer changes acceptance; see the durable write entry under Changed.
- A release-installed AtomicAUI folder (`src/vendor/atomic-aui/VENDOR.json` records `atomicauiRelease`) is protected from direct edits: `make write`, `delete`, `replace`, `create`, `import` and `remove` refuse paths in it (`MAKE_VENDOR_LOCKED`), and team commits and `make deploy` refuse while its files differ from that VENDOR.json (`TEAM_VENDOR_EDITED`, `DEPLOY_VENDOR_EDITED`), pointing to `make atomicaui upgrade`. The AtomicAUI release, add/upgrade and sync commands, the kit that authors AtomicAUI (its VENDOR.json records no release) and projects without that VENDOR.json are not affected.
- `make deploy` reads an optional `.figma-cli/deploy-ignore` (gitignore syntax) from `main`'s committed tree. Listed paths are never written, created or deleted on either side: repo-only files such as `/docs/` or `/README.md` stay in GitHub, and Make-only files such as Make's root `AGENTS.md` stay in Make, instead of the deploy refusing them with `DEPLOY_UNSUPPORTED_PATH`. Ignored paths are listed under `excluded` with their reason and counted in `excludedCount`. A list that is not UTF-8 refuses with `DEPLOY_IGNORE`. Make's own `.figma/make/` config is always excluded, and the built-in exclusions now also cover files under `.figma/design-context/`. See [REFERENCE.md](REFERENCE.md#deploying-main-to-make-make-deploy).
- `make atomicaui release|verify-release|add|upgrade|status` distribute the AtomicAUI library through the kit's own published site. `release --file KEY` saves an immutable `public/atomicaui/<version>/` folder (archive base64 parts of at most 2 MiB, a manifest and its sidecar hash) and moves `latest.json` unless the version is a backport; rebuilding the site stays a manual **Unpublish → Publish** in Make settings. `add`, `upgrade` and `status` download over credential-free HTTPS, verify every part and file, check local vendor edits first, merge the library's runtime dependencies into `package.json` and apply the release's breaking-change fixes. A team clone gets its own task branch, a pull request and the review pages; a solo Make file (`--file KEY`) gets one durable save with minimal theme and provider wiring, resumable with `--resume`. See [AtomicAUI site releases and installs](REFERENCE.md#atomicaui-site-releases-and-installs).
- `team merge --force --reason "<text>"` merges your own pull request without an approval from someone else. Repo admins only (`TEAM_FORCE_NOT_ADMIN`), the reason is required (`TEAM_FORCE_NO_REASON`), and it still needs no requested changes, a passing build (`--no-build-check` is refused: `TEAM_FORCE_NEEDS_BUILD`) and an up-to-date branch. When GitHub's own branch protection requires an approving review, it stops with `TEAM_FORCE_PROTECTED` and writes no receipt; it never overrides that protection. The reason goes into the squash commit's body and a private receipt in `~/.figma-cli/merge-receipts/`. The `figma-make-team` skill maps "merge it anyway" and asks for the reason in plain words.
- Auto listener: a result that opened a Lavish page for the designer (`team review --lavish`/`--app`) carries `listen` with the `lavish-axi poll` commands, repeated on stderr, and the `figma-make-team` skill has the agent start them at once as tracked background jobs and restart them until the designer ends the session. The review page says what to type to the agent if Lavish shows that nobody is listening.
- `make deploy --file KEY [--dir CLONE]` deploys GitHub `main` from a local clone into a team-mode Make file; only admins of the repo (read through `gh`) may run it. The default dry run checks every guard (team mode, admin, a clean `main` equal to `origin/main` that came from a merged pull request, frozen install and build, an idle git-mode Make with a saved version and nothing pending, and Make's saved tree equal to the last `make-deploy/<n>` tag's `mainTree`, which refuses Make-ahead edits) and writes a digest-bound plan. Binary, large, LFS, root-level new or deleted files, submodules and symbolic links are refused; `.npmrc` and `.figma/design-context/` are never deployed, and Make keeps its team marker when `main` has none. `--apply PLAN` re-plans and requires the same digest, commit and free tag number, writes lockfiles first and the root `package.json` last through the durable client-VFS writes, saves the version `deploy <sha7>` (a first deploy, with every entry file new to Make, saves `deploy <sha7> (batch 1)` first and then this one with the entry files), checks the whole project root against `main`, writes a private `figma-cli/make-deploy-receipt@1` under `~/.figma-cli/deploys/` and pushes the annotated tag `make-deploy/<n>` (its message ends with the receipt's public JSON). `--verify RECEIPT` reloads the tab and confirms the deployed version and tree, finalising an uncertain receipt and pushing a missing tag; `--resume` and `--abort` finish or undo a deploy interrupted before its save, and a save whose outcome is unknown is never retried. The `figma-make-team` skill maps "deploy", "what would deploy change" and "is the deploy done".
- `figma-cli team start|save|sync|conflicts|pr|merge|status`, the plain-language git layer for a team-mode project's local clone, plus the `figma-make-team` skill that maps designer phrases to it. Work stays on the caller's own `<gh-login>/<slug>` branch; every push names an explicit refspec and is refused for `main` or anyone else's branch; the only forced push is `--force-with-lease` on an exact sha. `save` blocks secret-like files and token-looking content (path and line only) and files over 50 MB, runs the project's `format` and `build` scripts, commits and pushes; a push refused for newer work on GitHub (`TEAM_PUSH_REJECTED`) points at `sync`, and one refused by a GitHub rule (`TEAM_PUSH_BLOCKED`) quotes GitHub's reason and undoes the unsent local commits with `reset --soft`, keeping the files, so removing the flagged content and saving again (or syncing, when a sync had rebased saves GitHub already has) works. `sync` commits locally, brings in newer saves of the branch from GitHub (another computer, or a push that failed after an earlier sync), rebases onto `origin/main` and pushes with a lease; conflicts are auto-resolved only for `pnpm-lock.yaml` (regenerated after taking `main`'s) and identical hunks, otherwise the rebase is aborted and the file, the other pull request and its author are reported. A rebase the verbs did not start is never continued, skipped or pushed (`TEAM_OPERATION_IN_PROGRESS`). `start --save-first` on `main` checks the changes before creating the branch. `pr` opens a pull request into `main` with a template and requests reviews from the `areas` map in `.figma-cli/project.json`. `merge` squash-merges only a pull request whose current head commit is approved by someone other than its author and the person merging, with a green build (GitHub checks, or when there are none the project's `build` script run locally on the exact head; with neither it refuses unless `--no-build-check`) and up to date with `main`, then deletes the branch and returns to `main`.
- `figma-cli team reviews|review|comment|approve|request-changes|feedback|address`, a cross-review flow for designers, with the phrases added to the `figma-make-team` skill. `reviews` lists open pull requests by others that request you or that you have not reviewed at their current head. `review <pr|login>` checks the head out detached in a git worktree at `.figma-cli/reviews/pr-<n>` (git-excluded), installs with `--ignore-scripts --ignore-pnpmfile`, summarises files, line counts and saves, and with `--lavish` opens a line-mapped change page (and the `make start` design build when present) in Lavish; `--app` also builds the app with an inlined `vite build --base ./`, which runs the pull request's build config and so is never automatic. `comment` posts a line comment when the target (file and line, a review-page locator, or an element's `data-source`) is a changed line, otherwise a general comment quoting it. `approve` and `request-changes` post as the reviewer's own gh login on the commit they reviewed, refuse the reviewer's own pull request (`TEAM_SELF_REVIEW`) and a review copy older than GitHub's head (`TEAM_REVIEW_OUTDATED`). Every verb that commits, switches or pushes refuses to run in a review copy (`TEAM_REVIEW_COPY`). `feedback` and `address` show the author the reviews and comments and take them back to their own branch with a to-do list.
- `make clone OWNER/REPO [dir]` (or `make clone --file KEY [dir]`, which takes the repo from the Make file's team marker), `make install`, `make pull` and `make dev` run a team-mode project locally from GitHub `main`. Clone uses `gh repo clone … -- --branch main` with your own login and stores no tokens. Install checks the toolchain against `.mise.toml`, `engines` and `packageManager`, warns on a committed `.npmrc` credential (path and line only), refuses any `@make-kits/*` dependency with the fix (vendor the kit by pull request), never copies Make's `.npmrc`, and runs a frozen, script-free pnpm install (`pnpm install --frozen-lockfile --ignore-scripts`; a repo without `pnpm-lock.yaml` or with another `packageManager` refuses). Pull fast-forwards `main` only, refuses local commits on `main` and uncommitted tracked changes, and reinstalls only when `pnpm-lock.yaml` changed. Dev runs `pnpm run dev` from `scripts.dev` (refusing without one), prints the local URL and stays in the foreground; agents run it in the background and poll the URL.
- `make mode team --repo OWNER/REPO` and `make mode solo` toggle team mode. They are the only commands that add or remove `.figma-cli/project.json` (every other write refuses that path with `MAKE_MARKER_RESERVED`), and they skip the team-mode write gate for that one path only. Each writes or deletes just the marker, saves it as its own Make version (with `--first-version` for a never-saved file), reloads the Make tab to verify the saved tree, sandbox and client VFS, and writes a receipt to `~/.figma-cli/mode-receipts/`. They refuse other pending or unsaved paths, a marker for another file or repo, and no-ops. `solo` warns, requires an admin of the marker's repo (read through `gh`, GET only) and `--yes-turn-off-team-mode`, and drops the local repo link. Make does not list `.figma-cli/` paths as pending, so the save is checked as a tree against the saved version.
- `make write`, `make delete` and `make save-version` accept `--first-version` for a git-mode Make file that has never been saved, which they otherwise refuse. Make lists no pending files before its first version and its sandbox commits every write, so `save-version --first-version --since <commit>` takes the sandbox head that `make status` reported before the writes. It requires the expected paths to equal exactly the working copy's difference from that commit, calls Make's own `createVersion`, and then checks that Make reports the new baseline with no pending changes and that the saved tree equals the working tree it checked. The flag is refused once the file has a saved version, and `--since` is refused without it.
- Read-only `make status --file KEY [--repo OWNER/REPO]` reports Make's saving mode, saved version, pending changes, the saved tree SHA read from the sandbox's own git objects (exact `100755`/`100644` modes, loose or packed) and the working-copy tree SHA over a project-root inventory that honours `.git/info/exclude` and `.gitignore` and never reads `.npmrc`. It detects solo, team, ambiguous or invalid mode from a committed `.figma-cli/project.json`. With `--repo`, it reads GitHub through `gh` GET requests: `main`'s tree, the latest `make-deploy/<n>` tag and receipt base, the relation (`in-sync`, `make-ahead`, `git-ahead`, `diverged`, `no-base`), commits on `main` not from a merged PR, the caller's repo permission (admin may deploy) and whether Make's Push would overwrite commits not made by Make. LFS paths are compared outside the tree join. Exit codes: 0 clean, 1 unreadable, 2 attention.
- Every Make write (`write`, `delete`, `save-version`, `sync` and the session-only `replace`, `create`, `import`, `remove`) refuses in team mode (`MAKE_TEAM_MODE`), on an invalid marker, and in ambiguous mode (a repo from `--repo` or from the link `make status --repo` records in `~/.figma-cli/make-repos.json`, with no marker) unless `--solo` is passed.
- The filesystem bridge may list the project root `code` (listing only).

- `make export-delta` emits saved Make component changes in the workspace `intake-make-delta` path format. `make sync` writes digest-bound dry-run plans and applies explicit workspace-to-Make requests through durable writes, version save, drift verification and receipts, writing the after-VENDOR.json beside the receipt. Export-delta flags files whose workspace copy also changed as conflicts.
- Git-mode `make write`, `make delete`, and `make save-version` use Make's client VFS and its own version operation, with hash checks, backups, editor/tree/sandbox agreement, an exact pending-file gate, and version receipts. Snapshot-mode files are refused. Live scratch proof survived a fresh sandbox reload.
- Read-only `make drift` checks a complete vendor inventory, including hidden files, against VENDOR.json, reports byte counts and SHA-256, and fails on drift, missing evidence or pending/unverified persistence. An optional external receipt pins the manifest and saved git SHA.

### Changed

- `make deploy`'s marker and dependency refusals say what differs and what to do next; the guard's decisions and error codes are unchanged. `DEPLOY_MAKE_STATE` for `.figma-cli/project.json` names the copy that differs from the saved version (the open tab's file store or the sandbox), each copy's size and git hash (the saved copy by hash only, never content), the reported unsaved paths, and the next step: reload the Make file when exactly one copy differs, stop and report when both differ or Make has no saved version. The JSON error carries `marker`, and `make mode` refuses with the same text. When the only make-ahead or unsaved paths are `package.json` and lockfiles and `package.json` changed in its dependency lines alone, `DEPLOY_MAKE_AHEAD` prints those lines (`vite ^8.0.5 -> ~8.1.7`) and says Make changed it itself: bring it into `main` through a pull request, then use the reviewed override. `make status` reports `marker: { tab, sandbox, saved, agree }` with an attention item when the copies differ, and `make.unsavedPaths`, the unsaved paths by content. See REFERENCE.md, "Deploying main to Make" and "Make project status and solo/team mode".
- Sandbox reads that do not depend on each other now overlap, at most 8 at a time, instead of running one after another: the batched remote reads of `make atomicaui release`, `add` and `upgrade`, and the saved version's tree read behind `make status`, version saves and durable writes. A solo `add`/`upgrade` also reads its app files' current content in batches instead of one operation per file. A sandbox request costs about 0.33 s, so 6 reads took 2.0 s one after another and 0.33 s together. Results keep their order and the same error is reported; writes, deletes, saves and their checks still run one at a time in the same order.
- `make write`, `make delete` and `make deploy` no longer open (select) the file in Make's editor to verify it. Selecting collapsed every unrelated folder, and the next tree scan re-expanded them one by one; on a scratch Make file with 11 folders an edit went from 9.3 s to 1.7 s and a new file from 5.3 s to 2.7 s. The client VFS, session sandbox and file tree must still agree byte for byte before and after each write, so the usual result is now `verification: "tree-vfs-sandbox-matched"`, with no wait for an editor. The editor buffer is compared as well (`editor-tree-vfs-sandbox-matched`) only when that file is already the mounted editor. `--vendor-tree-fallback` is still accepted for `src/vendor/atomic-aui/` paths but no longer changes acceptance, and `tree-vfs-sandbox-vendor-matched` is no longer reported.
- `make deploy` writes the entry files (`src/App.tsx` and `src/main.tsx` by default; `--entry <path>` on the dry run) last, and every other file in import order (a file's local imports before the file), so Make never compiles a half-written app or an importer without its module. A first deploy saves everything else first and then the entry files; an existing app has its entry files replaced by an unwired placeholder while it is updated and wired back last. Receipts from the old order still resume in the order they recorded. Live Make behaviour is unverified.
- `make drift` inventories large vendor trees in bounded renderer batches and checks `generated.manifest.json` against the full generated tree when present.
- Make mode detection reads direct provider props so large unrelated React state no longer hides snapshot or git mode.
- Make writes (`make replace`, `create`, `import`, `remove`) are session-only: they reach the open session's working copy and are lost when the file is reopened unless saved in Make, which figma-cli never does. They now refuse unless `--session-only` is passed, and report `persistence: "session-only"` with `verification: "session-readback-matched"` or `"session-delete-accepted"` instead of `server-acknowledged` / `acknowledged`, which wrongly implied a save. Import errors list `sessionWrites` instead of `acknowledged`. Docs, the figma-make skill and help text say that reads (`read`, `files`, `verify`) see the same working copy

- `npm test` no longer writes to a connected Figma file. The extract → instantiate roundtrip test, which adds and removes a page in the live file, runs only with `FIGMA_CLI_LIVE_TESTS=1`

## 2.2.5 (2026-09-26)

### Fixed

- The daemon is only restarted when it runs an older version than the CLI. With two installs of different versions (global and project-local) they no longer restart each other on every command; the newer daemon stays

## 2.2.4 (2026-09-26)

### Fixed

- After an update the old background daemon kept serving `render-batch` and `eval` with the previous version's code until it idled out. The daemon now reports its version and figma-cli restarts it when it does not match
- `render '<Instance component="Card" />'` and `render-batch` with instances place the instances directly on the page instead of failing with "must start with <Frame>"

### Changed

- The agent rules and the `eval` output limit point to `figma-cli verify <id> --scale 2` for a sharper screenshot

## 2.2.3 (2026-09-26)

### Added

- `render --file ui.jsx` and `render-batch --file frames.json` read the JSX from a file, so long or generated layouts need no shell quoting
- Text layers take `name="..."` and `decoration="strikethrough|underline"`
- `<Text>` and `<Instance>` accept `position="absolute" x y` like frames do
- Bare numbers such as `x=48` are read as numbers
- `<Instance tint="#hex|var:name">` recolors the vectors inside an instance, for example an icon per state

### Changed

- Icons load with one request per icon set and are cached on disk in `~/.figma-ds-cli/icons`, so a flaky network no longer turns them into placeholders
- When an icon cannot be loaded, render says so in a `note:` line instead of silently drawing a square
- Frames with auto-layout keep strokes out of the layout, like the Figma editor. Children with `w="fill"` span the full width inside a bordered card

## 2.2.2 (2026-09-25)

### Added

- Images from the web in `render`: `image="https://..."` on frames and rectangles and `<Image src="https://..." />`. figma-cli downloads the file itself, so it also works while a plugin with network restrictions is open in the file
- A lone `<Rectangle ... />` is accepted as the outermost element of `render`
- Text in a column with `items="center"` is centered automatically. `align` still wins
- The daemon loads all pages in the background right after connecting, so the first command in a large file does not wait for page loading
- The agent rules explain images and absolute positioning and clipping

### Fixed

- `<Image>` `<Rect>` `<Ellipse>` and `<Slot>` were dropped when a quoted value contained a `/` (for example a URL)
- The live test scripts remove their pages when they finish

## 2.2.1 (2026-09-25)

### Added: new versions reach users without extra steps

- figma-cli tells you once a day when a newer version is on npm, with the command to update. The hint goes to stderr so scripts that read stdout are not affected. Turn it off with `FIGMA_CLI_NO_UPDATE_CHECK=1`
- `figma-cli connect` writes `AGENTS.md` into a project folder that has none yet (a folder with `.git` or `package.json` or `CLAUDE.md` or `.cursor`). It never writes into the home folder or a folder that is not a project

## 2.2.0 (2026-09-25)

### Added: AI agents finish Figma tasks in fewer calls

- `render --page "Name"` and `render-batch --page "Name"` render on that page and create it when missing
- `render` prints the structure it built (sizes and layout and padding and bound variables and which component each instance uses)
- `<Instance component="Button" variant="size=large" text="Save" />` finds a component on any page and picks the variant and relabels it
- `effectStyle="..."` on frames and `textStyle="..."` on text
- `render-batch --variant-set Button` turns frames named `prop=value, prop=value` into one component set
- `eval` helpers: `$page` `$var` `$bind` `$style` `$component` `$instance` `$fontSafe` `$describe`
- Fonts that are not installed are swapped to Inter so instances can be relabelled and moved into frames
- `init-agent` rules carry a version marker and `connect` refreshes an outdated AGENTS.md

### Changed

- `eval` output to a pipe is compact JSON capped at 20,000 characters. A terminal still gets indented JSON

### Fixed

- `pt` `pr` `pb` `pl` on the outermost frame were ignored
- `instantiate` hung forever on a library key that was never published
- The live roundtrip test left fixture pages in the connected file


## 2.1.1 and 2.1.2 (2026-08-12)

### Fixed — auto-layout

The recurring "auto-layout is behaving weirdly" reports had one root cause:
identical JSX was laid out by **different code** depending on where it sat and
which command created it. `render` chose between three implementations (the JSX
parser, a "fast path", and the external `figma-use` binary), `render-batch`
always used the parser, and the parser's root and nested branches disagreed with
each other. A live harness that renders the same JSX through both commands and
diffs the resulting node trees by numbers found **9 of 10 cases differing**.

- **A Frame without `flex` is now a column at every depth.** It used to be a
  column at the root and a **row** when nested — the layout direction silently
  flipped with nesting depth.
- **Nested frames no longer center their children by accident.** A frame without
  an explicit `flex` was treated as a row for alignment, so plain wrapper frames
  set `counterAxisAlignItems = CENTER` and quietly centered titles and cells.
  Alignment now resolves through one shared helper: rows center their cross axis
  (icon+text in a row), everything else reads top-left, at every depth.
- **A fill child in a hugging parent no longer collapses to 1px.** Figma's UI
  disables "fill container" when the parent hugs that axis; the Plugin API
  accepts it and resolves it to nothing. Combined with the 1px seed introduced
  for dividers, an ordinary `<Frame w="fill" h={20}/>` inside a hug-width parent
  came out **1px wide and invisible**, with no error anywhere. The 1px seed is
  now reserved for dividers (what it was built for), and `render` /
  `render-batch` print an explicit warning naming the child, the parent and the
  axis. The warning is silent for the legitimate case — a divider filling the
  height of a hug-height row, where the text siblings set the height.
- **`minW` / `maxW` / `minH` / `maxH` actually work.** They were in the
  known-prop list but were never emitted — a silent no-op, like `stretch` before
  it. They now apply to root frames, nested frames and text, guarded per
  property so an unsupported node type can't abort a render.

### Fixed — eval

- **`eval` accepts top-level `await`.** CDP runs eval code as a script, where a
  bare `await` (and a bare `return`) is a syntax error, so the daemon wraps the
  code in an async IIFE when needed. It decided that with three regexes that
  only looked for `return` — so top-level `await` was never detected at all, and
  `return` was missed unless it sat at the start or right after a `;`. Both
  `let p = 1\nreturn p` and `if (!p) { return x }` came back as a raw
  "Illegal return statement" from inside Figma. Hand-writing
  `(async () => { … })()` was the documented workaround; it is no longer needed.
  The wrapper now asks the JS engine which form compiles (parse-only, nothing is
  executed) instead of guessing, and prefers the expression form so a bare
  `figma.root.name` — or a bare `await figma.getNodeByIdAsync(id)` — still
  evaluates to the value. Already-wrapped code is left byte-identical.

### Changed

- **The CLI loads only the command you invoked.** All 25 command modules were
  imported on every run, and startup dominated: `eval` took ~149ms end to end,
  of which ~108ms was process start plus module load and only ~40ms the actual
  Figma roundtrip. Startup is now **108ms → 70ms**, so `eval` runs in ~102ms —
  about a third off every command. Anything unrecognised (`--help`, an unknown
  command, no arguments) still loads everything, so help output and "did you
  mean" suggestions stay complete. A few commands forward into another module's
  command (`import` hands DESIGN.md work to `tokens import-design-md`); those
  dependencies are declared, and a test regenerates the map from the real
  Commander tree and fails on a missing command, a wrong module or an undeclared
  forward.
- **`node` and `analyze` stopped shelling out.** `node tree/bindings/to-component/delete`,
  `lint` and `analyze colors/typography/spacing/clusters` each carried TWO
  implementations: a native one used in Safe Mode, and an `npx figma-use` spawn
  used in Yolo Mode — so the mode with the faster CDP connection took the slower
  path, after a `curl` subprocess spawned just to detect the mode. They all run
  the native one now, in both modes: **714ms → 149ms** for `lint`, **684ms →
  148ms** for `to-component` (which runs after every component you create).
- `node tree` prints node ids and caps its output at 400 lines (`--limit`),
  naming how many nodes it dropped. Trees of real files run to thousands of
  lines and usually land in an AI's context.
- `node bindings` reads ALL bindings of a property, not just the first. Figma
  hands back an array for fills/strokes, and only `[0]` was read, so every
  binding after the first was invisible. It also uses the async variable lookup
  (the sync one is deprecated) and resolves each variable id once.
- `node to-component` / `node delete` now name what they skipped and why, and
  exit non-zero instead of reporting a silent success for ids that were never
  there.
- **One render path.** `render` no longer shells out to the `figma-use` binary
  and no longer has a separate fast path; everything goes through `parseJSX`,
  which gained the `-x` / `-y` / `--parent` placement options that previously
  only the external renderer supported. One behaviour to reason about, one place
  to fix, and no process spawn per render: **~2.5× faster** (527ms → 206ms per
  frame, measured over the harness's 10 cases).

### New

- **Browser Mode (`figma-cli connect --browser`).** A connection mode that never
  patches or modifies the local Figma Desktop app. It launches a Chromium-based
  browser (Chrome/Edge/Brave/Chromium) with remote debugging enabled — in a
  dedicated persistent profile so your Figma login survives and your everyday
  browser profile is untouched — waits for you to open a design file, then drives
  it over the exact same CDP path as Yolo Mode (the CDP client already discovers
  the `figma.com/(design|file)` tab, so no other code path changes). For anyone who
  can't or won't modify Figma's signed binary (compliance, no macOS "App
  Management" permission, locked-down machines). Yolo Mode (desktop patch) and Safe
  Mode (plugin) are unchanged.
- **Claude Code plugin + marketplace.** The repo is now installable as a Claude
  Code plugin: `/plugin marketplace add silships/figma-cli` then
  `/plugin install figma-cli@intodesignsystems`. Ships a `figma-cli` skill (the
  condensed operating rules — connect modes, render/JSX, tokens, verify, a11y) so
  Claude Code is fluent with the CLI in any project. Manifests live in
  `.claude-plugin/` (`plugin.json` + `marketplace.json`); the skill lives in
  `skills/figma-cli/`. The CLI itself is unchanged; the plugin only carries the
  know-how (the local Node CLI still does the work).
- **Variable-collection roundtrip.** `figma-cli extract` now captures the file's real variable collections , every variable with its true name, all its modes (light/dark, high-contrast, colour-blind, whatever the system defines) and its alias chains , into a `## Variables` section plus the machine-readable JSON token block. This is the authoritative token layer, not the palette sampled from fills. `figma-cli import` recreates those collections faithfully (modes and aliases included) in any other file, closing the variables roundtrip. Captured in bounded chunks so large systems (thousands of variables) don't time out, and aliases to library/remote variables resolve to their real names.
- **`figma-cli extract --sections variables`** for a variables-only export.

### Fixed

- `extract`: PERCENT line-heights now resolve to absolute px (a Figma "142%" was emitted as a raw `142.85px`, breaking the type scale and re-import).

### Changed

- Variable / collection / mode names and string token values are escaped for markdown tables (`|`, newlines); duplicate collection names are suffixed ` (2)` instead of overwriting each other.

### Tests

- Variable capture, alias resolution, markdown escaping, chunked import and the full extract→import roundtrip are covered by new unit tests (238 total, CI on Node 18/20/22).

## 2.1.0 (2026-06-17)

### New

- **DESIGN.md export (`figma-cli extract`).** Scans every page (no truncation, even on 100k+ node files) and writes a DESIGN.md with the full token map (colors ranked by usage, type scale, spacing, radii, shadows) plus a variant matrix for every component set. Oversized structure trees auto-split into `DESIGN-structure/` so the main file stays AI-context-sized. Roundtrips with `import`.
- **Import from code sources.** `figma-cli import` accepts Tailwind config (`tailwind.config.js`), CSS custom properties (shadcn HSL, Tailwind v4 `@theme`, oklch), W3C / Style Dictionary design-tokens JSON, and Storybook (URL or static build). A prose-DESIGN.md parser imports brand systems written as `**Name** (#hex): role` rows.
- **Reuse, don't rebuild.** Extracted components carry a key→id reuse handle; `figma-cli instantiate <name>` drops a real instance (same-file via id, cross-file via library key) and `spec` surfaces the handle as the recommended path.
- **`figma-cli spec` / `spec --check`.** Reads a component's authoritative spec from the DESIGN.md in code (zero model tokens) and enforces it against a built node (component-set, axes, height).
- **`export dtcg`** , W3C Design Tokens (DTCG) JSON export, so tokens round-trip both ways.
- **Gradient tools.** `gradient extract` rebuilds linear/mesh gradients from an image; `gradient mesh` generates wallpapers from a colour palette with rotating composition styles and optional `--grain` / `--texture`.
- **`variants from`** turns frames/components into a real Variant Set; **`unstack`** non-destructively fixes overlapping top-level nodes.
- **JSX additions:** `<Ellipse>` / `<Circle>` (rings, spinners, donut, pie), `flex="none"` z-stacks, percentage `w`/`h`, `lineHeight` / `letterSpacing` / alignment / truncation, and native Figma effects (`noise`, `texture`, `progressiveBlur`, `glass`).
- **`init-agent`** , one-command Cursor + Claude Code setup (drops `.cursor/rules/figma-cli.mdc`).
- **shadcn `--count`** yields N *distinct*, descriptively-named designs (e.g. buttons, cards) instead of N clones.
- Unknown-prop warnings with suggestions, `justify="between"` on nested frames, custom fonts with full weight scale + fallback, `figma-cli undo`, and `render --verify` / `render-batch --verify`.

### Changed

- `src/index.js` (10.7k lines) split into `src/lib/cli-core.js` and command modules under `src/commands/`. Single render and render-batch share one child generator (batch now supports Icon/Rect/Image/Instance/Slot children, absolute positioning, wrap, strokeWidth, grow).
- All user input interpolated into generated plugin code is JSON-escaped (`Brand's Colors` no longer breaks rendering).
- Daemon reliability: backoff + health check, no blind retry on a healthy connection, self-heal, longer idle window; shadcn components render with sensible variable fallbacks instead of grey-on-grey.

### Fixed

- `hexToRgb` returns null on invalid hex (no silent black fills); stretch + thin-divider cross-axis fill; sane top-left alignment defaults for nested frames; `rowGap` honoured on wrap rows.

## 2.0.0 (2026-02-26)

### New

- **Safe Mode** , plugin-based connection that needs no Figma patching, alongside Yolo (direct CDP). Setup picks the right one.
- **`recreate-url` / `screenshot-url`** , recreate or screenshot a webpage in Figma.
- **Multi-font support** with automatic fallback; **Instance** element in JSX; vertical `render-batch`.
- **`create image`** , import an image into Figma from a URL.

### Changed

- Switched to figma-use render for full JSX support; auto-patch on first `connect`.

### Fixed

- Figma v39+ compatibility (locates the sandboxed execution context); daemon retry + health check; smart positioning for `render` / `render-batch`; auto-layout clipping, sizing and nesting.
