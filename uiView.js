'use strict';

// Opens a server-described form (`rtl/ui/*`) in a webview panel.
//
// The server owns the UI: it sends a tree of nodes, uiRenderer.js paints it, and
// every interaction goes back as an event. There is deliberately no domain logic
// here — no "is this row kept?", no "what does accept mean?", no state machine.
// Those live in the C# controller (SystemVerilogCore/AutoConnect/
// AutoConnectFormController), which is what makes the behaviour testable and
// shared with the desktop editor.
//
// Why this exists: the auto-connect form used to be implemented twice — once as
// an Avalonia window and once as ~300 lines of DOM building plus a state machine
// in this extension. Both derived the same rules and drifted. Per
// memory/vscode_extension_architecture.md the split is:
//
//   - "what to show / what it means"   -> C# (the controller)
//   - "turn it into VS Code API types" -> TypeScript/JavaScript (this file)

const vscode = require('vscode');
const uiRenderer = require('./uiRenderer');

/**
 * Opens a server-described form in a webview panel.
 *
 * @param {object} deps
 * @param {() => Promise<any>} deps.ensureClient resolves the LSP client
 * @param {(msg: string) => void} deps.log log sink (OutputChannel)
 * @param {object} options
 * @param {string} options.kind form kind understood by the server
 *   ("autoConnect", "messages", "snippetForm", "nodeProperty")
 * @param {string} [options.snippet] snippet id, for kind "snippetForm"
 * @param {any} [options.node] the node description, for kinds that describe a
 *   hierarchy node instead of a caret position ("nodeProperty")
 * @param {{line: number, character: number}} [options.position] caret position
 */
async function showUiForm(deps, options) {
    // A node-scoped form describes a node, not a caret position, so it does not
    // need an active editor: the RTL Hierarchy can be used with no file open.
    // A form that is not about a document at all: a host-contributed settings
    // form opens on a folder / project, where there is nothing to apply edits to
    // and no active editor to demand. `nodeScoped` and this both leave `doc`
    // null, which is what the host-action loop below relies on.
    const documentFree = options.documentFree === true;
    const nodeScoped = !!options.node || documentFree;

    const editor = vscode.window.activeTextEditor;
    // Null for a node-scoped / document-free form: there is no document to apply
    // edits to, which the host-action loop below relies on.
    let doc = null;
    if (!nodeScoped) {
        if (!editor) {
            vscode.window.showWarningMessage('SystemVerilog LSP: open a SystemVerilog file first.');
            return;
        }
        doc = editor.document;
        if (doc.languageId !== 'systemverilog' && doc.languageId !== 'verilog') {
            vscode.window.showWarningMessage('SystemVerilog LSP: the active file is not SystemVerilog / Verilog.');
            return;
        }
    }

    let opened;
    try {
        const client = await deps.ensureClient();
        const params = { kind: options.kind };
        // <b>The form's title travels with EVERY entry point.</b> It used to be
        // forwarded only in the "no node, no document" branch, so a form opened
        // from a node (a menu row) or from an editor lost the title the server
        // would have given it - and the panel fell back to a generic
        // "SystemVerilog". The server decides the title (it owns the form's
        // identity); the client only carries it.
        if (options.title) params.title = options.title;

        if (options.node) {
            // The server echoed this node description back from the menu
            // invocation, so the form is opened for exactly the node the user
            // right-clicked.
            params.nodeKind = options.node.nodeKind;
            params.uri = options.node.uri;
            params.label = options.node.label;
            params.instancePath = options.node.instancePath;
            params.relativePath = options.node.relativePath;
            params.fsPath = options.node.fsPath;
        } else if (documentFree) {
            // No node and no document: the caller supplied whatever context the
            // server needs (a folder, a project root, its own arguments).
            // Forwarded verbatim so one form kind can serve several entry points
            // without the client knowing any of them.
            if (options.nodeKind) params.nodeKind = options.nodeKind;
            if (options.fsPath) params.fsPath = options.fsPath;
            if (options.relativePath) params.relativePath = options.relativePath;
            if (options.arguments) params.arguments = options.arguments;
        } else {
            params.textDocument = { uri: editor.document.uri.toString() };
            params.position = options.position
                ? options.position
                : { line: editor.selection.active.line, character: editor.selection.active.character };
            // Forward the form's own selector (a snippet id). It is what lets ONE
            // form kind serve several snippets without the client knowing any of
            // them: the server decides which rows the snippet has.
            if (options.snippet) params.snippet = options.snippet;
        }

        opened = await client.request('rtl/ui/open', params);
    } catch (e) {
        deps.log('rtl/ui/open ERROR: ' + (e && e.stack ? e.stack : e));
        vscode.window.showErrorMessage('SystemVerilog LSP: opening the form failed (see the log).');
        return;
    }

    if (!opened || !opened.tree) {
        const message = (opened && opened.message) || 'the form could not be built';
        vscode.window.showInformationMessage('SystemVerilog LSP: ' + message);
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'systemverilogLsp.uiForm',
        opened.title || 'SystemVerilog',
        vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true }
    );

    const panelId = opened.panelId;
    panel.webview.html = uiRenderer.buildDocument({
        nonce: createNonce(),
        tree: opened.tree,
        // The palette for UiText.tone. The webview cannot read
        // editor.semanticTokenColorCustomizations, so the server sends it with
        // the form (see rtl/ui/open's `tones`).
        tones: opened.tones,
    });

    // When the panel goes away the server must forget the session: a closed form
    // must not keep its state reachable.
    let disposed = false;
    const closeSession = () => {
        if (disposed) return;
        disposed = true;
        // RawLspClient exposes `send` for notifications (there is no `notify`:
        // calling it threw a TypeError and surfaced as "opening the form
        // failed", because the session was created before this ran).
        deps.ensureClient()
            .then(client => client.send('rtl/ui/close', { panelId }))
            .catch(() => { /* the server may already be gone */ });
    };
    panel.onDidDispose(closeSession);

    // <b>Events from one form are handled IN ARRIVAL ORDER.</b>
    //
    // The webview sends one request per keystroke / click, and `client.request`
    // is asynchronous: without a queue two answers can come back in the opposite
    // order, and the tree of the EARLIER event then paints last - the reported
    // "typing fast makes the form jump back to an older value". The server also
    // orders its own handling (see HandleUiEvent); this queue keeps the client's
    // PAINTING in order, which the server cannot do for it.
    //
    // A chain rather than a lock: every event runs, in order, and a slow one only
    // delays the ones behind it (they belong to the same form and the same user
    // action sequence, so that is what "in order" means here).
    let eventChain = Promise.resolve();
    panel.webview.onDidReceiveMessage((message) => {
        if (!message || message.type !== 'uiEvent') return;
        eventChain = eventChain
            .then(() => handleUiEvent(message))
            .catch((e) => {
                deps.log('ui event chain ERROR: ' + (e && e.stack ? e.stack : e));
            });
    });

    async function handleUiEvent(message) {

        let result;
        try {
            const client = await deps.ensureClient();
            result = await client.request('rtl/ui/event', {
                panelId,
                nodeId: message.nodeId,
                kind: message.kind,
                key: message.key,
                value: message.value,
            });
        } catch (e) {
            deps.log('rtl/ui/event ERROR: ' + (e && e.stack ? e.stack : e));
            vscode.window.showErrorMessage('SystemVerilog LSP: the form failed (see the log).');
            return;
        }

        const actions = (result && result.hostActions) || [];
        let closeRequested = false;
        for (const action of actions) {
            try {
                if (action.kind === 'applyTextEdits') {
                    // A node-scoped form (the Property row) never edits: it has no
                    // document. Reporting it is better than writing into whatever
                    // editor happens to be focused.
                    if (!doc) {
                        deps.log('form asked for an edit but has no document; ignored');
                        continue;
                    }
                    await applyTextEdits(doc.uri, action.edits || []);
                    deps.log('form applied: ' + (action.edits || []).length + ' edit(s)');
                } else if (action.kind === 'showMessage') {
                    showMessage(action.message, action.severity);
                } else if (action.kind === 'reveal') {
                    // The text switches in the EDITOR column, so the panel stays
                    // where it is and the layout stays side by side. `length`
                    // selects the word the row points at.
                    await reveal(action.uri, action.line, action.character,
                        textColumn(panel), action.length);
                } else if (action.kind === 'selectHierarchyNode') {
                    // Select the node the row points at in the RTL Hierarchy.
                    // The server sends the tree's own addressing scheme (base
                    // file + instance path chain), so this only forwards it -
                    // the tree knows how to resolve and expand it.
                    await selectHierarchyNode(action.uri, action.instancePathSegments);
                } else if (action.kind === 'closePanel') {
                    closeRequested = true;
                }
            } catch (e) {
                deps.log('host action ERROR (' + action.kind + '): ' + (e && e.stack ? e.stack : e));
                vscode.window.showErrorMessage('SystemVerilog LSP: ' + action.kind + ' failed (see the log).');
            }
        }

        // Re-render before closing: if the tree came back with the edits the user
        // sees the final state for the instant it takes to dispose.
        if (result && result.tree) {
            panel.webview.postMessage({ type: 'render', tree: result.tree });
        }
        if (closeRequested) {
            closeSession();
            panel.dispose();
            return;
        }

        // <b>The form keeps the keyboard.</b>
        //
        // A row of a navigation list (Connection Check) opens a file, and opening
        // an editor moves the focus into it - so the next arrow key went to the
        // code instead of the list the user is walking. The row they clicked is
        // already selected, so putting the focus back on the panel is what makes
        // "click, look, click the next one" work.
        //
        // It is done AFTER the actions, because showing a document is what stole
        // the focus. A row that closes the panel returns above, so nothing is
        // focused on a panel that is about to go away.
        try { panel.reveal(panel.viewColumn, false); } catch (e) { /* panel gone */ }
    }
}

/**
 * Applies server-produced edits through a WorkspaceEdit.
 *
 * Every edit must carry an LSP range. An edit without one is skipped instead of
 * being applied to Range(0, 0, 0, 0): that silently inserts the text at the top
 * of the file and looks like the form did nothing (which is exactly how a
 * protocol mismatch between the server's offsets and the client's positions
 * surfaced).
 */
async function applyTextEdits(uri, edits) {
    const workspaceEdit = new vscode.WorkspaceEdit();
    let applied = 0;
    for (const edit of edits) {
        if (!edit || !edit.range) continue;
        workspaceEdit.replace(uri, toRange(edit.range), edit.newText);
        applied++;
    }
    if (applied === 0) {
        throw new Error('the server returned no usable edit range');
    }
    const ok = await vscode.workspace.applyEdit(workspaceEdit);
    if (!ok) throw new Error('the workspace rejected the edit');
}

/**
 * Opens a place in the design the way a RTL Hierarchy click does.
 *
 * <p>
 * <b>Not a `showTextDocument` of our own.</b> The hierarchy module already owns
 * "open this file at this position": it honours the `minimalFileOpen` setting
 * (one file at a time), restores the caret the user left, and asks the server to
 * re-parse so the tree and diagnostics match the text. A form click has to do
 * the same things, so it goes through that command instead of duplicating three
 * behaviours here - duplicating them is how they would drift.
 * </p>
 *
 * <p>
 * <b>The column is named, not left to VS Code.</b> The form panel is opened
 * with <c>ViewColumn.Beside</c>, so the ACTIVE column is the panel's own. An
 * unqualified open would put the text there and replace the form, collapsing the
 * side-by-side layout on the first row click. Passing the column the text
 * belongs in keeps the form on one side and lets the text switch on the other -
 * which is what walking a list of places wants.
 * </p>
 *
 * @param {string} uriString the file to open
 * @param {number} [line] zero-based line
 * @param {number} [character] zero-based character
 * @param {number} [viewColumn] the column to open the text in
 * @param {number} [length] characters to SELECT from the position, so the word
 *        the row points at is highlighted instead of merely scrolled to
 */
async function reveal(uriString, line, character, viewColumn, length) {
    if (!uriString) return;
    await vscode.commands.executeCommand(
        'systemverilogLsp.openAt',
        {
            uri: uriString,
            line: line || 0,
            character: character || 0,
            viewColumn,
            length: length || 0,
        });
}

/**
 * The editor column a form's text belongs in.
 *
 * <p>
 * The panel was opened with <c>ViewColumn.Beside</c>, i.e. it took the column
 * NEXT TO the editor, so the editor stayed where it was. The text therefore
 * belongs back in the column the editor occupies, which is the panel's column
 * minus one when the panel is the last one.
 * </p>
 *
 * <p>
 * <b>Not `ViewColumn.Beside`.</b> "Beside" means "next to the ACTIVE column",
 * and the active column is the panel's own after the user clicked a row - so
 * asking for Beside again would open a THIRD column instead of switching the
 * text on the side the editor already occupies.
 * </p>
 *
 * @param {any} panel the form panel
 * @returns {number} a vscode.ViewColumn
 */
function textColumn(panel) {
    const own = panel && typeof panel.viewColumn === 'number'
        ? panel.viewColumn
        : vscode.ViewColumn.One;
    // The editor is on the panel's left when there is one; otherwise there is no
    // layout to preserve and the panel's own column is fine.
    return own > vscode.ViewColumn.One ? own - 1 : vscode.ViewColumn.One;
}

/**
 * Selects a node in the RTL Hierarchy view.
 *
 * The server sends the tree's own addressing scheme - the file the chain starts
 * at plus the instance names below it - so this only forwards it. The hierarchy
 * module owns the tree, so resolving / expanding / revealing stays there; the
 * form must not know how the tree is built (it would be a second implementation
 * of it).
 */
async function selectHierarchyNode(uriString, instancePathSegments) {
    if (!uriString) return;
    await vscode.commands.executeCommand(
        'systemverilogLsp.selectHierarchyNode',
        { uri: uriString, instancePathSegments: instancePathSegments || [] });
}

/** Shows a server-requested message. */
function showMessage(text, severity) {
    if (!text) return;
    switch (severity) {
        case 'error': vscode.window.showErrorMessage(text); break;
        case 'warning': vscode.window.showWarningMessage(text); break;
        default: vscode.window.showInformationMessage(text); break;
    }
}

/**
 * Converts an LSP range to a vscode.Range. Callers must check for a missing
 * range first: defaulting to Range(0, 0, 0, 0) hides protocol mismatches by
 * inserting text at the top of the file.
 */
function toRange(range) {
    return new vscode.Range(
        range.start.line, range.start.character,
        range.end.line, range.end.character
    );
}

/** A random nonce for the webview CSP. */
function createNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
    return text;
}

module.exports = { showUiForm };
