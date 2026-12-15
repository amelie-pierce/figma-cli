---
title: Make Files-tab resolution
description: How Make source commands pick, reuse or open a Files workspace tab, and why titles are not used.
date: 2026-12-15
---

# Make Files-tab resolution

Two "tab" meanings exist. A Figma Desktop tab is a CDP page target per project ([cdp-page-discovery.md](cdp-page-discovery.md)). Inside that page, the newer Make layout has workspace tabs in `nav[aria-label="Editor views"]`: one Browser tab plus any number of Files tabs. This note is about the second kind; the Browser tab is in [browser-tab-preview.md](browser-tab-preview.md) (Updated 2026-10-24).

## Resolving the workspace root

`makeWorkspace` first needs a root element; every later query (nav, `Close Files tab`, header, tree) is scoped to it (`src/make-workspace.js:23`).

1. Legacy `[data-testid="figmake-workspace-container"]`: if present it is the root (exactly one visible; one hidden gives the "hidden or has no layout" error). Old layout behaviour and messages are unchanged.
2. Otherwise (Figma Desktop after 2026-12-15 no longer renders it) the Files workspace is `[data-testid="code-app-files-workspace"]`. With one visible pane, the root is its nearest ancestor (the pane itself first) that contains exactly one visible `nav[aria-label="Editor views"]`, because live inspection did not show whether the nav sits inside the pane or beside it. A level with two or more navs stops the walk.
3. With no visible Files pane (for example the Browser tab is active), a single visible nav anchors the root (its parent), so Files tabs can still be selected or opened.
4. Several visible panes, zero visible panes without a unique visible nav, or one pane with no ancestor containing exactly one visible nav throw `Make workspace is unavailable or ambiguous. Run make ui to inspect this layout.`

(Updated 2026-12-15: new marker; the old marker still takes precedence.)

## Identifying Files tabs

- A Files tab is the sibling button of a `Close Files tab` control (`src/make-workspace.js:52`). Its visible label becomes the selected filename (for example `Inputs.tsx`), so the label is never an identity.
- The active Files pane is proven by a visible `files-workspace-header` and file tree, not by tab styling (`src/make-workspace.js:70`). The DOM exposes no `aria-selected` on these tabs (observed live with `make ui`, 2026-10-13).

## Resolution order for `ensure-code` (`inspect`, `files`, `read`, writes)

1. Legacy Code/Preview radios: use the Code radio (`src/make-workspace.js:11`).
2. A visible Files pane exists: reuse it; expand a collapsed tree with `Show files` (`src/make-workspace.js:72`).
3. Files tabs exist but none is active (for example Browser is active): click the first Files tab in tab order (`src/make-workspace.js:82`). Every Files tab in the page belongs to the page's project, which the guard has already checked by file key, and all show the same source tree, so the first is a deterministic, safe choice.
4. No Files tab exists: report `needsFilesTab`, and `_ensureCode` opens one through **Add workspace tab → Files**, once per operation (`src/make-workspace.js:67`, `src/make-client.js:276`, `src/make-workspace.js:89`).
5. More than one visible Files pane is ambiguous and stops the operation (`src/make-workspace.js:71`).

`_ensureCode` then polls `inspect` until the tree and header are ready (`src/make-client.js:276`). Operations enable focus emulation so hidden Desktop tabs keep updating their virtualized tree (`src/make-client.js:240`).

## Figma behaviour to expect

Clicking a file in the tree (`src/make-tree.js:210`) makes Figma show it in a Files tab next to the active one; a later selection of another file relabelled that same tab rather than adding more (observed live on 2026-10-13: `Inputs.tsx | model.ts | ToggleControls.d.ts` became `Inputs.tsx | aui.ts | ToggleControls.d.ts`). The CLI does not close tabs.

Tests: the `new layout ...` and `Files workspace ...` cases in `tests/make-client.test.js` (fixture option `workspace: true` = old marker, `workspace: 'new'` = `code-app-files-workspace`) (Updated 2026-12-15: named tests instead of line numbers).
