'use strict';

// Message view (RtlEditor2's MessageView equivalent) shown in the Auxiliary Bar,
// i.e. a pane on the right-hand side of the editor.
//
// The editor's MessageView lists the parse messages of the current document
// (Error / Warning / Notice / Hint) with a severity glyph, the line number and
// the message, and clicking an entry jumps to it.
//
// This pane used to build its own DOM and hold its own rules (which severity
// gets which glyph, how entries are ordered, what "current file" means, which
// severities are counted). Those are domain decisions, so they now live in the
// server's MessageListController and this file only renders the tree the server
// sends (`rtl/ui/open` with kind "messages"). The desktop editor can render the
// same tree, which is the point: one definition, several hosts.
//
// Responsibilities follow memory/vscode_extension_architecture.md:
//   - "what to show"            -> C# (the controller)
//   - "how to show it" + API    -> JavaScript (uiRenderer + this file)

const vscode = require('vscode');
const uiRenderer = require('./uiRenderer');

/**
 * The pane's own layout rules, on top of the shared renderer CSS.
 *
 * <p>A message is one line (<c>glyph[line] text</c>) and the server marks it
 * <c>noWrap</c>. In a narrow Auxiliary Bar, wrapping split the text mid-word and
 * made consecutive entries run together, so the pane keeps each message on its
 * line and scrolls horizontally instead.</p>
 *
 * <p>Two details matter. The scroll container is <c>body</c> (which propagates
 * to the viewport), not <c>#root</c>: a scroller on <c>#root</c> would put the
 * horizontal scrollbar <em>after the last message</em>, so the reader would have
 * to scroll to the bottom of the list to reach it. And the scrollbar must be on
 * that one element - a row that overflowed on its own would give every message
 * its own scrollbar.</p>
 */
const MESSAGE_VIEW_CSS = `
  body { overflow-x: auto; }
  #root { min-width: max-content; }
`;

/**
 * Renders the server's Messages tree in a webview view placed in the Auxiliary
 * Bar.
 */
class MessageViewProvider {
    /**
     * @param {vscode.Uri} extensionUri root of the extension (for local resources)
     * @param {() => Promise<any>} [ensureClient] resolves the LSP client
     * @param {(msg: string) => void} [log] optional logger
     */
    constructor(extensionUri, ensureClient, log) {
        this.extensionUri = extensionUri;
        this.ensureClient = ensureClient || null;
        this.log = log || (() => {});
        this.view = null;
        this.panelId = null;
        this.activeUri = null;
        this.scope = 'active';
        // Guards against overlapping refreshes: the server rebuilds the whole
        // list, so only the newest answer may paint.
        this.refreshGeneration = 0;
        // True once the page has announced { type: 'ready' }, i.e. once its
        // script is running and can receive a tree.
        //
        // <b>Why this is tracked.</b> `webview.postMessage` does NOT queue: a
        // message posted before the page's script is up resolves to false and is
        // DROPPED. `resolveWebviewView` sets `html` and then calls refresh()
        // straight away, so the first answer raced the page load and was lost -
        // the pane then stayed blank forever, because nothing ever asked again.
        // A tree that could not be delivered is kept in `pendingTree` and sent
        // when the page says it is ready.
        this.pageReady = false;
        this.pendingTree = null;
    }

    /** Called by VS Code when the view is created (and again on restore). */
    resolveWebviewView(webviewView) {
        this.view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.extensionUri],
        };

        // The listener must be attached BEFORE the page is loaded.
        //
        // The page announces { type: 'ready' } as its very last statement, and
        // that announcement is what triggers the first `rtl/ui/open` (this pane
        // is created with `tree: null`, so it has nothing to draw until the
        // server answers). Setting `html` first meant the webview could load and
        // post `ready` before this listener existed - VS Code drops a message
        // that no listener is registered for - and the pane then sat on
        // "waiting" forever with an empty body. That is exactly the symptom the
        // sender was added to fix, so adding the sender alone was not enough:
        // the ORDER is what makes it reachable.
        // A new page: anything the old one had not painted is gone with it.
        this.pageReady = false;
        this.pendingTree = null;

        webviewView.webview.onDidReceiveMessage((message) => {
            if (!message) return;
            if (message.type === 'ready') {
                this.pageReady = true;
                // Flush a tree that was built before the page could receive it
                // (the normal case: refresh() runs while the page is loading),
                // then refresh anyway so the pane shows current data.
                if (this.pendingTree) {
                    const pending = this.pendingTree;
                    this.pendingTree = null;
                    this.post(pending.tree, pending.tones);
                }
                this.refresh();
                return;
            }
            if (message.type === 'uiEvent') {
                this.forwardEvent(message);
            }
        });

        webviewView.webview.html = uiRenderer.buildDocument({
            nonce: createNonce(),
            tree: null,
            // Messages are one line each (the server marks them `noWrap`), so
            // the pane scrolls sideways instead of wrapping. The scrollbar must
            // live on this one element: letting each row overflow would give
            // every message its own scrollbar.
            extraCss: MESSAGE_VIEW_CSS,
        });

        // Follow the focused document when the "current file" scope is active.
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) this.refresh();
        });

        this.refresh();
    }

    /**
     * Sets the file the "current file" scope lists.
     *
     * <p>
     * Only real files are accepted. VS Code also makes documents active for
     * things that are not the file itself - most visibly the <c>git:</c>
     * document behind a diff view (<c>git:/d%3A/.../x.sv.git?{...}</c>). Those
     * URIs are not the identity the server parses under (a <c>file://</c> URI),
     * so asking with one lists nothing. Keeping the last real file is both
     * simpler and more useful than trying to translate a host-specific URI
     * scheme into a path.
     * </p>
     */
    setActiveUri(uriString) {
        const uri = uriString || null;
        // A non-file scheme (git:, output:, vscode-remote-diff:, ...) is a view
        // of a file, not the file: it can never match a parsed document id.
        if (uri && !uri.startsWith('file:')) return;
        this.activeUri = uri;
        if (this.scope === 'active') this.refresh();
    }

    /** Called when a panel/command asks for the view to be revealed. */
    show() {
        if (this.view) this.view.show(true);
        this.refresh();
    }

    /**
     * Rebuilds the tree on the server and paints it. Diagnostics are not sent by
     * the extension any more: the server owns them, so the pane and the editor
     * marks can never disagree.
     */
    async refresh() {
        if (!this.view || !this.ensureClient) return;

        const generation = ++this.refreshGeneration;
        // Logged on every rebuild: "the pane is empty" is otherwise
        // indistinguishable from "the pane never asked", and the two have
        // different causes (a request that failed vs. one that was never sent).
        this.log('messages: refresh scope=' + this.scope +
            ' uri=' + (this.activeUri || '(none)') +
            ' pageReady=' + this.pageReady);
        let opened;
        try {
            const client = await this.ensureClient();
            opened = await client.request('rtl/ui/open', {
                kind: 'messages',
                scope: this.scope,
                textDocument: this.activeUri ? { uri: this.activeUri } : undefined,
            });
        } catch (e) {
            this.log('rtl/ui/open (messages) ERROR: ' + (e && e.stack ? e.stack : e));
            return;
        }
        this.log('messages: open returned tree=' + (opened && opened.tree ? 'yes' : 'no') +
            ' panelId=' + (opened && opened.panelId));

        // A newer refresh started while this one was in flight.
        if (generation !== this.refreshGeneration) {
            if (opened && opened.panelId) {
                this.ensureClient()
                    .then(client => client.send('rtl/ui/close', { panelId: opened.panelId }))
                    .catch(() => { /* ignore */ });
            }
            return;
        }

        // The previous session is superseded by this one.
        if (this.panelId && opened && opened.panelId && this.panelId !== opened.panelId) {
            this.closeSession(this.panelId);
        }
        this.panelId = (opened && opened.panelId) || null;

        if (opened && opened.tree) {
            // `tones` rides along: this page was built before any form existed,
            // so the palette arrives with each rebuild (the renderer merges it).
            this.post(opened.tree, opened.tones);
        }
    }

    /**
     * Sends a tree to the page, or holds it until the page can receive it.
     *
     * <p>
     * `webview.postMessage` is fire-and-forget: it returns false when the
     * page's script is not running yet, and the message is lost (it is not
     * queued). Since the pane is rendered as soon as `html` is set, the first
     * server answer almost always arrives before the page is up. Buffering it
     * here is what makes the pane paint at all.
     * </p>
     *
     * @param {any} tree the server's UI tree
     * @param {object|undefined} tones tone name → #RRGGBB
     */
    post(tree, tones) {
        if (!tree) return;
        if (!this.view || !this.pageReady) {
            this.pendingTree = { tree, tones };
            return;
        }

        // The returned promise says whether the page accepted it. Checking it
        // as well as `pageReady` covers a page that was recreated underneath us
        // (VS Code re-runs resolveWebviewView on restore): a rejected delivery
        // is buffered, so the tree is not lost.
        const delivered = this.view.webview.postMessage({ type: 'render', tree, tones });
        if (delivered && typeof delivered.then === 'function') {
            delivered.then((ok) => {
                if (ok === false) {
                    this.pendingTree = { tree, tones };
                    this.log('messages: page not ready, tree buffered');
                }
            }, () => {
                this.pendingTree = { tree, tones };
            });
        }
    }

    /** Forwards one webview interaction to the server. */
    async forwardEvent(message) {
        if (!this.panelId || !this.ensureClient) return;

        let result;
        try {
            const client = await this.ensureClient();
            result = await client.request('rtl/ui/event', {
                panelId: this.panelId,
                nodeId: message.nodeId,
                kind: message.kind,
                key: message.key,
                value: message.value,
            });
        } catch (e) {
            this.log('rtl/ui/event (messages) ERROR: ' + (e && e.stack ? e.stack : e));
            return;
        }

        const actions = (result && result.hostActions) || [];
        for (const action of actions) {
            try {
                if (action.kind === 'reveal') {
                    await reveal(action.uri, action.line, action.character);
                } else if (action.kind === 'showMessage') {
                    vscode.window.showInformationMessage(action.message);
                } else if (action.kind === 'closePanel') {
                    // The server dropped the session (it went stale): rebuild.
                    this.panelId = null;
                    this.refresh();
                }
            } catch (e) {
                this.log('host action ERROR (' + action.kind + '): ' + (e && e.stack ? e.stack : e));
            }
        }

        // The controller echoes the current scope in its tree; keep ours in sync
        // so the next rebuild asks for the same one.
        const nextScope = findScope(result && result.tree);
        if (nextScope && nextScope !== this.scope) {
            this.scope = nextScope;
        }

        if (result && result.tree) {
            this.post(result.tree, result.tones);
        }
    }

    /** Tells the server a session is gone. */
    closeSession(panelId) {
        if (!panelId || !this.ensureClient) return;
        this.ensureClient()
            .then(client => client.send('rtl/ui/close', { panelId }))
            .catch(() => { /* ignore */ });
    }
}

/**
 * Reads the scope the controller is showing out of its tree (the primary scope
 * button). Keeps the extension from having to remember the state.
 */
function findScope(tree) {
    if (!tree) return null;
    if (tree.type === 'stack') {
        for (const child of tree.children || []) {
            const found = findScope(child);
            if (found) return found;
        }
        return null;
    }
    if (tree.type === 'button' && typeof tree.id === 'string'
        && tree.id.indexOf('scope:') === 0 && tree.style === 'primary') {
        return tree.id.substring('scope:'.length);
    }
    return null;
}

/** Opens a document and scrolls to the requested position. */
async function reveal(uriString, line, character) {
    if (!uriString) return;
    const uri = vscode.Uri.parse(uriString);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    const position = new vscode.Position(line || 0, character || 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

/** Random nonce for the webview CSP. */
function createNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) {
        text += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return text;
}

/**
 * Registers the message view and the commands that drive it.
 * @param {vscode.ExtensionContext} context
 * @param {() => Promise<any>} [ensureClient] resolves the LSP client
 * @param {(msg: string) => void} [log]
 * @returns {MessageViewProvider}
 */
function registerMessageView(context, ensureClient, log) {
    const provider = new MessageViewProvider(context.extensionUri, ensureClient, log);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            'systemverilogLsp.messageView',
            provider,
            { webviewOptions: { retainContextWhenHidden: true } }
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.showMessages', () => provider.show())
    );

    // The "current file" scope follows the focused editor.
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            provider.setActiveUri(editor && editor.document ? editor.document.uri.toString() : null);
        })
    );
    const active = vscode.window.activeTextEditor;
    provider.setActiveUri(active && active.document ? active.document.uri.toString() : null);

    return provider;
}

module.exports = { registerMessageView, MessageViewProvider };
