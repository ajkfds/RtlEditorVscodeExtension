'use strict';

// RTL Hierarchy tree view (NavigatePanel equivalent).
//
// VS Code's built-in File Explorer cannot be extended with extra child nodes
// (there is no provider API for it), so the instance hierarchy is rendered in
// its own Custom Tree View placed inside the Explorer container.
//
// The top level is the WHOLE workspace (every .sv/.svh/.v/.vh file found under
// the workspace roots by the server), grouped into folders, not just the
// documents that happen to be open. The tree is lazy: one `rtl/hierarchy`
// request per expanded node, carrying the opaque `expandToken` the server
// issued for that node (no token = the workspace root), so the server never
// has to serialise the whole workspace hierarchy at once and the client never
// builds a path or an index itself.

const vscode = require('vscode');
const path = require('path');

// The server-described form view, loaded defensively: a failure here must not
// stop the tree from working, only the rows that open a form (the Property row).
// The same module `extension.js` uses for auto-connect, so a menu row's form is
// rendered by ONE implementation - a second webview here would be exactly the
// duplication the architecture note forbids.
let uiView = null;
let uiViewLoadError = null;
try {
    uiView = require('./uiView');
} catch (err) {
    uiViewLoadError = err;
}

// ---- native node menu ids (generated from the C# catalog) --------------
//
// The RTL Hierarchy context menu mixes two kinds of row:
//
//   * the ones this extension implements itself (Add Folder, Delete, ...),
//     declared by hand in package.json;
//   * the ones the language server defines (CoreBridge/HierarchyMenuCatalog),
//     declared in package.json too but generated from that catalog by
//     `HierarchyMenuManifest` so the C# side stays the single source of truth.
//
// VS Code has no API to add a view/item/context row at run time, so the second
// group is materialised into package.json and this file only registers an
// implementation per generated command id. That is why the two groups are
// indistinguishable in the menu: both are ordinary `contributes` rows.
//
// Regenerate after changing the catalog (this writes package.json in place -
// there is no manual copy step any more):
//   npm run generate-menu      # == dotnet ...dll --write-hierarchy-menu-manifest
//   npm run check-menu         # fails when package.json is stale
// HierarchyMenuManifestTests / HierarchyMenuManifestSyncTests fail when the two
// drift apart.
const GENERATED_COMMAND_PREFIX = 'systemverilogLsp.hierarchy.';

/**
 * How long a batch of `progress` pushes waits before one redraw.
 *
 * <p>
 * A scan or a walk announces every batch of files / levels, and each
 * announcement makes the client re-fetch the expanded nodes it names. Ten
 * redraws a second reads as continuous while bounding the requests to ten a
 * second however large the workspace is. Completion pushes are NOT delayed (see
 * HierarchyProvider#invalidate): the final state must not wait for a timer.
 * </p>
 */
const INVALIDATION_COALESCE_MS = 100;

// <b>The catalog entry ids are FETCHED, not listed here.</b>
//
// There used to be a hand-written `GENERATED_HIERARCHY_MENU_IDS` array, kept in
// step with the C# catalog by a test. That only works while nothing outside the
// repository adds a row - and the wrapper exists to add rows: a contributed row
// was written into package.json, so VS Code showed it, but the client had never
// registered its command and clicking it reported "command not found".
//
// So the ids are asked for at run time (`--hierarchy-menu-command-ids`), from
// the same catalog package.json was generated from. A row added in the wrapper's
// settings, or in C#, therefore works without touching this file.
//
// The fetch is best-effort and MUST NOT block the view: a session that cannot
// answer yet (the server is still starting) is retried on the first push, and
// until then the menu still works through the QuickPick fallback ("Show Menu…"),
// which needs no registered command.
// Filled by the fetch below; empty until the server answers.
let generatedMenuIds = [];
let generatedMenuIdsFetched = false;

// ---- icons -------------------------------------------------------------
//
// The tree uses the plugin's own SVG assets (copied into icons/) so the view
// matches the desktop editor's NavigatePanel. Each icon ships in a light and a
// dark variant because one fill cannot read on both themes: the light variant
// uses a saturated colour, the dark variant the same hue lifted towards white.
//
// The editor tints its NavigatePanel icons per kind, so the tree colours them
// too instead of leaving every node a neutral grey:
//
//   folder                     #556992  (editor Global.Color_Folder)
//   project                    #925555  (editor Global.Color_Project)
//   package                    #C8A2E0  (violet)
//   header                     #D7BA7D  (gold, include header)
//   systemverilog-document     #3FA08F  (deep teal)
//   verilog-document           #4A8FC0  (deep blue)
//   verilog-header-document    #D7BA7D  (gold)
//
// The server sends a stable icon *name* ("folder" / "project" / "package" /
// "header" / "systemverilog-document" / "verilog-document" /
// "verilog-header-document"); the client maps it onto the two files. An
// unknown name falls back to a codicon so a new server-side kind still renders
// something.
//
// A module / interface instance is NOT listed separately: the editor's
// NavigatePanel draws an instance with the icon of the file that declares the
// instantiated block (VerilogModuleInstanceNode / InterfaceInstanceNode call
// VerilogFileNode.GetIcon), so the server sends a document icon name for
// instances too and the tree matches the desktop one.
const ICON_NAMES = new Set([
    // a workspace directory (editor: FolderNode -> Assets/Icons/folder.svg)
    'folder',
    // a workspace root when several folders are open (editor: ProjectNode ->
    // Assets/Icons/home.svg, drawn in Color_Project)
    'project',
    'package',
    'header',
    'systemverilog-document',
    'verilog-document',
    'verilog-header-document',
]);

// Badges the server can attach to a node (see HierarchyNode.Badge). The client
// ships `icons/<icon>-<badge>(-dark).svg` for each of these, with the overlay
// composited in (exclamation triangle bottom-left for error / warning, shine
// top-right for unsaved edits).
const BADGES = new Set(['error', 'warning', 'dirty']);

// Icons that ship `<icon>-<badge>` variants. Folder / project nodes never
// carry a badge (the editor's FolderNode / ProjectNode do not draw them), so
// they are excluded: asking for "folder-error.svg" would resolve to a missing
// file and VS Code would render no icon at all.
const NO_BADGE_ICONS = new Set(['folder', 'project']);
const BADGEABLE_ICONS = new Set(
    [...ICON_NAMES].filter((name) => !NO_BADGE_ICONS.has(name)));

// ---- label colours ------------------------------------------------------
//
// A node can carry a SEMANTIC label style (HierarchyNode.labelStyle) instead of
// a colour: the server says what the node means, the client decides how to paint
// it. This mirrors how the icons and badges work, and it is the same rule the
// server-described forms follow (UiStyle in C#).
//
// The only value today is "crossProject": the node's instantiation resolves into
// another project (`// @project <name>`), so the module it points at is not part
// of this project's compile set. The desktop editor's NavigatePanel draws those
// labels red, and the tree matches it using the theme's error colour so the
// colour stays readable on light and dark themes.
const LABEL_STYLES = {
    crossProject: 'errorForeground',
};

// codicon fallbacks for names the client does not ship an SVG for.
//
// "module" / "interface" are no longer sent by the server (an instance uses
// the declaring file's document icon), but an older bundled server may still
// report them, so they keep a codicon rather than rendering nothing.
const ICON_FALLBACKS = {
    folder: 'folder',
    project: 'home',
    file: 'file',
    module: 'symbol-module',
    interface: 'symbol-interface',
    package: 'symbol-package',
    header: 'file-code',
    'systemverilog-document': 'file-code',
    'verilog-document': 'file-code',
    'verilog-header-document': 'file-code',
};

/**
 * Resolves a menu-row icon for a QuickPick.
 *
 * The server sends either an icon name that ships in `icons/`
 * ("verilog-document") or a codicon in "$(...)" form. The native
 * view/item/context menu cannot draw an icon at all, so the QuickPick is the
 * only place the extension can show one next to a node-menu row.
 *
 * @param {string|undefined} icon the server-provided icon
 * @param {vscode.Uri|undefined} extensionUri the extension root, for SVG paths
 * @returns {vscode.ThemeIcon|{light: vscode.Uri, dark: vscode.Uri}|undefined}
 */
function resolveMenuIcon(icon, extensionUri) {
    if (!icon) return undefined;

    // "$(trash)" -> ThemeIcon('trash')
    const codicon = /^\$\((.+)\)$/.exec(icon);
    if (codicon) return new vscode.ThemeIcon(codicon[1]);

    // a bare name we ship an SVG for -> light / dark pair
    if (ICON_NAMES.has(icon) && extensionUri) {
        return {
            light: vscode.Uri.joinPath(extensionUri, 'icons', icon + '.svg'),
            dark: vscode.Uri.joinPath(extensionUri, 'icons', icon + '-dark.svg'),
        };
    }

    // unknown name: fall back to a codicon rather than drawing nothing
    return new vscode.ThemeIcon(ICON_FALLBACKS[icon] || 'file');
}

/** One node of the RTL hierarchy tree. */
class HierarchyItem {
    constructor(options) {
        this.label = options.label;
        // 'folder' (workspace folder) | 'file' (workspace file)
        // | 'instance' (building block instance)
        this.kind = options.kind;
        this.uri = options.uri;
        this.detail = options.detail;
        this.startLine = options.startLine;
        this.startCharacter = options.startCharacter;
        this.hasChildren = options.hasChildren;
        // Opaque token the server issued for this node. The client stores it
        // and echoes it back verbatim to expand the node; it never parses it.
        this.expandToken = options.expandToken;
        // readable instance path, used by "Copy Instance Path"
        this.instancePath = options.instancePath;
        // instance path as name segments from the file root; echoed back in
        // rtl/reparse so the server parses the document AS this instance
        // (parameter overrides applied)
        this.instancePathSegments = options.instancePathSegments;
        // URI of the file the instantiation is written in (the parent). The
        // instance path is relative to it, and it is a different file from
        // `uri` (the instantiated module's source).
        this.parentUri = options.parentUri;
        // workspace-relative folder path (informational; expansion uses the token)
        this.folderPath = options.folderPath;
        // ---- presentation metadata, decided by the server ----
        // The client only maps these onto the VS Code TreeItem; it never
        // derives them from `kind` / `hasChildren` itself.
        this.icon = options.icon;
        // Badge composited onto the icon: "error" / "warning" (exclamation
        // triangle, bottom-left) or "dirty" (shine, top-right, unsaved edits).
        // The client resolves icons/<icon>-<badge>.svg, mirroring the editor's
        // NavigatePanel badges. VS Code's iconPath holds one icon and one theme
        // colour, so the overlay is baked into the asset rather than drawn.
        this.badge = options.badge;
        // optional VS Code theme colour id ("errorForeground" /
        // "editorWarning.foreground"), used only when no badge asset exists
        this.iconColor = options.iconColor;
        this.contextValue = options.contextValue;
        this.collapsible = options.collapsible;
        this.tooltip = options.tooltip;
        // Semantic label colour, or undefined for the normal foreground. The
        // server sends a NAME ("crossProject"), never a colour, so the tree
        // follows the user's theme like every other colour in this extension.
        this.labelStyle = options.labelStyle;
        // absolute paths for the file operations (Add / Delete / Open in
        // Explorer), resolved by the server
        this.fsPath = options.fsPath;
        this.dirPath = options.dirPath;
    }
}

/**
 * The scheme of the synthetic URIs used to colour a tree item's label.
 *
 * VS Code cannot colour a `TreeItemLabel` directly: the only way to colour a
 * tree row's text is a `FileDecoration` with a theme colour, and a decoration
 * needs a `resourceUri`. So an item whose label has a semantic style gets a
 * synthetic URI here and the decoration provider answers for it. The URI never
 * reaches the file system - it only exists inside the tree view.
 */
const LABEL_URI_SCHEME = 'systemverilogLsp-label';

/**
 * A stable identity for a hierarchy node, used as the query of its synthetic
 * label URI.
 *
 * VS Code identifies a tree item by its resourceUri when it has one, so two
 * cross-project nodes must not share a URI or the view would collapse them into
 * a single row. The node's own coordinates (instance path, or file + folder) are
 * unique within the tree, and they survive a refresh, which is what the tree
 * needs.
 */
function nodeKey(element) {
    // The instance path alone is not unique across the workspace: two files can
    // both contain "u_leaf". The file the node lives in is part of its identity,
    // so it is part of the key.
    const owner = element.parentUri || element.folderPath || element.uri || '';
    const path = element.instancePath || element.label || '';
    return encodeURIComponent((element.kind || '') + '|' + owner + '|' + path);
}

// ---- read-only result documents ----------------------------------------
//
// A menu row can answer with TEXT instead of an operation: "Simulation Setup
// (files)" lists the top module, the files the simulator would compile and the
// include paths. That text IS the row - the user asked for the list - so it has
// to be shown somewhere readable.
//
// Two earlier designs were both wrong, in opposite directions:
//
//   * `openTextDocument({ content })` opened an UNTITLED document in the ACTIVE
//     column, so the row replaced the file the user was working in with a
//     read-only tab (the reported "my file was replaced" bug);
//   * logging it to the client's OutputChannel hid it - nobody opens that
//     channel on purpose, so the row looked like it did nothing at all (the
//     reported "the file list is not shown any more" bug).
//
// So the text gets its own READ-ONLY document through a content provider, shown
// as a PREVIEW editor BESIDE the working one. Nothing is decided here: the
// server produced the text, and this only paints it where the user can read it.
// Preview + beside is what keeps it from becoming a tab that piles up or that
// hides the file the user came from.
const RESULT_URI_SCHEME = 'systemverilog-result';

/** uri.path -> text, read back by the content provider. */
const resultDocuments = new Map();
let resultDocumentEmitter = null;

/**
 * Registers the content provider that serves a row's text as a document.
 *
 * Idempotent: the provider is process-wide, so a second call is a no-op.
 */
function registerResultDocumentProvider(context) {
    if (resultDocumentEmitter) return;
    resultDocumentEmitter = new vscode.EventEmitter();
    context.subscriptions.push(resultDocumentEmitter);
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(RESULT_URI_SCHEME, {
            onDidChange: resultDocumentEmitter.event,
            provideTextDocumentContent: (uri) => resultDocuments.get(uri.path) || '',
        })
    );
}

/**
 * Shows a menu row's text in a read-only document beside the working editor.
 *
 * @param {string} [title] the row's label, used as the document name
 * @param {string} text the text to show (may be multi-line)
 */
async function showResultText(title, text) {
    // One document per row label, so invoking the same row again REPLACES the
    // previous answer instead of opening a second copy of it.
    const name = String(title || 'result').replace(/[^A-Za-z0-9_.-]+/g, '_');
    const uri = vscode.Uri.from({ scheme: RESULT_URI_SCHEME, path: '/' + name });

    resultDocuments.set(uri.path, text);
    if (resultDocumentEmitter) resultDocumentEmitter.fire(uri);

    const doc = await vscode.workspace.openTextDocument(uri);
    // Preview: the next preview editor replaces it, so repeated invocations do
    // not pile up tabs. Beside: the working file stays where it was.
    await vscode.window.showTextDocument(doc, {
        preview: true,
        viewColumn: vscode.ViewColumn.Beside,
    });
}

class HierarchyProvider {
    /**
     * @param {() => Promise<any>} ensureClient resolves the LSP client
     * @param {(msg: string) => void} [log] optional logger (OutputChannel)
     * @param {() => void} [revealLog] optional: reveal the log output channel
     * @param {vscode.Uri} [extensionUri] root of the extension (for icons/)
     */
    constructor(ensureClient, log, revealLog, extensionUri) {
        this.ensureClient = ensureClient;
        this.extensionUri = extensionUri;
        this.log = log || (() => {});
        this.revealLog = revealLog || (() => {});
        // Synthetic label URIs -> theme colour id. Filled while mapping a node
        // onto a TreeItem and read back by the decoration provider, so the tree
        // only has to hold the pair it needs to paint.
        // Emitted when a decoration may have changed. The decoration itself is
        // derived from the synthetic URI (the colour id rides in its path), so
        // there is no per-node state to keep in step with a refresh.
        this._onDidChangeFileDecorations = new vscode.EventEmitter();
        this.onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;
        // set once we auto-revealed the log for an empty top level, so we do
        // not steal focus on every redraw
        this.revealedLogOnce = false;
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        // ---- per-item view state ------------------------------------------
        //
        // Everything here is keyed by `nodeKey(element)` - the node's own
        // coordinates (kind + owning file + instance path), which survive a
        // redraw. That is what makes "switch to another item and come back" put
        // the view back where it was.
        //
        // The server says what an item IS; this says what the USER did with it.
        // Keeping it client-side is right: it is view state, and the server has
        // no way to know which caret position the user left in a tab.
        //
        // `expandedNodes` holds the ITEMS (so refreshTree can fire them) and
        // `expandedKeys` the matching keys (so getTreeItem can restore the
        // collapsible state). Two collections because the two questions need
        // different things: firing wants the object, restoring wants the key.
        this.expandedNodes = new Set();
        this.expandedKeys = new Set();
        // Caret / selection per item: { anchor, active } in LSP positions.
        // `active` is the caret; keeping the anchor too preserves a selection
        // range, not just a point.
        this.caretByKey = new Map();
        this.lastError = null;
        // set by refresh(): the next top-level fetch asks the server to
        // re-scan the workspace roots from disk (picking up files created or
        // deleted since initialize). Plain expands skip the rescan so the tree
        // does not enumerate the whole workspace on every render.
        this.pendingRescan = false;
        // Branch tokens whose redraw is waiting for the current 100 ms bucket
        // (see invalidate). A SET, not one token: two branches can land inside
        // one bucket and keeping only the last would drop one of them.
        this.pendingInvalidations = new Set();
        // True when a coalesced push named no branch at all, so the redraw is
        // the whole visible tree.
        this.pendingInvalidationWide = false;
        this.invalidateTimer = null;
        // NOTE: there is deliberately NO parse bookkeeping here - no "already
        // parsed" marks, no in-flight map, no per-file chain.
        //
        // Whether a click costs a parse is a question about the DATA LAYER: the
        // parse cache (ParsedDocument.KeyGenerator), the project's dependency
        // generation and the document version all live on the server, and only
        // the server can answer it. A copy of that judgement here could not be
        // right - it cannot see the cache or the generation - and the two
        // copies drifted apart (which is why the same node was parsed over and
        // over while an edited parent kept a stale child marked "done").
        //
        // So the client sends the click's coordinates unconditionally and the
        // server decides; the reply reports what it did. What stays here is only
        // what a UI owns: which node is selected, which are expanded, and where
        // the caret was left.
        //
        // The server pushes rtl/hierarchyInvalidated when the workspace root
        // becomes known (or files change), so the client no longer needs the
        // "retry after N seconds" / "latch once non-empty" timers that used to
        // live here: the redraw is driven by the server.
    }

    /**
     * Re-reads the whole workspace from disk (files created / deleted since the
     * last scan) and redraws the tree. Bound to the view's refresh button.
     */
    refresh() {
        this.lastError = null;
        this.pendingRescan = true;
        this._onDidChangeTreeData.fire(undefined);
        // The root is not in `expandedNodes` (it has no item), so firing it
        // above and the items here covers the whole visible tree exactly once.
        for (const node of this.expandedNodes) {
            this._onDidChangeTreeData.fire(node);
        }
    }

    /**
     * Redraws the tree without touching the disk, for events that only changed
     * the parse result of files already known to the server (e.g. didSave).
     *
     * <p>
     * <b>Every expanded node, not just the root.</b> Firing with `undefined`
     * invalidates the ROOT only, so VS Code re-asks `getChildren(undefined)` and
     * every expanded node below it keeps the children it already fetched. That
     * is enough for "a file appeared / disappeared", but not for "an instance
     * gained a child": the node the user is looking at is several levels down
     * and was never re-requested, so a newly added instance never appeared until
     * the node was collapsed and re-expanded. Measured on a clicked module whose
     * source was edited: the server had the new child, the tree did not show it.
     * </p>
     *
     * <p>
     * The expanded nodes are re-fired individually. VS Code coalesces the
     * events, and a node that is no longer in the tree is simply ignored, so
     * this costs one `rtl/hierarchy` request per expanded node - which is the
     * same work the client does when the user expands them by hand.
     * </p>
     */
    refreshTree() {
        this.lastError = null;
        // A push means the session answered at least once, which is the signal
        // the generated-menu-id fetch waits for (it cannot run before the
        // client exists). Retried here rather than on a timer: a timer would
        // keep firing for the whole session for something that succeeds once.
        if (this.onSessionReady) {
            try { this.onSessionReady(); } catch (e) { /* never break a redraw */ }
        }
        this._onDidChangeTreeData.fire(undefined);
        // The root is not in `expandedNodes` (it has no item), so firing it
        // above and the items here covers the whole visible tree exactly once.
        for (const node of this.expandedNodes) {
            this._onDidChangeTreeData.fire(node);
        }
    }

    /**
     * Applies one `rtl/hierarchyInvalidated` push.
     *
     * <p>
     * <b>A push names a branch now, so the whole tree is not re-fetched.</b> The
     * server reports the expand token of the node whose children are known
     * (`expandToken`) and of the node whose child list changed
     * (`parentExpandToken`). Only the expanded nodes that match are fired, so a
     * level landing deep in one branch does not re-request every other expanded
     * node - which is what made a walk of a large design cost a request per push
     * per expanded node.
     * </p>
     *
     * <p>
     * <b>Progress pushes are coalesced in 100 ms buckets; completion is not.</b>
     * A scan or a walk announces every batch, and each announcement used to cost
     * a redraw. Coalescing bounds that to ten redraws a second. The bucket is a
     * SET of tokens, not a single pending token: two different branches can land
     * inside one bucket, and keeping only the last would silently drop one - the
     * node that was skipped then stays empty until something else happens to
     * redraw it.
     * </p>
     *
     * <p>
     * A push with no token at all is the wide case (a scan, a save, a project
     * change): nothing narrower than "everything" is being said, so the whole
     * visible tree is redrawn.
     * </p>
     *
     * @param {{reason?: string, expandToken?: string, parentExpandToken?: string, progress?: boolean}} params
     */
    invalidate(params) {
        const progress = params && params.progress === true;
        const tokens = new Set();
        if (params && params.expandToken) tokens.add(params.expandToken);
        if (params && params.parentExpandToken) tokens.add(params.parentExpandToken);
        const wide = tokens.size === 0;

        if (!progress) {
            // Completion: flush whatever is pending for this push and redraw
            // now. Delaying the final state is what made the tree look like it
            // caught up only after everything had finished.
            this.pendingInvalidations.clear();
            if (this.invalidateTimer) {
                clearTimeout(this.invalidateTimer);
                this.invalidateTimer = null;
            }
            this.applyInvalidation(tokens, wide);
            return;
        }

        for (const token of tokens) this.pendingInvalidations.add(token);
        if (wide) this.pendingInvalidationWide = true;

        if (this.invalidateTimer) return;
        this.invalidateTimer = setTimeout(() => {
            this.invalidateTimer = null;
            const pending = new Set(this.pendingInvalidations);
            const pendingWide = this.pendingInvalidationWide;
            this.pendingInvalidations.clear();
            this.pendingInvalidationWide = false;
            this.applyInvalidation(pending, pendingWide);
        }, INVALIDATION_COALESCE_MS);
    }

    /**
     * Fires the tree-change events for one coalesced set of branch tokens.
     *
     * @param {Set<string>} tokens expand tokens the server named
     * @param {boolean} wide true when the push named no branch at all
     */
    applyInvalidation(tokens, wide) {
        this.lastError = null;
        if (this.onSessionReady) {
            try { this.onSessionReady(); } catch (e) { /* never break a redraw */ }
        }

        if (wide) {
            this._onDidChangeTreeData.fire(undefined);
            for (const node of this.expandedNodes) {
                this._onDidChangeTreeData.fire(node);
            }
            return;
        }

        // Only the expanded nodes whose token the server named. A node the user
        // has not expanded has no cached children to refresh, and firing it
        // would only make VS Code ask for a level nobody is looking at.
        for (const node of this.expandedNodes) {
            if (tokens.has(node.expandToken)) {
                this._onDidChangeTreeData.fire(node);
            }
        }
    }

    /**
     * Remembers the caret / selection the user left in an item, or forgets it
     * when the editor is not showing that item any more.
     *
     * @param {any} element the hierarchy item the editor is showing
     * @param {{anchor: any, active: any}|null} selection LSP positions, or null
     *   to forget the entry
     */
    rememberCaret(element, selection) {
        if (!element) return;
        const key = nodeKey(element);
        if (!selection) {
            this.caretByKey.delete(key);
            return;
        }
        this.caretByKey.set(key, {
            // Plain { line, character } pairs: a vscode.Position cannot be
            // compared with the server's positions, and this map outlives the
            // editor that produced them.
            anchor: { line: selection.anchor.line, character: selection.anchor.character },
            active: { line: selection.active.line, character: selection.active.character },
        });
    }

    /**
     * The caret / selection remembered for an item, or null.
     *
     * @param {any} element the hierarchy item about to be opened
     * @returns {{anchor: {line: number, character: number},
     *            active: {line: number, character: number}}|null}
     */
    caretOf(element) {
        if (!element) return null;
        return this.caretByKey.get(nodeKey(element)) || null;
    }

    /**
     * Remembers which item the editor is currently showing, so a caret move can
     * be filed under it.
     */
    setActiveItem(element) {
        this.activeItem = element || null;
    }

    /**
     * Tells the server which node the user is now looking at, then redraws the
     * tree.
     *
     * <p>
     * <b>This is a UI call, not a parse decision.</b> It reports the click and
     * lets the server decide whether that costs a parse: the parse cache, the
     * project's dependency generation and the document version are all
     * server-side, so the answer can only be computed there. Sending it
     * unconditionally is therefore correct - the server skips the duplicate and
     * still answers with the fold ranges and the parse key.
     * </p>
     *
     * <p>
     * The same call arrives several times for one click (selection, expand and
     * the item's command) and again after the redraw moves the selection. That
     * is harmless now: each call is a cheap request whose expensive part the
     * server declines to do. No client-side gate, and none of the state it
     * needed, is required.
     * </p>
     *
     * @param {any} node the hierarchy node the user clicked
     * @param {string} uri the file to parse
     * @param {string[]} [instancePathSegments] instance chain, when the node is
     *   an instance (the server then applies the parameter overrides)
     * @param {string} [parentUri] the file the instance chain starts at
     * @param {boolean} [force] the user explicitly asked for a re-parse, so the
     *   server must not answer "nothing changed"
     */
    async reparseAndRefresh(node, uri, instancePathSegments, parentUri, force) {
        if (!uri) return;
        try {
            const client = await this.ensureClient();
            if (!client) return;

            // When the node is an instance, ask the server to parse the
            // document AS that instance: the parameter overrides written at the
            // instantiation are then applied, exactly like the editor (which
            // opens the instance, not the file). The instance path is relative
            // to the file the instantiation is written in (parentUri), which is
            // a different file from `uri` (the instantiated module's source).
            // Without the segments the server does a plain file parse.
            const params = { uri };
            if (Array.isArray(instancePathSegments) && instancePathSegments.length > 0) {
                params.instancePathSegments = instancePathSegments;
                if (parentUri) params.parentUri = parentUri;
            }
            if (force) params.force = true;

            const result = await client.request('rtl/reparse', params);

            // Fold the blocks that are NOT the one just selected, so a file
            // with several modules opens with only the relevant one expanded.
            // The server decides which (it is parse knowledge); this only
            // performs the fold.
            await applyFoldRanges(uri, result && result.foldRanges, this.log);

            // The reply says what the server decided. Logged, not acted on:
            // acting on it here would be the client making a parse decision
            // again (e.g. "no change, so skip the redraw"), and the redraw is
            // what keeps the tree describing the node the user clicked.
            if (result && result.parseKey) {
                this.log('reparse: ' + (force ? 'forced' : 'clicked') + ' -> ' + result.parseKey);
            }
        } catch (e) {
            this.log('reparse ERROR: ' + (e && e.stack ? e.stack : e));
        }
        this.refreshTree();
    }

    /**
     * Redraws the tree once the LSP session is ready.
     *
     * <p>
     * The view is created as soon as the extension activates, which can be
     * before the client has started: the first fetch then comes back empty.
     * The server also pushes <c>rtl/hierarchyInvalidated</c> when it infers a
     * workspace root, so this is only the "session just became ready" nudge.
     * </p>
     *
     * <p>
     * Deferred with setTimeout(0): this is called from inside the LSP
     * initialize promise chain, and getChildren awaits ensureClient() (the same
     * promise). Firing the tree change synchronously would make the re-fetch
     * wait on a promise that only resolves after the current callback returns.
     * </p>
     */
    refreshIfEmpty() {
        setTimeout(() => this.refresh(), 0);
    }

    /**
     * Maps a server descriptor onto a VS Code TreeItem.
     *
     * The server decides the icon, contextValue, collapsible state, tooltip and
     * the absolute paths; this method only translates them into the VS Code
     * types. The only client-side special case is the file icon: a real
     * `resourceUri` gives the proper file-type icon, which the server cannot
     * express as a ThemeIcon id.
     */
    getTreeItem(element) {
        // The server says whether the node HAS children ("collapsed" or "none").
        // What the user did with that (expanded or not) is per-item view state
        // and is remembered here, so switching away from an item and back does
        // not silently collapse everything the user had opened.
        const canExpand = element.collapsible === 'collapsed';
        const expanded = canExpand && this.expandedKeys.has(nodeKey(element));
        const collapsible = !canExpand
            ? vscode.TreeItemCollapsibleState.None
            : expanded
                ? vscode.TreeItemCollapsibleState.Expanded
                : vscode.TreeItemCollapsibleState.Collapsed;
        const item = new vscode.TreeItem(element.label, collapsible);

        // Give EVERY node an explicit, stable id.
        //
        // VS Code derives a tree item's identity from `id`, else `resourceUri`,
        // else the LABEL. Without an explicit id, two nodes with the same label
        // under different parents are the same item to VS Code: it keeps ONE
        // expansion state for them and paints them from one TreeItem.
        //
        // Measured: one file declaring modA/modB/modC, instantiated as u_a/u_b/u_c
        // from another file - the three rows shared one expand state and one
        // highlight, because they were resolved as "the same item" once the
        // parent's label was the same. `nodeKey` is the tree's own identity
        // (kind + owning file + instance path), so it is exactly right here, and
        // it is what `expandedKeys` / `caretByKey` already use.
        item.id = nodeKey(element);

        if (element.contextValue) item.contextValue = element.contextValue;
        if (element.tooltip) item.tooltip = element.tooltip;
        if (element.detail) item.description = element.detail;

        // The server decides the icon name, the badge (error / warning / dirty)
        // and (as a fallback) a theme colour id.
        const iconColor = element.iconColor
            ? new vscode.ThemeColor(element.iconColor)
            : undefined;

        const iconPath = this._resolveIconPath(element.icon, element.badge, iconColor);
        if (iconPath) item.iconPath = iconPath;

        // Label colour. VS Code has no "set the label colour" API: a tree row's
        // text can only be coloured through a FileDecoration, and a decoration
        // needs a resourceUri. So a styled item gets a synthetic URI (it never
        // touches the file system) and the provider below answers for it. The
        // label itself stays a plain string, which VS Code prefers over the URI.
        //
        // The URI must be UNIQUE PER NODE: VS Code derives a tree item's identity
        // from resourceUri when no explicit id is given, so one shared URI would
        // make every cross-project node the same item (the tree would show one
        // row and expand it instead of the real ones). The node key therefore
        // goes into the query.
        const labelColor = this._resolveLabelColor(element.labelStyle);
        if (labelColor) {
            item.resourceUri = vscode.Uri.from({
                scheme: LABEL_URI_SCHEME,
                path: '/' + labelColor,
                query: nodeKey(element),
            });
        }

        // Default click action: open the node's own file. For an instance the
        // server sends the instantiated module's source as `uri` (matching the
        // editor's NavigatePanel), so clicking "AAA" under PartialAssign.sv
        // opens moduleSample.v, not PartialAssign.sv.
        if (element.kind === 'file') {
            item.command = {
                command: 'systemverilogLsp.openHierarchyNode',
                title: 'Open',
                arguments: [element],
            };
        } else if (element.kind === 'instance') {
            item.command = {
                command: 'systemverilogLsp.revealInEditor',
                title: 'Reveal in Editor',
                arguments: [element],
            };
        }
        return item;
    }

    /**
     * Maps the server's icon name + badge onto a VS Code icon.
     *
     * The plugin's own SVGs are shipped in icons/ (light + dark variants) so
     * the tree matches the desktop editor. A node the server flagged as error /
     * warning / dirty resolves `icons/<icon>-<badge>.svg`, which has the
     * NavigatePanel overlay (exclamation triangle bottom-left / shine top-right)
     * composited in - VS Code's iconPath cannot draw an overlay, so the badge is
     * part of the asset. `icons/<icon>.svg` is used when no badge applies.
     *
     * When the name has no shipped SVG (a kind added on the server later) a
     * codicon is used, which still carries the theme colour fallback.
     */
    /**
     * Maps a server-sent label style name onto a VS Code theme colour id, or
     * undefined when the node has none.
     *
     * The server never sends a colour, only the meaning (`crossProject`), so the
     * tree stays theme-aware and a new style is a one-line addition here.
     */
    _resolveLabelColor(labelStyle) {
        if (!labelStyle) return undefined;
        return LABEL_STYLES[labelStyle];
    }

    /**
     * Answers the decoration that colours a tree row's label.
     *
     * The URI was minted by getTreeItem() for a node with a semantic style; the
     * colour id rides in its path, so the provider needs no lookup and no state
     * that could go stale after a refresh.
     */
    provideFileDecoration(uri) {
        if (!uri || uri.scheme !== LABEL_URI_SCHEME) return undefined;
        const colorId = decodeURIComponent(uri.path.replace(/^\//, ''));
        if (!colorId) return undefined;
        return { color: new vscode.ThemeColor(colorId) };
    }

    _resolveIconPath(iconName, badge, iconColor) {
        if (iconName && ICON_NAMES.has(iconName) && this.extensionUri) {
            // Only icons that actually ship a badge variant may take one; a
            // missing file would leave the node without any icon.
            const decorated = badge && BADGES.has(badge) && BADGEABLE_ICONS.has(iconName)
                ? iconName + '-' + badge
                : iconName;
            return {
                light: vscode.Uri.joinPath(this.extensionUri, 'icons', decorated + '.svg'),
                dark: vscode.Uri.joinPath(this.extensionUri, 'icons', decorated + '-dark.svg'),
            };
        }
        const codicon = ICON_FALLBACKS[iconName] || iconName || 'file';
        return new vscode.ThemeIcon(codicon, iconColor);
    }

    async getChildren(element) {
        try {
            this.log('getChildren: ' + (element === undefined ? '<root>' : element.kind + ':' + element.label));
            const client = await this.ensureClient();
            if (!client) {
                this.log('getChildren: no client');
                return [];
            }

            if (element === undefined) {
                // top level: the whole workspace (folder tree + files). No
                // expandToken means "the workspace root".
                const params = {};
                // A window that has no folder open ("File > Open File") sends no
                // workspace root at initialize, so the server cannot scan the
                // project. Ask for a rescan on the first render: the server then
                // infers the root from the opened document instead of showing
                // only that one file. Once the root is known the server pushes
                // rtl/hierarchyInvalidated, so no client-side retry timer is
                // needed here.
                const noFolderOpen = !(vscode.workspace.workspaceFolders || []).length;
                if (this.pendingRescan || noFolderOpen) {
                    params.rescan = true;
                    this.pendingRescan = false;
                }
                const result = await client.request('rtl/hierarchy', params);
                const items = this._toItems(result);
                this.log('hierarchy top level: ' + items.length + ' node(s)'
                    + (params.rescan ? ' (rescan)' : ''));
                if (items.length === 0) {
                    // Never leave the view silently blank: surface the reason
                    // as a single diagnostic node, and reveal the log once so
                    // the user can see what the server actually did.
                    if (!this.revealedLogOnce) {
                        this.revealedLogOnce = true;
                        this.revealLog();
                    }
                    return [new HierarchyItem({
                        label: 'No SystemVerilog files found (click refresh)',
                        kind: 'info',
                        detail: 'The server returned an empty workspace tree. '
                            + 'Open a folder containing .sv/.svh/.v/.vh files, '
                            + 'or press the refresh button in the view title.',
                        hasChildren: false,
                        icon: 'warning',
                        contextValue: 'rtlInfo',
                        collapsible: 'none',
                        tooltip: 'The server returned an empty workspace tree.',
                    })];
                }
                return items;
            }

            if (!element.hasChildren) return [];
            if (!element.expandToken) {
                // a leaf, or a node the server did not mark expandable
                return [];
            }

            // The server issued an opaque token for this node: echo it back
            // verbatim. The client never builds a path or an index itself.
            const result = await client.request('rtl/hierarchy', {
                expandToken: element.expandToken,
            });
            return this._toItems(result);
        } catch (err) {
            this.lastError = err;
            this.log('getChildren ERROR: ' + (err && err.stack ? err.stack : err));
            throw err;
        }
    }

    /**
     * Resolves a (base file, instance path) pair to the tree node it addresses.
     *
     * <p>
     * The pair is the tree's own addressing scheme: the server reports it for
     * every node as <c>parentUri</c> / <c>instancePathSegments</c>, so this walks
     * the tree the same way the user would (expand the file, then follow the
     * instance names) and returns the node. It is used by
     * <c>systemverilogLsp.selectHierarchyNode</c>, i.e. when a server-described
     * form points at a place in the design.
     * </p>
     *
     * <p>
     * The chain is resolved from the FILE node of <code>baseUri</code>, which is
     * exactly what the server reports for a node as <code>parentUri</code> (the
     * file the chain starts at, not the instantiated module's own source).
     * </p>
     *
     * @param {string} baseUri file the chain starts at
     * @param {string[]} instancePathSegments names below it (empty = the file node)
     * @returns {Promise<HierarchyItem|undefined>} the node, or undefined
     */
    async findNode(baseUri, instancePathSegments) {
        if (!baseUri) return undefined;
        const target = instancePathSegments || [];

        const topLevel = await this.getChildren(undefined);
        const file = await this._findFileNode(topLevel, baseUri, 0);
        if (!file) return undefined;

        let node = file;
        for (let depth = 0; depth < target.length; depth++) {
            if (!node.hasChildren) return undefined;
            const children = await this.getChildren(node);
            const wanted = target[depth];
            node = children.find((child) => child.label === wanted);
            if (!node) return undefined;
        }
        return node;
    }

    /**
     * Depth-first search for the node that addresses <code>baseUri</code>.
     *
     * <p>
     * A file can be listed under any number of folder nodes, so the search
     * descends through folders. It matches on <code>uri</code>, which is the
     * file's own identity for both a file node and an instance's declaring file.
     * </p>
     *
     * <p>
     * The depth is bounded so a corrupt tree cannot make this run away.
     * </p>
     */
    async _findFileNode(nodes, baseUri, depth) {
        if (!nodes || depth > 32) return undefined;

        for (const node of nodes) {
            if (node.uri === baseUri) return node;
        }
        for (const node of nodes) {
            // Only folders can contain the file; an instance's children are
            // instances, which are found by the chain walk instead.
            if (node.kind !== 'folder' || !node.hasChildren) continue;
            const children = await this.getChildren(node);
            const found = await this._findFileNode(children, baseUri, depth + 1);
            if (found) return found;
        }
        return undefined;
    }

    /**
     * Maps the server's node descriptors onto HierarchyItems.
     *
     * Everything the tree needs (label, icon, contextValue, collapsible state,
     * tooltip, instance path, absolute paths, expand token) comes from the
     * server, so this is a straight field copy: no path building, no index
     * bookkeeping.
     */
    _toItems(result) {
        const nodes = (result && result.nodes) || [];
        return nodes.map((node) => new HierarchyItem({
            label: node.label || '',
            kind: node.kind || 'instance',
            uri: node.uri,
            detail: node.detail,
            startLine: node.startLine,
            startCharacter: node.startCharacter,
            hasChildren: !!node.hasChildren,
            expandToken: node.expandToken,
            instancePath: node.instancePath,
            instancePathSegments: node.instancePathSegments,
            parentUri: node.parentUri,
            folderPath: node.folderPath,
            icon: node.icon,
            badge: node.badge,
            iconColor: node.iconColor,
            contextValue: node.contextValue,
            collapsible: node.collapsible,
            tooltip: node.tooltip,
            // semantic label colour ("crossProject"), decided by the server
            labelStyle: node.labelStyle,
            fsPath: node.fsPath,
            dirPath: node.dirPath,
        }));
    }
}

/**
 * Registers the tree view plus its commands.
 * @param {vscode.ExtensionContext} context
 * @param {() => Promise<any>} ensureClient
 * @param {(msg: string) => void} [log] optional logger (OutputChannel)
 * @param {(msg: string) => void} [revealLog]
 * @param {() => boolean} [minimalFileOpen] reads the `minimalFileOpen` setting;
 *        injected so this module does not read the setting in two places (the
 *        didClose handler in extension.js needs the same answer).
 */
function registerHierarchy(context, ensureClient, log, revealLog, minimalFileOpen) {
    minimalOpenProbe = minimalFileOpen || (() => false);
    const provider = new HierarchyProvider(ensureClient, log, revealLog, context.extensionUri);
    const view = vscode.window.createTreeView('systemverilogLsp.hierarchy', {
        treeDataProvider: provider,
        showCollapseAll: true,
    });
    context.subscriptions.push(view);
    context.subscriptions.push(provider._onDidChangeTreeData);

    // The read-only documents a row's text is shown in (see showResultText).
    // Registered here because this is the one entry point the extension has for
    // the hierarchy, so the provider exists exactly when a row can run.
    registerResultDocumentProvider(context);

    // Label colours are drawn through a FileDecoration: VS Code's tree API has no
    // "colour this label" property, but a decoration's `color` is applied to the
    // row's text. The provider answers only for the synthetic URIs minted in
    // getTreeItem(), so no real file is decorated.
    context.subscriptions.push(
        vscode.window.registerFileDecorationProvider({
            provideFileDecoration: (uri) => provider.provideFileDecoration(uri),
            onDidChangeFileDecorations: provider.onDidChangeFileDecorations,
        })
    );

    // Clicking a node must BOTH switch the editor to the node's declaration and
    // re-parse its file (so the hierarchy and its errors are fresh).
    //
    // Relying on TreeItem.command alone does not work for expandable nodes:
    // VS Code toggles their expansion on click and does NOT run the command.
    //
    // Re-entrancy: reparseAndRefresh() ends with refreshTree(), which can move
    // the selection and arrive back here for the same node. That is safe now
    // because the duplicate request is cheap - the SERVER decides it has
    // nothing to parse (see reparseAndRefresh).
    //
    // <b>Do not add a "one click at a time" lock here.</b> One user click
    // reaches this function more than once - through `onDidChangeSelection`,
    // through `onDidExpandElement` (an expandable node both expands and gets
    // selected) and through the item's `command` - and a lock only ever chose
    // between dropping one of those clicks and making an unrelated node wait.
    // The duplicates cost a request, not a parse, and a request is what the
    // click was going to send anyway.

    /**
     * Opens the node's declaration and re-parses its file.
     *
     * Shared by the selection and the expand paths so the two cannot drift
     * apart: a click reaches one or the other depending on whether the node has
     * children (see the callers).
     *
     * <p>
     * Called several times for one click, so it must be idempotent: the reveal
     * is cheap (the editor is already showing that file) and the re-parse
     * request is answered by the server without parsing when nothing changed.
     * </p>
     */
    async function revealAndReparse(node) {
        if (!node || !node.uri) return;

        try {
            // Log the exact target. `uri` is the file the node OPENS: for an
            // instance that is the instantiated module's own source (the
            // editor's NavigatePanel opens the instance's source too), and
            // `startLine` / `startCharacter` point at the module declaration
            // there. `fsPath` is the same file as an absolute path. If the
            // editor opens the wrong file, this line shows which uri the
            // client actually used.
            provider.log('selection: ' + node.kind + ' ' + node.label
                + ' -> uri=' + node.uri
                + ' line=' + node.startLine + ' char=' + node.startCharacter
                + ' (fsPath=' + node.fsPath + ')');

            // The caret / selection this item was left at wins over the node's
            // own declaration position. Without this, coming back to an item
            // always jumped to the `module` line and the user lost their place -
            // the reported "switch items and the position is gone".
            const saved = provider.caretOf(node);
            const line = saved ? saved.active.line : node.startLine;
            const character = saved ? saved.active.character : node.startCharacter;

            provider.setActiveItem(node);
            await openAt(node.uri, line, character, provider.log,
                saved ? { anchor: saved.anchor, active: saved.active } : null);
            await provider.reparseAndRefresh(node, node.uri,
                node.instancePathSegments, node.parentUri);
        } catch (err) {
            provider.log('selection reveal/reparse ERROR: ' + (err && err.message));
        }
    }

    context.subscriptions.push(view.onDidChangeSelection(async (e) => {
        await revealAndReparse(e.selection && e.selection.length > 0 ? e.selection[0] : null);
    }));

    // Clicking a node that HAS CHILDREN expands it, and VS Code does that
    // WITHOUT necessarily changing the selection - so onDidChangeSelection alone
    // misses module instances (they are exactly the nodes with children) while
    // catching file nodes (leaves). That is the reported difference: clicking a
    // Verilog file re-parses, clicking a module instance does not.
    //
    // TreeItem.command does not help either: VS Code does not run it for an
    // expandable node it just toggled (see the note above).
    //
    // So the expand event drives the same action. It fires only when the node
    // actually opens, which is what the user did; a collapse is not a click on
    // the declaration, so it is not handled here.
    context.subscriptions.push(view.onDidExpandElement(async (e) => {
        // Remember it TWICE, for two different questions:
        //  - the item, so a server-driven redraw re-asks THIS node (firing the
        //    root alone leaves every expanded node on its cached children);
        //  - the KEY, so getTreeItem can hand back the Expanded state when the
        //    node is re-created. Without the key an item came back collapsed
        //    every time the tree was redrawn.
        if (e && e.element) {
            provider.expandedNodes.add(e.element);
            provider.expandedKeys.add(nodeKey(e.element));
        }
        await revealAndReparse(e.element);
    }));
    // ... and forget a collapsed one, so the sets do not grow forever and a
    // redraw does not re-request nodes nobody is looking at.
    //
    // A collapse is NOT reported to the server. "This node is closed" is view
    // state; whether re-opening it should parse again is the server's call, and
    // it answers "yes" for exactly the cases that matter (the text changed, a
    // dependency moved, or the node was never parsed as this selection).
    context.subscriptions.push(view.onDidCollapseElement((e) => {
        if (e && e.element) {
            provider.expandedNodes.delete(e.element);
            provider.expandedKeys.delete(nodeKey(e.element));
        }
    }));
    // Remember where the user leaves the caret in the item they are looking at,
    // so switching to another item and back restores it.
    //
    // Filed under `provider.activeItem`, which is set by the click that opened
    // the file: the caret is per ITEM (two hierarchy nodes can open the same
    // file, and each keeps its own place), so the editor alone cannot say which
    // item a caret belongs to.
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection((e) => {
            const item = provider.activeItem;
            if (!item || !item.uri) return;
            // Only the editor showing THIS item's file, otherwise a caret move in
            // an unrelated tab would overwrite the remembered position.
            if (!e.textEditor || e.textEditor.document.uri.toString() !== item.uri) return;
            const sel = e.selections && e.selections[0];
            if (!sel) return;
            provider.rememberCaret(item, {
                anchor: { line: sel.anchor.line, character: sel.anchor.character },
                active: { line: sel.active.line, character: sel.active.character },
            });
        })
    );

    // An item that leaves the tree takes its remembered caret with it, so the
    // map does not grow for the life of the window.
    provider.pruneCaretState = (liveKeys) => {
        for (const key of provider.caretByKey.keys()) {
            if (!liveKeys.has(key)) provider.caretByKey.delete(key);
        }
    };

    // The view title shows "No ... files" (viewsWelcome) only when the provider
    // returns nothing; keep the message visible by revealing the view itself.
    try { view.badge = undefined; } catch (e) { /* ignore */ }

    // The view title's refresh button is the user SAYING "do it again". It
    // re-scans the workspace (files may have appeared on disk) and, when a node
    // is selected, re-parses it with `force` - because "nothing changed" is
    // exactly the conclusion the user is refusing to accept. The decision to
    // skip a parse is the server's, but this request is not asking for it.
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.refreshHierarchy', async () => {
            const selected = view.selection && view.selection[0];
            provider.refresh();
            if (selected && selected.uri) {
                await provider.reparseAndRefresh(selected, selected.uri,
                    selected.instancePathSegments, selected.parentUri, true);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.openHierarchyNode', async (item) => {
            const node = item || view.selection[0];
            if (!node || !node.uri) return;
            await openAt(node.uri, node.startLine, node.startCharacter, provider.log);
            // Same coalesced path as the selection / expand handlers: this
            // command is a third way into the same node, so it must not become
            // a third parse.
            await provider.reparseAndRefresh(node, node.uri,
                node.instancePathSegments, node.parentUri);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.revealInEditor', async (item) => {
            const node = item || view.selection[0];
            if (!node || !node.uri) return;
            await openAt(node.uri, node.startLine, node.startCharacter, provider.log);
            await provider.reparseAndRefresh(node, node.uri,
                node.instancePathSegments, node.parentUri);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.copyHierarchyPath', async (item) => {
            const node = item || view.selection[0];
            if (!node || !node.instancePath) return;
            await vscode.env.clipboard.writeText(node.instancePath);
            vscode.window.setStatusBarMessage('Copied: ' + node.instancePath, 3000);
        })
    );

    // ---- open a place from outside the tree ------------------------------
    //
    // A server-described form can point at a POSITION (Connection Check: "this
    // driver is on line 42 of mid.sv"). Opening it through this command instead
    // of the form's own `showTextDocument` is what makes a form click behave
    // exactly like clicking a hierarchy node:
    //
    //   * `openAt` honours `minimalFileOpen`, so only one file stays open;
    //   * it restores / reveals the caret the same way;
    //   * and the re-parse runs, so the tree and diagnostics agree with the
    //     text the user is now looking at.
    //
    // A second open path in the form would drift from all three.
    //
    // `viewColumn` is forwarded because a form panel sits BESIDE the editor: the
    // active column is then the panel's, so an unqualified open would replace
    // the form with the text and collapse the side-by-side layout. The caller
    // names the column it wants the text in.
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.openAt',
            async (target) => {
                if (!target || !target.uri) return;
                try {
                    await openAt(target.uri, target.line, target.character, provider.log,
                        undefined, target.viewColumn, target.length);
                } catch (err) {
                    provider.log('openAt ERROR: ' + (err && err.stack ? err.stack : err));
                }
            })
    );

    // ---- select a node from outside the tree -----------------------------
    //
    // A server-described form can point at a place in the design (Connection
    // Check: "this driver is in top.u_mid.u_leaf"). The row carries the tree's
    // own addressing scheme - the file the chain starts at plus the instance
    // names below it - and this command resolves that pair against the tree it
    // already holds, expands the ancestors and selects the node.
    //
    // The resolution lives here and not in the form: the form must not know how
    // the tree is built (that would be a second implementation of the hierarchy).
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.selectHierarchyNode',
            async (target) => {
                if (!target || !target.uri) return;
                try {
                    const node = await provider.findNode(
                        target.uri, target.instancePathSegments || []);
                    if (!node) {
                        provider.log('selectHierarchyNode: not found '
                            + target.uri + ' / ' + (target.instancePathSegments || []).join('.'));
                        vscode.window.setStatusBarMessage(
                            'SystemVerilog LSP: the node is not in the hierarchy tree', 4000);
                        return;
                    }
                    await view.reveal(node, { select: true, focus: false, expand: true });
                    provider.log('selectHierarchyNode: revealed ' + node.label
                        + (node.instancePath ? ' (' + node.instancePath + ')' : ''));
                } catch (err) {
                    provider.log('selectHierarchyNode ERROR: '
                        + (err && err.stack ? err.stack : err));
                }
            })
    );

    // ---- file system operations (performed for the C# catalog) --------------
    //
    // Every row in the node menu - including Add / Delete / Open / Copy Path -
    // is declared in the plugin's CoreBridge.HierarchyMenuCatalog. The catalog
    // decides what to do and returns a ClientOperation ({ kind, path, content });
    // this function performs it. The split matters: the decision and the path
    // stay in C#, while the actual I/O goes through vscode.workspace.fs so
    // remote and virtual file systems keep working (the language server must not
    // write files behind VS Code's back).
    //
    // Do not re-implement a menu action here: add the row to the catalog.

    /**
     * Performs the file-system operation the server returned.
     * @param {{kind: string, path?: string, content?: string, recursive?: boolean}} operation
     * @returns {Promise<boolean>} true when the tree should be refreshed
     */
    async function executeClientOperation(operation) {
        if (!operation || !operation.path) return false;

        switch (operation.kind) {
            case 'createFolder':
                await vscode.workspace.fs.createDirectory(vscode.Uri.file(operation.path));
                return true;

            case 'createFile': {
                const uri = vscode.Uri.file(operation.path);
                const content = operation.content || '';
                await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
                // Open the new file so the user can start editing it (the editor
                // opens a newly created module too).
                if (content) await openAt(uri.toString(), 0, 0);
                return true;
            }

            case 'removeWorkspaceFolder': {
                // Takes the FOLDER OUT OF THE WINDOW; nothing on disk is touched.
                // The server cannot do this - only the host knows which folders it
                // opened - so it answers with this operation and the decision
                // stays there.
                const folders = vscode.workspace.workspaceFolders || [];
                const target = folders.find(
                    (f) => f.uri.fsPath.toLowerCase() === String(operation.path).toLowerCase());
                if (!target) {
                    vscode.window.showInformationMessage(
                        'SystemVerilog LSP: that folder is not in this workspace any more.');
                    return false;
                }
                const index = folders.indexOf(target);
                const removed = await vscode.workspace.updateWorkspaceFolders(index, 1);
                if (!removed) {
                    vscode.window.showInformationMessage(
                        'SystemVerilog LSP: the folder could not be removed from the workspace.');
                }
                return removed;
            }

            case 'delete':
                await vscode.workspace.fs.delete(
                    vscode.Uri.file(operation.path), { recursive: true, useTrash: true });
                return true;

            case 'reveal':
                await vscode.commands.executeCommand(
                    'revealFileInOS', vscode.Uri.file(operation.path));
                return false;

            default:
                provider.log('unknown menu operation: ' + operation.kind);
                return false;
        }
    }

    // ---- C#-driven node menu ------------------------------------------
    //
    // VS Code's view/item/context menu is declared statically in package.json,
    // so a menu row written in C# could never appear unless this file also knew
    // about it. The catalog is the single source of truth and
    // CoreBridge/HierarchyMenuManifest renders it into package.json, so the
    // rows are ordinary `contributes` entries - indistinguishable from the ones
    // this extension used to declare by hand, which is why there are none left.
    //
    // Each generated command id forwards to rtl/hierarchyMenuInvoke; the server
    // answers with a ClientOperation that executeClientOperation performs.
    // "Show Menu..." remains as the fallback that lists rows registered at run
    // time (those never reach package.json).

    /**
     * Shows the C#-defined menu for a hierarchy node and runs the picked entry.
     * @param {any} item the tree item (or the current selection)
     */
    async function showNodeMenu(item) {
        const node = item || view.selection[0];
        if (!node) return;

        let result;
        try {
            const client = await provider.ensureClient();
            if (!client) return;
            result = await client.request('rtl/hierarchyMenu', {
                kind: node.kind,
                uri: node.uri,
                label: node.label,
                instancePath: node.instancePath,
                // The tree's own addressing, forwarded verbatim. A row that has
                // to parse "this instance" (Simulation Setup, Parse All Items)
                // needs the same coordinates rtl/reparse carries, and the client
                // must not re-derive them: it does not know what they mean.
                instancePathSegments: node.instancePathSegments,
                parentUri: node.parentUri,
                fsPath: node.fsPath,
            });
        } catch (e) {
            provider.log('rtl/hierarchyMenu ERROR: ' + (e && e.stack ? e.stack : e));
            vscode.window.showErrorMessage('SystemVerilog LSP: the node menu request failed (see the log).');
            return;
        }

        if (!result || !result.entries || result.entries.length === 0) {
            vscode.window.showInformationMessage(
                'SystemVerilog LSP: ' + ((result && result.message) || 'no menu for this node'));
            return;
        }

        // A QuickPick cannot render a disabled row, so the reason is appended to
        // the description and picking the row only reports it.
        //
        // The icon is the only place the extension can draw one for a node-menu
        // row: VS Code's view/item/context menu has no icon property, so the
        // native rows are text only. `entry.icon` is an icon name under icons/
        // or a "$(codicon)" string; resolveIcon handles both.
        const picks = result.entries.map((entry) => ({
            label: entry.label,
            description: entry.enabled ? (entry.detail || '') : (entry.reason || 'unavailable'),
            iconPath: resolveMenuIcon(entry.icon, provider.extensionUri),
            entry,
        }));

        const picked = await vscode.window.showQuickPick(picks, {
            placeHolder: 'RTL Hierarchy: ' + (node.instancePath || node.label),
            matchOnDescription: true,
        });
        if (!picked) return;
        if (!picked.entry.enabled) {
            vscode.window.showInformationMessage(
                'SystemVerilog LSP: ' + (picked.entry.reason || 'this entry is not available here'));
            return;
        }

        await runNodeMenuEntry(node, picked.entry.id);
    }

    /**
     * Runs one menu entry through the server and performs the mechanical part
     * (show text / reveal a file / copy to the clipboard).
     */
    async function runNodeMenuEntry(node, id) {
        if (!node) return;

        let result = await invokeNodeMenuEntry(node, id, undefined);

        // A row that needs a name (new folder / file / module) answers with a
        // prompt; ask for it and run the same entry again with the answer. This
        // mirrors the editor, where the row opens an input window.
        if (result && result.prompt) {
            const input = await vscode.window.showInputBox({ prompt: result.prompt });
            if (!input || !input.trim()) return;
            result = await invokeNodeMenuEntry(node, id, input.trim());
        }

        if (!result) return;
        if (result.message) {
            vscode.window.showInformationMessage('SystemVerilog LSP: ' + result.message);
            return;
        }

        // A row that answers with a form (the Property row) says WHICH form to
        // open; this only forwards the kind and the node description to
        // rtl/ui/open, which is the same request the auto-connect and
        // port-connection forms use. The rows, the keyboard model and the wire
        // shape all come from the server, so nothing about the form is decided
        // here.
        if (result.formKind) {
            await showNodeForm(result.formKind, result.node, result.title, provider);
            return;
        }

        if (result.clipboardText) {
            await vscode.env.clipboard.writeText(result.clipboardText);
            vscode.window.setStatusBarMessage('Copied: ' + result.clipboardText, 3000);
            return;
        }
        if (result.operation) {
            // Confirm a delete the same way the editor asks before removing a
            // file (the server already decided the path and whether it recurses).
            if (result.operation.kind === 'delete') {
                const name = require('path').basename(result.operation.path);
                const ok = await vscode.window.showWarningMessage(
                    'Delete ' + name + '?', { modal: true }, 'Delete');
                if (ok !== 'Delete') return;
            }
            const refresh = await executeClientOperation(result.operation);
            if (refresh) provider.refresh();
            return;
        }
        if (result.text) {
            // <b>The text is the row's answer, so it is SHOWN - but never in the
            // editor the user is working in.</b>
            //
            // It goes to a read-only document beside the working file (see
            // showResultText). Two earlier designs were both wrong: an untitled
            // document in the active column REPLACED the working file, and
            // logging it to the OutputChannel HID it (the row then looked like it
            // did nothing). The list is what the user asked for, so it has to be
            // readable without either of those costs.
            //
            // The log line stays: a row's answer is worth having in the client
            // log next to the requests that produced it.
            provider.log((result.title ? result.title + ': ' : '') + result.text);
            await showResultText(result.title, result.text);
        }
    }

    /**
     * Opens a server-described form for the node a menu row was run on.
     *
     * <p>
     * This is the SAME path the auto-connect snippet and the port-connection form
     * take: the server describes the rows, the shared renderer paints them, and
     * every interaction goes back as an event. The only thing this function does
     * is forward the form kind and the node description - it decides nothing
     * about what the form contains.
     * </p>
     *
     * @param {string} formKind the rtl/ui/open kind the server asked for
     * @param {any} node the node description the server echoed back
     * @param {string} title the row's title, used for the panel caption
     * @param {any} provider the hierarchy provider (client + log)
     */
    async function showNodeForm(formKind, node, title, provider) {
        if (!uiView) {
            provider.log('node form NOT opened: uiView.js is not available');
            vscode.window.showErrorMessage(
                'SystemVerilog LSP: the form view could not be loaded (see the log).');
            return;
        }
        try {
            await uiView.showUiForm(
                { ensureClient: provider.ensureClient, log: provider.log },
                { kind: formKind, node, title });
        } catch (e) {
            provider.log('node form ERROR (' + formKind + '): ' + (e && e.stack ? e.stack : e));
            vscode.window.showErrorMessage('SystemVerilog LSP: opening the form failed (see the log).');
        }
    }

    /**
     * Asks the server to run one catalog row for a node.
     * @param {any} node the tree item
     * @param {string} id the catalog entry id
     * @param {string|undefined} argument the value the user typed, when the row prompted
     */
    async function invokeNodeMenuEntry(node, id, argument) {
        try {
            const client = await provider.ensureClient();
            if (!client) return undefined;
            return await client.request('rtl/hierarchyMenuInvoke', {
                id,
                kind: node.kind,
                uri: node.uri,
                label: node.label,
                instancePath: node.instancePath,
                // Same coordinates the menu request carried, so the row runs for
                // exactly the node the menu was built for (see showNodeMenu).
                instancePathSegments: node.instancePathSegments,
                parentUri: node.parentUri,
                fsPath: node.fsPath,
                relativePath: node.detail,
                argument,
            });
        } catch (e) {
            provider.log('rtl/hierarchyMenuInvoke ERROR: ' + (e && e.stack ? e.stack : e));
            vscode.window.showErrorMessage('SystemVerilog LSP: the menu action failed (see the log).');
            return undefined;
        }
    }

    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.showNodeMenu', showNodeMenu)
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.runNodeMenuEntry',
            (item, id) => runNodeMenuEntry(item || view.selection[0], id))
    );

    // ---- native menu rows generated from the C# catalog ----------------
    //
    // VS Code reads view/item/context rows from package.json when the extension
    // loads and has no API to add one at run time, so the rows themselves are
    // generated by the plugin (CoreBridge/HierarchyMenuManifest) and committed
    // into package.json. Each generated command id is
    // `systemverilogLsp.hierarchy.<catalog id>`, and every one of them only has
    // to forward to the server - exactly like the static rows the extension
    // implements itself, which is why the two are indistinguishable in the
    // context menu.
    //
    // The ids come from the server at run time (see generatedMenuIds).
    // Registering them lazily is what makes a host's own rows work: the wrapper
    // can add a row to the catalog, package.json is regenerated from that
    // catalog, and this side picks the id up without being rebuilt.
    //
    // Registration is idempotent (`_registered`), because the fetch is retried
    // until it succeeds.
    const registeredMenuIds = new Set();

    async function registerGeneratedMenuCommands() {
        if (generatedMenuIdsFetched) return;
        try {
            const client = await provider.ensureClient();
            if (!client) return;
            const result = await client.request('rtl/hierarchyMenuCommandIds', {});
            const ids = (result && result.ids) || [];
            if (!Array.isArray(ids) || ids.length === 0) return;

            generatedMenuIds = ids;
            generatedMenuIdsFetched = true;
            for (const entryId of ids) {
                if (registeredMenuIds.has(entryId)) continue;
                registeredMenuIds.add(entryId);
                context.subscriptions.push(
                    vscode.commands.registerCommand(GENERATED_COMMAND_PREFIX + entryId,
                        (item) => runNodeMenuEntry(item || view.selection[0], entryId))
                );
            }
            provider.log('hierarchy menu: registered ' + ids.length + ' generated command(s)');
        } catch (e) {
            // Not fatal: the rows fall back to "Show Menu…" (a QuickPick needs
            // no registered command), and the next push retries.
            provider.log('hierarchy menu: command ids not fetched yet ('
                + (e && e.message ? e.message : e) + ')');
        }
    }

    // Fire-and-forget: the view must not wait for this. A session that is not
    // ready yet is retried when the server pushes its first invalidation.
    void registerGeneratedMenuCommands();

    // The push that means "the session is up and the tree changed" is also the
    // natural retry point for the id fetch.
    provider.onSessionReady = () => { void registerGeneratedMenuCommands(); };

    return provider;
}

/**
 * Reads the `systemverilogLsp.minimalFileOpen` setting.
 *
 * <p>Injected by `registerHierarchy` (extension.js owns the definition, because
 * its didClose handler needs the same answer). The default keeps this module
 * usable on its own - a hierarchy without the setting simply never closes
 * anything.</p>
 */
let minimalOpenProbe = () => false;

/**
 * Closes the other editors when the minimal file-open mode is on.
 *
 * <p>Only the EDITORS are closed. Closing every editor for a URI also closes
 * the DOCUMENT, and a document close is what would send `textDocument/didClose`
 * to the server. That is why extension.js suppresses that notification in this
 * mode: the language server keeps the file, so its parse result, diagnostics
 * and hierarchy children survive, and switching back is instant.</p>
 *
 * <p>The dirty check is per DOCUMENT (`isDirty`), not per editor: the same file
 * can be shown in two groups, and what matters is whether ANY of its editors
 * holds unsaved text. A dirty file is left open - discarding a user's edit is
 * never acceptable.</p>
 *
 * <p>Preview editors are left alone too: VS Code reuses a single preview tab by
 * itself, so closing it here would only fight that mechanism.</p>
 */
async function closeOtherEditors(keepUri, log) {
    const closePromises = [];
    for (const tabGroup of vscode.window.tabGroups.all) {
        for (const tab of tabGroup.tabs) {
            // Only real text editors can be compared by URI; a webview or a
            // diff tab has no `input.uri` and is left alone.
            const input = tab.input;
            if (!input || !input.uri) continue;
            const tabUri = input.uri.toString();
            if (tabUri === keepUri) continue;
            if (tab.isPreview) continue;

            // Only the documents this extension serves. The tabs that pile up
            // are the ones the RTL Hierarchy opens, so limiting the sweep to
            // .sv / .v keeps an unrelated editor (a README, a settings file)
            // where the user put it.
            const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === tabUri);
            if (!doc) continue;
            if (doc.languageId !== 'systemverilog' && doc.languageId !== 'verilog') continue;

            if (doc.isDirty) {
                if (log) log('minimal open: keeping ' + tabUri + ' (unsaved changes)');
                continue;
            }
            closePromises.push(vscode.window.tabGroups.close(tab, true));
        }
    }
    if (closePromises.length > 0) {
        await Promise.all(closePromises);
        if (log) log('minimal open: closed ' + closePromises.length + ' editor(s)');
    }
}

/**
 * Folds the block ranges the server said are secondary.
 *
 * <p>
 * The server decides WHICH blocks (it parsed the file as one of them, so it is
 * the only side that knows); this only performs the fold. A file with several
 * modules therefore opens with just the relevant one expanded.
 * </p>
 *
 * <p>
 * The ranges are folded for the editor showing `uriString` only. A plain file
 * parse sends none, and then nothing is touched - folding is never undone here,
 * because the user may have folded something deliberately.
 * </p>
 *
 * @param {string} uriString the file the ranges belong to
 * @param {Array<{startLine: number, endLine: number}>|undefined} ranges
 * @param {(msg: string) => void} [log]
 */
async function applyFoldRanges(uriString, ranges, log) {
    if (!Array.isArray(ranges) || ranges.length === 0) return;

    const editor = vscode.window.visibleTextEditors.find(
        (e) => e.document && e.document.uri.toString() === uriString);
    if (!editor) {
        // The document is not on screen (minimal-open closed it, or the click
        // opened another file): nothing to fold, and forcing it open would be
        // worse than leaving it.
        if (log) log('fold: no visible editor for ' + uriString);
        return;
    }

    try {
        // A command takes no arguments, so the selection is set first and the
        // range comes from it. This is the editor's own "Fold" action, so the
        // result matches what the user gets from the gutter.
        for (const range of ranges) {
            const start = new vscode.Position(range.startLine, 0);
            const end = new vscode.Position(range.endLine, 0);
            editor.selection = new vscode.Selection(start, end);
            await vscode.commands.executeCommand('editor.fold');
        }
        // Leave the caret at the top of the file rather than on a folded line.
        editor.selection = new vscode.Selection(
            new vscode.Position(0, 0), new vscode.Position(0, 0));
        if (log) log('fold: folded ' + ranges.length + ' block(s) in ' + uriString);
    } catch (e) {
        // Folding is cosmetic: a failure must not break the click.
        if (log) log('fold ERROR: ' + (e && e.message ? e.message : e));
    }
}

/**
 * Opens the given file and reveals the given 0-based line/character.
 * Falls back gracefully when the position is unknown.
 *
 * @param {number} [viewColumn] the column to open in, or undefined for VS
 *        Code's default (the ACTIVE column).
 *
 *        <p>
 *        <b>Why this is a parameter.</b> Without it, `showTextDocument` opens in
 *        the active column - which, when a form panel is open beside the editor,
 *        IS the form's column. The text then replaced the form, so a
 *        side-by-side layout collapsed to just the editor after the first row
 *        click. A caller that wants to stay side-by-side names the column the
 *        text belongs in.
 *        </p>
 */
async function openAt(uriString, line, character, log, savedSelection, viewColumn, length) {
    const uri = vscode.Uri.parse(uriString);
    try {
        const doc = await vscode.workspace.openTextDocument(uri);
        // Minimal file-open mode: one file at a time.
        //
        // The NEW editor is shown FIRST, then the others are closed. Closing
        // first made VS Code fall back to some other tab for a frame - the
        // reported flicker: the old file disappeared, a different one flashed up,
        // and only then did the new file appear. Showing first means the new
        // editor is already the active one when the sweep runs, so nothing else
        // is ever painted in between.
        //
        // The read still happens before anything is closed, so a document that
        // fails to open leaves the old tabs alone.
        // The column is passed through when the caller named one; otherwise VS
        // Code uses the active column, which is the hierarchy's own behaviour
        // (the tree is in the Explorer, so the active column is the editor).
        const editor = viewColumn === undefined
            ? await vscode.window.showTextDocument(doc, { preview: false })
            : await vscode.window.showTextDocument(doc, { preview: false, viewColumn });
        if (minimalOpenProbe()) {
            await closeOtherEditors(doc.uri.toString(), log);
        }
        if (savedSelection) {
            // Restore the SELECTION the user left, not just a caret point: a
            // range they had marked is part of where they were.
            const anchor = new vscode.Position(
                savedSelection.anchor.line, savedSelection.anchor.character);
            const active = new vscode.Position(
                savedSelection.active.line, savedSelection.active.character);
            editor.selection = new vscode.Selection(anchor, active);
            editor.revealRange(
                new vscode.Range(active, active),
                vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        } else if (typeof line === 'number' && line >= 0) {
            const pos = new vscode.Position(line, typeof character === 'number' ? character : 0);
            // <b>A length means "select this word", not "put a caret here".</b>
            //
            // A row of a navigation list points at one ACCESS, and a line can
            // hold several identifiers (`assign net = other;`). Landing a bare
            // caret in front of one of them leaves the user unable to tell which
            // was meant - and the next keystroke edits the wrong place. The
            // length comes from the parser's own reference, so the selection is
            // exactly the word the trace followed.
            //
            // The end is CLAMPED to the line: `new vscode.Position` throws when
            // the character is past the end of the line, and the form was built
            // from an earlier parse - the file may have shrunk since. A stale
            // length must degrade to "caret at the start", never to an error.
            const start = pos;
            let end = start;
            if (typeof length === 'number' && length > 0) {
                const lineLength = doc.lineAt(line).text.length;
                const endCharacter = Math.min(start.character + length, lineLength);
                end = new vscode.Position(line, endCharacter);
            }
            const range = new vscode.Range(start, end);
            editor.selection = new vscode.Selection(start, end);
            editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        if (log) log('openAt: opened ' + doc.uri.toString() + ' at ' + line + ':' + character
            + (length > 0 ? ' (+' + length + ')' : ''));
    } catch (err) {
        vscode.window.showErrorMessage('Could not open ' + uriString + ': ' + err.message);
    }
}

module.exports = { registerHierarchy, HierarchyProvider, HierarchyItem };
