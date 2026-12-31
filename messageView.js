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
        // Normalized form of activeUri, used to match a published diagnostic.
        this.activeKey = null;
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
        // Logged FIRST: "the pane is blank" is otherwise ambiguous between
        // "VS Code never created the view" and "the view ran and failed", and
        // those have completely different causes.
        this.log('messages: resolveWebviewView called');
        this.view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.extensionUri],
        };

        // A new page: anything the old one had not painted is gone with it.
        this.pageReady = false;
        this.pendingTree = null;

        // The listener is attached BEFORE the page is loaded. The page
        // announces { type: 'ready' } as its last statement; a message posted
        // while no listener exists is dropped by VS Code, so the order matters.
        webviewView.webview.onDidReceiveMessage((message) => {
            if (!message) return;
            if (message.type === 'ready') {
                this.pageReady = true;
                this.log('messages: page ready');
                // Deliver whatever could not be delivered while the page was
                // loading. This is the normal path for the FIRST paint: the
                // request is in flight while the page loads, so its answer is
                // buffered and arrives here.
                if (this.pendingTree) {
                    const pending = this.pendingTree;
                    this.pendingTree = null;
                    this.post(pending.tree, pending.tones);
                    return;
                }
                // Nothing buffered: this is a restored page, so ask.
                this.refresh();
                return;
            }
            if (message.type === 'uiEvent') {
                this.forwardEvent(message);
            }
        });

        // ---- the page ----------------------------------------------------
        //
        // Built and assigned SYNCHRONOUSLY, exactly as VS Code expects from
        // `resolveWebviewView`. The rows arrive afterwards (see requestFirstPaint
        // below).
        //
        // <b>Why the tree is not embedded here.</b> Doing that would mean
        // awaiting `rtl/ui/open` before assigning `html`, which leaves the pane
        // with no document at all while the server answers - and if the request
        // never answers, the view stays empty forever with nothing to show.
        // Assigning the page first means the pane is always a real, rendered
        // document, and "waiting for data" is a state it can display.
        webviewView.webview.html = uiRenderer.buildDocument({
            nonce: createNonce(),
            tree: buildWaitingTree(),
            // Messages are one line each (the server marks them `noWrap`), so
            // the pane scrolls sideways instead of wrapping. The scrollbar must
            // live on this one element: letting each row overflow would give
            // every message its own scrollbar.
            extraCss: MESSAGE_VIEW_CSS,
        });
        this.log('messages: page assigned');

        // Follow the focused document when the "current file" scope is active.
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) this.refresh();
        });

        this.requestFirstPaint();
    }

    /**
     * Asks the server for the first tree, without blocking the page.
     *
     * <p>
     * Split out so the page can be assigned synchronously (see
     * <see cref="resolveWebviewView"/>). The answer is handed to
     * <see cref="post"/>, which delivers it now or holds it until the page
     * announces `ready` - so neither ordering of "page loaded" and "server
     * answered" can lose it.
     * </p>
     */
    async requestFirstPaint() {
        let opened;
        try {
            opened = await this.openSession();
        } catch (e) {
            this.log('messages: first rtl/ui/open failed: ' + (e && e.stack ? e.stack : e));
            this.post(buildErrorTree(e));
            return;
        }

        if (!opened || !opened.tree) {
            // The server answered but with no tree (e.g. an unknown form kind).
            // Saying so beats an empty pane the user cannot explain.
            this.post(buildErrorTree(null, opened && opened.message));
            return;
        }

        // The previous session is superseded by this one.
        if (this.panelId && opened.panelId && this.panelId !== opened.panelId) {
            this.closeSession(this.panelId);
        }
        this.panelId = opened.panelId || null;
        this.post(opened.tree, opened.tones);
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
        if (uri === this.activeUri) return;
        this.activeUri = uri;
        // What a `publishDiagnostics` uri is compared against. See sameFile().
        this.activeKey = uriKey(uri);
        this.refresh();
    }

    /**
     * A `textDocument/publishDiagnostics` arrived: the file the pane may be
     * showing has new messages.
     *
     * <p>
     * <b>This is what makes the pane follow a re-parse.</b> The server owns the
     * diagnostics and publishes them after every parse, so this notification is
     * the exact moment the list the pane shows can have changed. Nothing else
     * needs to poll, and the pane must not re-ask the server on a timer: the
     * request would be a whole `rtl/ui/open` round trip for data the client
     * already has an event for.
     * </p>
     *
     * <p>
     * <b>Only the file being shown.</b> The pane lists the active file, so a
     * notification about any other file cannot change what it shows and costs no
     * request. That is the "do not scan the workspace" rule: saving an unrelated
     * file must not rebuild this list.
     * </p>
     *
     * @param {string} uri the document the diagnostics belong to
     */
    onDiagnosticsPublished(uri) {
        if (!this.view) return;
        // Not the file being listed: nothing this pane shows changed.
        if (!this.activeKey || uriKey(uri) !== this.activeKey) return;
        this.refresh();
    }

    /** Called when a panel/command asks for the view to be revealed. */
    show() {
        if (this.view) this.view.show(true);
        this.refresh();
    }

    /**
     * Opens a Messages session on the server and returns its tree.
     *
     * <p>
     * Shared by the first paint (<see cref="requestFirstPaint"/>) and by every
     * later rebuild (<see cref="refresh"/>). Keeping it in one place is what
     * makes "the first paint" and "a refresh" ask the same question, and it is
     * why both are logged the same way.
     * </p>
     *
     * @returns {Promise<any>} the <c>rtl/ui/open</c> result
     */
    async openSession() {
        this.log('messages: open uri=' + (this.activeUri || '(none)'));
        const client = await this.ensureClient();
        const opened = await client.request('rtl/ui/open', {
            kind: 'messages',
            textDocument: this.activeUri ? { uri: this.activeUri } : undefined,
        });
        this.log('messages: open returned tree=' + (opened && opened.tree ? 'yes' : 'no') +
            ' panelId=' + (opened && opened.panelId));
        return opened;
    }

    /**
     * Rebuilds the tree on the server and paints it. Diagnostics are not sent by
     * the extension any more: the server owns them, so the pane and the editor
     * marks can never disagree.
     */
    async refresh() {
        if (!this.view || !this.ensureClient) {
            this.log('messages: refresh skipped (view=' + !!this.view +
                ' client=' + !!this.ensureClient + ')');
            return;
        }

        // <b>Which FILE this refresh is about, remembered with the request.</b>
        // The answer can arrive after the user switched files, and painting it
        // would show the previous file's messages under the new file's title -
        // the reported "switching files briefly shows the old list". The
        // generation alone does not catch it, because a switch starts a new
        // refresh whose answer may itself be overtaken.
        const requestUri = this.activeUri;

        const generation = ++this.refreshGeneration;
        let opened;
        try {
            opened = await this.openSession();
        } catch (e) {
            this.log('rtl/ui/open (messages) ERROR: ' + (e && e.stack ? e.stack : e));
            return;
        }

        // A newer refresh started while this one was in flight.
        if (generation !== this.refreshGeneration) {
            if (opened && opened.panelId) {
                this.ensureClient()
                    .then(client => client.send('rtl/ui/close', { panelId: opened.panelId }))
                    .catch(() => { /* ignore */ });
            }
            return;
        }

        // <b>The answer is about a file the pane is no longer showing.</b> Drop
        // it and let the newer refresh paint: showing it would put the previous
        // file's messages on screen under the new file's title.
        if (requestUri !== this.activeUri) {
            if (opened && opened.panelId) {
                this.closeSession(opened.panelId);
            }
            this.log('messages: dropped a stale answer (asked for '
                + (requestUri || '(none)') + ', now ' + (this.activeUri || '(none)') + ')');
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
 * A file URI reduced to a form two spellings of the same file agree on.
 *
 * <p>
 * <b>Why string comparison was wrong.</b> VS Code reports a Windows file as
 * <c>file:///d%3A/Document/x.sv</c> - lower-case drive letter, percent-encoded
 * colon. The server normalizes that to <c>file:///D:/Document/x.sv</c> before
 * it answers, so comparing the two spellings as strings says "a different
 * file" and the pane ignores the notification. That is why it followed a
 * hierarchy click (which refreshes unconditionally) but not an edit.
 * </p>
 *
 * <p>
 * <b>What is compared.</b> The scheme, the decoded path with <c>\</c> folded to
 * <c>/</c> and the drive letter upper-cased, and the query when there is one.
 * The authority is dropped: a <c>file:</c> URI's authority is empty on Windows
 * and may be <c>localhost</c> elsewhere. Only used for this pane's own matching -
 * the uri SENT to the server is untouched, so nothing is rewritten on the way
 * out.
 * </p>
 *
 * @param {string} uriString a file uri, or null
 * @returns {string} a comparison key, or '' for "no file"
 */
function uriKey(uriString) {
    if (!uriString) return '';
    // Anything that is not a file uri (git:, output:, untitled:) has no path
    // here, and its own text is the best identity it has.
    if (!uriString.startsWith('file:')) return uriString;

    let rest = uriString.substring('file:'.length);
    // Drop the authority ("//host" / "//").
    if (rest.startsWith('//')) {
        const slash = rest.indexOf('/', 2);
        rest = slash < 0 ? '' : rest.substring(slash);
    }

    // Separate a query / fragment before decoding, so an encoded '?' in the
    // path is not mistaken for one.
    let tail = '';
    const cut = rest.search(/[?#]/);
    if (cut >= 0) {
        tail = rest.substring(cut);
        rest = rest.substring(0, cut);
    }

    let path = rest;
    try {
        path = decodeURIComponent(rest);
    } catch (e) {
        // A malformed escape: keep the raw text rather than throwing on a
        // notification.
    }
    path = path.replace(/\\/g, '/');

    // Dropping the authority leaves a leading '/', so "/d:/x" has to lose it
    // before the drive letter can be folded. Without this the two spellings of
    // one Windows file still differ ("/d:" vs "/D:") and the pane ignores the
    // notification - which is the bug this function exists to prevent.
    if (path.length >= 4 && path[0] === '/' && /[a-z]/i.test(path[1]) && path[2] === ':') {
        path = path.substring(1);
    }

    // `d:/x` -> `D:/x`. The drive letter is case-insensitive; the rest of a
    // Windows path is too, but the server's own ids keep the case they were
    // given, so only the letter is folded.
    if (path.length >= 2 && path[1] === ':' && /[a-z]/i.test(path[0])) {
        path = path[0].toUpperCase() + path.substring(1);
    }

    return 'file:///' + path + tail;
}

/**
 * The tree the page is born with: "waiting for the server".
 *
 * <p>
 * The page must be assigned synchronously (VS Code expects a document from
 * `resolveWebviewView`), but the rows come from the server. Rather than leave
 * the body blank - which is indistinguishable from a broken pane - the first
 * paint says what it is waiting for. It is replaced by the server's tree as soon
 * as that arrives.
 * </p>
 *
 * <p>
 * The node shape is the renderer's own vocabulary (a stack of text), so this
 * needs no host-side rendering code: it is the same thing the server would send
 * for an empty list.
 * </p>
 */
function buildWaitingTree() {
    return {
        type: 'stack',
        gap: 4,
        children: [
            { type: 'text', text: 'Collecting messages...', kind: 'muted' },
        ],
    };
}

/**
 * A tree that reports why there is nothing to show.
 *
 * @param {any} error the failure, or null when the server answered without a tree
 * @param {string} [message] the server's own explanation
 */
function buildErrorTree(error, message) {
    const detail = message
        || (error && error.message ? error.message : 'the server did not answer');
    return {
        type: 'stack',
        gap: 4,
        children: [
            { type: 'text', text: 'Messages are unavailable', kind: 'error' },
            { type: 'text', text: String(detail), kind: 'muted' },
        ],
    };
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
