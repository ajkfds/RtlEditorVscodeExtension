'use strict';

const vscode = require('vscode');
const { spawn } = require('child_process');

// Same reasoning as the guarded require of ./messageView below: a throw while
// loading a sibling module would abort the whole extension. The hierarchy is
// required (the view is core), but the failure is recorded so it is
// diagnosable instead of a bare "extension failed to activate".
let registerHierarchy = null;
let hierarchyLoadError = null;
try {
    registerHierarchy = require('./hierarchy').registerHierarchy;
} catch (err) {
    hierarchyLoadError = err;
}

// The Message view lives in its own module. Requiring it at the top level
// means a syntax error / bad export there throws while the extension module is
// being loaded, which VS Code reports as "the extension failed to activate"
// and then disables the whole extension - the RTL Hierarchy, hover, completion
// and everything else stop working because of one optional pane.
//
// Load it defensively instead: a broken messageView.js then only disables that
// pane, and the reason is recorded in the crash log.
let registerMessageView = null;
let messageViewLoadError = null;
try {
    registerMessageView = require('./messageView').registerMessageView;
} catch (err) {
    messageViewLoadError = err;
}

// Server-described forms (`rtl/ui/*`). This is the generic renderer: the server
// sends a UI tree, this module paints it and forwards interactions. Loaded
// defensively for the same reason as the message view.
let uiView = null;
let uiViewLoadError = null;
try {
    uiView = require('./uiView');
} catch (err) {
    uiViewLoadError = err;
}

// The live parse log (a second Output channel the server pushes `rtl/log` into).
// Loaded defensively for the same reason: a broken module here must only disable
// the log, not the whole extension.
let parseLogViewModule = null;
let parseLogViewLoadError = null;
try {
    parseLogViewModule = require('./parseLogView');
} catch (err) {
    parseLogViewLoadError = err;
}

// Created in activateCore() once the client factory is available.
let parseLogViewRef = null;

let log = null;
let logFilePath = null;
// Directory of the extension's own log file, recorded by initLog(). The crash
// log lives next to it (see getCrashLogPath). Declared here, before initLog()
// runs, so the assignment below is not a temporal-dead-zone reference.
let crashLogDir = null;
function initLog(context) {
    if (!log) {
        log = vscode.window.createOutputChannel('SystemVerilog LSP');
        context.subscriptions.push(log);
        // Mirror every line to a file as well. The RTL Hierarchy view renders
        // silently empty when a request fails, and the OutputChannel is easy to
        // miss, so a plain file is the reliable way to diagnose it. Prefer the
        // extension's own log folder (context.logUri); fall back to the temp
        // directory when it is unavailable.
        try {
            const fs = require('fs');
            const path = require('path');
            let dir = null;
            if (context && context.logUri) {
                dir = context.logUri.fsPath;
            } else if (context && context.globalStorageUri) {
                dir = context.globalStorageUri.fsPath;
            }
            if (dir) {
                fs.mkdirSync(dir, { recursive: true });
                logFilePath = path.join(dir, 'svlsp-extension.log');
            } else {
                logFilePath = path.join(require('os').tmpdir(), 'svlsp-extension.log');
            }
            // Keep the crash log next to the normal log (see getCrashLogPath).
            crashLogDir = path.dirname(logFilePath);
            fs.writeFileSync(logFilePath, '');
        } catch (e) {
            logFilePath = null;
        }
    }
    return log;
}
function logLine(msg) {
    const line = '[' + new Date().toISOString() + '] ' + msg;
    // appendLine() throws "Channel has been closed" once the extension host is
    // being torn down (window close / reload). logLine() is called from
    // ChildProcess event handlers (e.g. the server's 'exit'), so an unguarded
    // throw there becomes an uncaughtException, and the uncaughtException
    // handler then fails the same way -> Node aborts the host with SIGABRT
    // (exit code 134). Guard it exactly like crashLog() does.
    try { if (log) log.appendLine(line); } catch (e) { /* channel closed */ }
    if (logFilePath) {
        try { require('fs').appendFileSync(logFilePath, line + '\n'); } catch (e) { /* ignore */ }
    }
}

// ---- crash log -------------------------------------------------------
//
// An exception thrown from activate() (or an unhandled rejection anywhere in
// the extension) makes VS Code show a one-line notification and then disables
// the extension: the Extension Development Host window closes and nothing is
// written to the OutputChannel, because initLog() may not have run yet and the
// channel dies with the host. That made "the extension no longer starts"
// impossible to diagnose.
//
// crashLog() therefore writes to a plain file that does not depend on the
// extension host staying alive, and is also called from the process-level
// handlers installed by installCrashHandlers().
let crashLogPath = null;
function getCrashLogPath() {
    if (crashLogPath) return crashLogPath;
    try {
        const path = require('path');
        const os = require('os');
        crashLogPath = path.join(crashLogDir || os.tmpdir(), 'svlsp-extension-crash.log');
    } catch (e) {
        crashLogPath = null;
    }
    return crashLogPath;
}

/** Appends a crash record (message + stack) to the crash log and the channel. */
function crashLog(where, err) {
    const detail = err && err.stack ? err.stack : String(err);
    const line = '[' + new Date().toISOString() + '] ' + where + ': ' + detail;
    // OutputChannel first (visible while the host is alive), then the file.
    try { if (log) log.appendLine(line); } catch (e) { /* ignore */ }
    try { if (logFilePath) require('fs').appendFileSync(logFilePath, line + '\n'); } catch (e) { /* ignore */ }
    const file = getCrashLogPath();
    if (file) {
        try { require('fs').appendFileSync(file, line + '\n'); } catch (e) { /* ignore */ }
    }
    return file;
}

/**
 * Installs process-level handlers so an exception that escapes activate() or
 * any unhandled promise rejection is written to the crash log instead of
 * silently killing the extension host.
 */
// Guards against registering the process-level handlers more than once.
//
// activate() runs again on every "Reload Window" / extension host restart in
// the same process, and process.on() appends a listener each time. After ten
// activations Node prints
//   MaxListenersExceededWarning: Possible EventEmitter memory leak detected.
//   11 uncaughtException listeners added to [process].
// and every crash is then reported N times. Worse, the handlers are what keep
// the host alive on an uncaught exception, so a pile of them makes the failure
// path itself unreliable. Register exactly once per process.
let crashHandlersInstalled = false;
function installCrashHandlers() {
    if (crashHandlersInstalled) return;
    crashHandlersInstalled = true;
    process.on('uncaughtException', (err) => {
        // This handler must never throw. If it does, Node aborts the whole
        // extension host with SIGABRT (exit code 134) instead of just logging
        // the original error. showErrorMessage() rejects/throws once the host
        // is shutting down ("Channel has been closed"), so it is wrapped and
        // its promise is explicitly caught.
        const file = crashLog('uncaughtException', err);
        try {
            const shown = vscode.window.showErrorMessage(
                'SystemVerilog LSP crashed: ' + (err && err.message) +
                (file ? ' (see ' + file + ')' : ''));
            if (shown && typeof shown.catch === 'function') shown.catch(() => { /* host closing */ });
        } catch (e) { /* ignore */ }
    });
    process.on('unhandledRejection', (reason) => {
        // "Canceled" rejections are normal when the host is torn down; do not
        // spam the crash log with them.
        const message = reason && reason.message ? String(reason.message) : String(reason);
        if (message === 'Canceled' || message === 'Canceled: Canceled') return;
        crashLog('unhandledRejection', reason);
    });
}
/** Reveals the OutputChannel (and reports the log file path). */
function showLog() {
    // Same reasoning as logLine(): the channel may already be closed.
    try { if (log) log.show(true); } catch (e) { /* channel closed */ }
    if (logFilePath) {
        try { vscode.window.setStatusBarMessage('SystemVerilog LSP log: ' + logFilePath, 8000); } catch (e) { /* ignore */ }
    }
}

// ---- raw JSON-RPC (LSP over stdio) client, no external dependencies ----

/**
 * Transport abstraction so the client can talk to either a spawned server
 * process (stdio, the default) or a server that is already listening on a TCP
 * port (debugging: the C# debugger launches the server, see
 * SVLSP_SERVER_PORT below).
 *
 * A transport exposes:
 *   onData(cb)    - raw bytes from the server
 *   onStderr(cb)  - server diagnostics (process transport only)
 *   onExit(cb)    - the connection ended
 *   write(buffer) - send raw bytes to the server
 *   kill()        - tear the connection down
 */
function createProcessTransport(proc) {
    return {
        onData: (cb) => proc.stdout.on('data', cb),
        onStderr: (cb) => proc.stderr.on('data', cb),
        onExit: (cb) => proc.on('exit', (code) => cb(code)),
        write: (buffer) => {
            if (proc.stdin.writable) proc.stdin.write(buffer);
        },
        kill: () => { try { proc.kill(); } catch (e) { /* ignore */ } },
    };
}

class RawLspClient {
    constructor(transport) {
        this.transport = transport;
        this.nextId = 1;
        this.pending = new Map(); // id -> {resolve, reject}
        this.notifications = new Map(); // method -> handler
        this.buffer = Buffer.alloc(0);
        this.closed = false;

        this.transport.onData((chunk) => this.onData(chunk));
        this.transport.onStderr((chunk) => {
            // Route the server's stderr (workspace scan progress, parse
            // failures, full stack traces) into the extension log file so the
            // user can see exactly what the server did.
            const text = chunk.toString();
            console.error('[svlsp server stderr]', text);
            for (const line of text.split(/\r?\n/)) {
                if (line.trim().length > 0) logLine('[server] ' + line);
            }
        });
        this.transport.onExit((code) => {
            this.closed = true;
            for (const p of this.pending.values()) {
                p.reject(new Error('server exited (code ' + code + ')'));
            }
            this.pending.clear();
        });
    }

    onData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        // LSP framing: headers terminated by \r\n\r\n, then Content-Length body
        while (true) {
            const sep = this.buffer.indexOf('\r\n\r\n');
            if (sep < 0) return;
            const header = this.buffer.slice(0, sep).toString('ascii');
            const m = /Content-Length:\s*(\d+)/i.exec(header);
            if (!m) {
                this.buffer = this.buffer.slice(sep + 4);
                continue;
            }
            const length = parseInt(m[1], 10);
            if (this.buffer.length < sep + 4 + length) return;
            const body = this.buffer.slice(sep + 4, sep + 4 + length).toString('utf8');
            this.buffer = this.buffer.slice(sep + 4 + length);
            this.dispatch(JSON.parse(body));
        }
    }

    dispatch(msg) {
        if (msg.id !== undefined && (msg.method === undefined || msg.result !== undefined || msg.error !== undefined)) {
            // response to a request
            const p = this.pending.get(msg.id);
            if (p) {
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(msg.error.message || 'server error'));
                else p.resolve(msg.result);
            }
        } else if (msg.method) {
            const h = this.notifications.get(msg.method);
            if (h) h(msg.params);
        }
    }

    send(method, params) {
        this.write(JSON.stringify({ jsonrpc: '2.0', method, params }));
    }

    request(method, params, timeoutMs) {
        // A request on a closed transport can never be answered, and the
        // transport is not going to emit another 'exit' (it already did), so
        // the promise would hang until the timeout - or forever when the caller
        // passed none. Fail immediately so ensureClient() can reconnect.
        if (this.closed) {
            return Promise.reject(new Error('server connection is closed: ' + method));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            if (timeoutMs && timeoutMs > 0) {
                // A request that never gets an answer would otherwise leave the
                // caller (e.g. the RTL Hierarchy getChildren) awaiting forever,
                // which renders as a silently empty tree view.
                setTimeout(() => {
                    if (this.pending.has(id)) {
                        this.pending.delete(id);
                        reject(new Error('request timed out: ' + method));
                    }
                }, timeoutMs);
            }
            this.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        });
    }

    write(text) {
        if (this.closed) return;
        const body = Buffer.from(text, 'utf8');
        const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii');
        this.transport.write(Buffer.concat([header, body]));
    }

    onNotification(method, handler) {
        this.notifications.set(method, handler);
    }

    dispose() {
        this.closed = true;
        this.transport.kill();
    }
}

// --- workspace root reporting -------------------------------------------

// The RTL Hierarchy view lists the WHOLE workspace, so the server has to know
// every workspace root - not just the first one. Without this the tree only
// ever contains the documents the client opened.
function workspaceFoldersList() {
    return vscode.workspace.workspaceFolders || [];
}

function workspaceFolderParams() {
    const folders = workspaceFoldersList();
    if (folders.length > 0) {
        return folders.map((folder) => ({
            uri: folder.uri.toString(),
            name: folder.name,
        }));
    }
    // No folder open: report the inferred root so the server can scan the
    // project (see workspaceRootUri).
    const inferred = inferRootFromOpenDocuments();
    return inferred ? [{ uri: inferred.toString(), name: 'workspace' }] : [];
}

function workspaceRootUri() {
    const folders = workspaceFoldersList();
    if (folders.length > 0) return folders[0].uri.toString();
    // No folder open ("File > Open File"): report the directory of an open
    // SystemVerilog document as the root. Without this the server has no
    // workspace root at initialize, cannot scan the project, and the RTL
    // Hierarchy view renders empty until a document is opened (and even then
    // only if the tree is re-fetched).
    const inferred = inferRootFromOpenDocuments();
    return inferred ? inferred.uri.toString() : null;
}

/**
 * Directory of the first open SystemVerilog / Verilog document, used as a
 * workspace root when the window has no folder open.
 */
function inferRootFromOpenDocuments() {
    for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme !== 'file') continue;
        const lang = doc.languageId;
        if (lang !== 'systemverilog' && lang !== 'verilog') continue;
        // Uri.joinPath(uri, '..') is not normalised, so build the parent
        // directory explicitly from the filesystem path.
        const dir = require('path').dirname(doc.uri.fsPath);
        return vscode.Uri.file(dir);
    }
    return null;
}

/**
 * The Debug build of the server, used when the debug transport could not
 * connect.
 *
 * <para>
 * The usual cause is starting "Run Extension (connect to C# debug server)
 * [compound only]" on its own: nothing launched the server, so the extension
 * falls back to spawning. Spawning the PUBLISHED copy under server/ then looks
 * like it works while silently ignoring every C# change and never binding a
 * breakpoint, because a publish is not the build the debugger knows about.
 * Preferring bin/Debug makes the fallback run the source the user is editing.
 * </para>
 *
 * Returns null when no Debug build exists (a packaged .vsix, a fresh clone).
 */
function resolveDebugServerCommand(context) {
    const fs = require('fs');
    const root = context ? context.extensionUri : null;
    if (!root) return null;

    // The wrapper first: it is the binary the extension runs everywhere else, so
    // a debug session must exercise the same code path (settings + contributed
    // menu rows). The bare server is kept as a fallback so an older checkout
    // still debugs.
    const candidates = [
        // <repo>/SystemVerilogLanguageServerWrapper/bin/Debug/net10.0/...
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServerWrapper', 'bin', 'Debug', 'net10.0',
            'SystemVerilogLanguageServerWrapper.exe').fsPath,
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServerWrapper', 'bin', 'Debug', 'net10.0',
            'SystemVerilogLanguageServerWrapper.dll').fsPath,
        // a BaseOutputPath override, e.g. obj/tmpbuild (used when bin/ is locked)
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServerWrapper', 'obj', 'tmpbuild', 'Debug', 'net10.0',
            'SystemVerilogLanguageServerWrapper.exe').fsPath,
        // <repo>/SystemVerilogLanguageServer/bin/Debug/net10.0/...
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServer', 'bin', 'Debug', 'net10.0',
            'SystemVerilogLanguageServer.exe').fsPath,
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServer', 'bin', 'Debug', 'net10.0',
            'SystemVerilogLanguageServer.dll').fsPath,
        vscode.Uri.joinPath(root, '..', 'SystemVerilogLanguageServer', 'obj', 'tmpbuild', 'Debug', 'net10.0',
            'SystemVerilogLanguageServer.exe').fsPath,
    ];
    // Newest wins, not first-listed.
    //
    // bin/ is normally the freshest, but it is also the one a running server
    // locks: when a build cannot replace it, the only updated copy is the
    // obj/<path> one, and picking bin/ first then silently ran a stale server -
    // which looks exactly like "my change did nothing". Comparing timestamps
    // removes the guesswork (and the need to close VS Code before every build).
    let best = null;
    let bestTime = -1;
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        let time = 0;
        try { time = fs.statSync(candidate).mtimeMs; } catch (e) { continue; }
        if (time <= bestTime) continue;
        best = candidate;
        bestTime = time;
    }
    if (!best) return null;

    logLine('debug server: ' + best + ' (' + new Date(bestTime).toISOString() + ')');
    // A .dll has to be run through the host; an .exe can be spawned directly.
    return best.toLowerCase().endsWith('.dll')
        ? { command: 'dotnet', args: [best] }
        : { command: best, args: [] };
}

/**
 * The `--settings` argument for the wrapper, from the
 * `systemverilogLsp.wrapperSettings` setting.
 *
 * The wrapper searches for wrapper.settings.yaml on its own, so this is only
 * needed to point every workspace at one shared file. It is passed as an
 * argument rather than an environment variable so a debug launch (which starts
 * the binary directly) behaves the same as a spawned one.
 */
function wrapperSettingsArgs() {
    const config = vscode.workspace.getConfiguration('systemverilogLsp');
    const settingsPath = config.get('wrapperSettings', '');
    return settingsPath ? ['--settings', settingsPath] : [];
}

/**
 * True when the user asked for the minimal file-open behaviour
 * (`systemverilogLsp.minimalFileOpen`).
 *
 * <p>Read on every use, not cached at activation, so toggling the setting takes
 * effect without reloading the window. Defined here because two places need
 * it: the hierarchy closes the previous editor, and the didClose handler
 * decides whether to tell the server.</p>
 */
function isMinimalFileOpen() {
    return vscode.workspace
        .getConfiguration('systemverilogLsp')
        .get('minimalFileOpen', false) === true;
}

function resolveServerCommand(context) {
    const config = vscode.workspace.getConfiguration('systemverilogLsp');
    let serverPath = config.get('serverPath', '');

    if (!serverPath) {
        // Prefer a bundled server. The packaged .vsix ships the published
        // binaries under <extension>/server/ (Windows) and
        // <extension>/server-linux-x64/ (Linux), so the extension is
        // self-contained (no separate build / serverPath needed). Development
        // layouts (RtlEditorVscodeExtension/ inside the repo, or a sibling
        // publish folder) are also tried so F5 debugging keeps working. Falling
        // back to `dotnet run` would execute bin/Debug, which is often stale (a
        // running server keeps the DLL locked, so the rebuild silently fails).
        // The wrapper is the binary the extension ships and runs: it configures
        // the server from wrapper.settings.yaml and adds the menu rows the user
        // defined, then serves the same LSP protocol. The bare server is still
        // accepted (an older bundle, or a user pointing serverPath at it), so
        // upgrading the extension cannot break a working install.
        const wrapperExe = 'SystemVerilogLanguageServerWrapper.exe';
        const wrapperNoExt = 'SystemVerilogLanguageServerWrapper';
        const exe = 'SystemVerilogLanguageServer.exe';
        const noExt = 'SystemVerilogLanguageServer';
        // A publish is RID specific (the managed DLLs, the .deps.json and the
        // native libraries differ per platform), so the two bundles cannot
        // share one folder:
        //   server/              Windows   (update-server.bat)
        //   server-linux-x64/    Linux     (update-server.sh, self-contained)
        // Look in the folder that matches this host first, then the other one
        // (a mismatched apphost simply fails to spawn, so the order only
        // decides which binary is tried first).
        const isLinux = process.platform === 'linux';
        const platformServerDir = isLinux ? 'server-linux-x64' : 'server';
        const otherServerDir = isLinux ? 'server' : 'server-linux-x64';
        const candidates = [
            // bundled wrapper (packaged .vsix) for this platform
            vscode.Uri.joinPath(context.extensionUri, platformServerDir, wrapperExe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, platformServerDir, wrapperNoExt).fsPath,
            // bundled server of this platform (a bundle built before the wrapper
            // existed; still served, just without the wrapper's additions)
            vscode.Uri.joinPath(context.extensionUri, platformServerDir, exe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, platformServerDir, noExt).fsPath,
            // bundled bundle of the other platform (kept last: only useful when
            // the RID-specific folder was not built yet)
            vscode.Uri.joinPath(context.extensionUri, otherServerDir, wrapperExe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, otherServerDir, wrapperNoExt).fsPath,
            vscode.Uri.joinPath(context.extensionUri, otherServerDir, exe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, otherServerDir, noExt).fsPath,
            // development: publish folder inside / next to the repo
            vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServerWrapper', 'publish', wrapperExe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServerWrapper', 'publish', wrapperNoExt).fsPath,
            vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServerWrapper', 'publish', wrapperExe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServerWrapper', 'publish', wrapperNoExt).fsPath,
            vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServer', 'publish', exe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServer', 'publish', noExt).fsPath,
            vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServer', 'publish', exe).fsPath,
            vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServer', 'publish', noExt).fsPath,
        ];
        for (const candidate of candidates) {
            if (require('fs').existsSync(candidate)) {
                serverPath = candidate;
                break;
            }
        }
    }

    if (serverPath) {
        // Log which binary is actually used, with its timestamp. The bundled
        // server under <extension>/server/ is a copy of a publish, so it goes
        // stale silently after a source change; the first symptom is an old
        // server answering ("unknown snippet: autoFormat", a missing rtl/*
        // method, ...). Printing the path + mtime makes that obvious without
        // having to inspect the DLLs.
        try {
            const stat = require('fs').statSync(serverPath);
            logLine('server binary: ' + serverPath + ' (' + stat.size + ' bytes, ' +
                stat.mtime.toISOString() + ')');
        } catch (e) {
            logLine('server binary: ' + serverPath + ' (stat failed: ' + e + ')');
        }
        return { command: serverPath, args: wrapperSettingsArgs() };
    }

    const projectCandidates = [
        vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServerWrapper', 'SystemVerilogLanguageServerWrapper.csproj').fsPath,
        vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServerWrapper', 'SystemVerilogLanguageServerWrapper.csproj').fsPath,
        vscode.Uri.joinPath(context.extensionUri, 'SystemVerilogLanguageServer', 'SystemVerilogLanguageServer.csproj').fsPath,
        vscode.Uri.joinPath(context.extensionUri, '..', 'SystemVerilogLanguageServer', 'SystemVerilogLanguageServer.csproj').fsPath,
    ];
    for (const candidate of projectCandidates) {
        if (require('fs').existsSync(candidate)) {
            return { command: 'dotnet', args: ['run', '--project', candidate].concat(wrapperSettingsArgs()) };
        }
    }

    return null;
}

let client = null;
let initPromise = null;
const openedDocs = new Map(); // uri -> open count
// set by activate(); used to re-fetch the RTL Hierarchy tree once the LSP
// session is ready (the view can render before the client has started, in
// which case the first fetch comes back empty).
let hierarchyProviderRef = null;
// set by activate(); the Message view (Auxiliary Bar) mirrors the diagnostics
// the server publishes, so it is fed from the publishDiagnostics handler.
let messageViewProviderRef = null;
// Last connection failure reported to the log. The RTL Hierarchy asks for the
// children of every expanded node, so one unreachable server produced dozens of
// identical stack traces and the first one (the only useful one) scrolled away.
// Cleared on the next successful call.
let lastReportedClientError = null;

function withClient(fn) {
    return ensureClient().then((c) => {
        // A successful call clears the memo, so the next outage is reported
        // again (the memo only suppresses the flood of identical failures).
        lastReportedClientError = null;
        return fn(c);
    }, (err) => {
        // Report a given failure ONCE. The RTL Hierarchy calls getChildren per
        // node, so an unreachable server used to print the same stack dozens of
        // times and buried the first (only useful) occurrence.
        const key = String(err && err.message ? err.message : err);
        if (key !== lastReportedClientError) {
            lastReportedClientError = key;
            logLine('ERROR: ' + (err && err.stack ? err.stack : err.message));
        }
        // Never let the error report itself throw: this runs inside a promise
        // rejection handler, and an unguarded throw here would surface as an
        // unhandledRejection (and, while the host is closing, as a crash).
        try {
            const shown = vscode.window.showErrorMessage('SystemVerilog LSP: ' + err.message);
            if (shown && typeof shown.catch === 'function') shown.catch(() => { /* host closing */ });
        } catch (e) { /* ignore */ }
        return undefined;
    });
}

/**
 * Debug transport: when SVLSP_SERVER_PORT is set, the server is NOT spawned.
 * Instead the extension connects to a server that is already listening on that
 * loopback port. This is what makes "F5 starts both the extension host and the
 * C# server" work: the C# debugger launches the server (so breakpoints in the
 * server are hit) and the extension host connects to it.
 *
 * The port is read from the environment of the extension host, which the
 * "Run Extension (connect to C# server :9250)" launch configuration in
 * <repo>/.vscode/launch.json sets via "env".
 */
function debugServerPort() {
    const raw = process.env.SVLSP_SERVER_PORT;
    if (!raw) return 0;
    const port = parseInt(raw, 10);
    return Number.isFinite(port) && port > 0 ? port : 0;
}

/**
 * Connects to a server already listening on 127.0.0.1:<port>. Retries for a
 * short while because the extension host and the server are launched in
 * parallel by the compound launch: the server may still be starting up.
 */
function connectToDebugServer(port) {
    const net = require('net');
    // How long to wait for the C# debug server before giving up.
    //
    // This is only reached when SVLSP_SERVER_PORT is set, i.e. when the user
    // explicitly asked for the C# debug transport - so the cost of waiting is
    // paid only in the case where the session is being set up anyway. Waiting
    // too little is much worse than waiting too long: the caller then falls
    // back to spawning the bundled server, which *works* but binds no C#
    // breakpoint, so the session silently stops being debuggable. That is the
    // failure this timeout exists to avoid.
    //
    // Measured: the wrapper starts listening ~0.52 s after launch without a
    // debugger. Under the C# debugger it is slower (symbol loading), so the
    // budget has to cover a cold start. 4 s was too tight; 20 s costs nothing
    // in the healthy case (the first attempt connects) and only delays the
    // "you forgot to start the server" error.
    //
    // SVLSP_SERVER_CONNECT_TIMEOUT_MS overrides it for slow machines.
    const configured = parseInt(process.env.SVLSP_SERVER_CONNECT_TIMEOUT_MS || '', 10);
    const budgetMs = Number.isFinite(configured) && configured > 0 ? configured : 20000;
    const deadline = Date.now() + budgetMs;
    let attemptCount = 0;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            attemptCount++;
            const socket = net.connect({ host: '127.0.0.1', port });
            // `settled` guards the retry path: once the socket has connected
            // (or the deadline passed) a later 'error' must not start another
            // connection attempt.
            let settled = false;
            // A PERMANENT error listener (not `once`): socket.destroy() can
            // emit a second error (ECONNRESET / ERR_STREAM_DESTROYED) and an
            // unhandled 'error' event would crash the extension host. This was
            // the source of the "unable to ... at Socket.<anonymous>" crash.
            socket.on('error', (err) => {
                if (settled) {
                    logLine('debug server socket error (ignored): ' + err.message);
                    return;
                }
                settled = true;
                socket.destroy();
                if (Date.now() > deadline) {
                    reject(new Error(
                        'could not connect to the debug server on 127.0.0.1:' + port +
                        ' after ' + attemptCount + ' attempt(s) in ' + budgetMs + ' ms: ' + err.message +
                        '. Start "Launch: SystemVerilog Language Server (C#)" (or the ' +
                        '"Extension + Language Server" compound) first, or unset ' +
                        'SVLSP_SERVER_PORT to let the extension spawn the server itself. ' +
                        'If the C# session IS running, it may have failed to bind the port ' +
                        '(a previous session still holding it?) - see its Debug Console output.'));
                    return;
                }
                // Log the first attempt and then every 8th (~2s) so a wait is
                // visible in the log instead of looking like a hang.
                if (attemptCount === 1 || attemptCount % 8 === 0) {
                    logLine('waiting for the debug server on 127.0.0.1:' + port +
                        ' (attempt ' + attemptCount + '): ' + err.message);
                }
                setTimeout(attempt, 250);
            });
            socket.once('connect', () => {
                settled = true;
                logLine('connected to debug server on 127.0.0.1:' + port);
                resolve(socket);
            });
        };
        attempt();
    });
}

/**
 * Makes the bundled apphost executable on Linux/macOS.
 *
 * A RID-specific publish produces a native launcher (an ELF binary for
 * linux-x64), but the executable permission bit is a POSIX attribute that a
 * Windows cross-publish cannot set and that zip / .vsix packaging does not
 * preserve. Without it spawn() fails with EACCES ("spawn ... EACCES"), which
 * looks like a missing server. The extension folder is writable by the user
 * who installed the extension, so fixing the bit here is enough.
 */
function ensureServerExecutable(command) {
    if (process.platform === 'win32') return;
    if (!command || !require('fs').existsSync(command)) return;
    try {
        const fs = require('fs');
        const mode = fs.statSync(command).mode;
        // 0o111 = any execute bit set
        if ((mode & 0o111) === 0) {
            fs.chmodSync(command, mode | 0o755);
            logLine('set the executable bit on ' + command);
        }
    } catch (e) {
        logLine('could not set the executable bit on ' + command + ': ' + e.message);
    }
}

/**
 * Spawns the server and wraps it in a client (the normal, packaged path).
 *
 * Returns { client, spawnFailed }:
 *   - client:      the RawLspClient (already wired to its transport)
 *   - spawnFailed: a promise that rejects if the process could not be started
 *                  (missing binary, permission), so the pending initialize is
 *                  rejected instead of hanging forever.
 */
function createSpawnedClient(preferDebugBuild) {
    const server = preferDebugBuild
        ? resolveDebugServerCommand(getContext()) ?? resolveServerCommand(getContext())
        : resolveServerCommand(getContext());
    if (!server) {
        return {
            client: null,
            spawnFailed: Promise.reject(new Error(
                'server executable not found. The extension expects a bundled wrapper under ' +
                '<extension>/server/ (Windows) or <extension>/server-linux-x64/ (Linux) ' +
                '(SystemVerilogLanguageServerWrapper, or a plain SystemVerilogLanguageServer binary), ' +
                'or set "systemverilogLsp.serverPath" to a published binary. ' +
                'To build it: update-server.bat (Windows) / update-server.sh (linux-x64)'
            )),
        };
    }

    ensureServerExecutable(server.command);
    logLine('starting server: ' + server.command + ' ' + server.args.join(' '));
    const proc = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    // These run from ChildProcess event handlers. logLine() is guarded, but the
    // handlers are also wrapped so a throw can never escape into
    // uncaughtException while the host is shutting down.
    proc.on('error', (err) => { try { logLine('server spawn error: ' + err.message); } catch (e) { /* ignore */ } });
    proc.on('exit', (code) => { try { logLine('server exited with code ' + code); } catch (e) { /* ignore */ } });
    // A spawn failure (missing binary, permission) must reject the pending
    // initialize instead of leaving the promise pending forever.
    const spawnFailed = new Promise((_, reject) => {
        proc.on('error', (err) => reject(new Error('server spawn failed: ' + err.message)));
    });
    return { client: new RawLspClient(createProcessTransport(proc)), spawnFailed };
}

/**
 * Creates the LSP client for the current transport.
 *
 * When SVLSP_SERVER_PORT is set the extension first tries to CONNECT to a
 * server that is already listening (the C# debugger launched it, so
 * breakpoints in the server work). If that connection cannot be established
 * the extension falls back to spawning the server, so "Run Extension" alone
 * still works even though the launch configuration sets the variable.
 */
async function createClient() {
    const debugPort = debugServerPort();
    if (debugPort > 0) {
        logLine('debug transport: connecting to 127.0.0.1:' + debugPort + ' (server is not spawned)');
        let socket;
        try {
            socket = await connectToDebugServer(debugPort);
        } catch (err) {
            // Not fatal: fall back to spawning the server so a plain
            // "Run Extension" (without the C# launch) keeps working.
            logLine('debug transport unavailable, falling back to spawning the server: ' + err.message);
            // Say it out loud. Falling back silently is what made "C# is not
            // debuggable" so hard to diagnose: the extension worked, so nothing
            // looked wrong, while the server in use was the published DLL under
            // server/ - never the Debug build, so no C# breakpoint could bind.
            // The usual cause is starting "Run Extension (connect to C# debug
            // server)" on its own: that configuration only CONNECTS, it does not
            // launch the server. Use the "Extension + Language Server" compound.
            const shown = vscode.window.showWarningMessage(
                'SystemVerilog LSP: the C# debug server on 127.0.0.1:' + debugPort +
                ' did not answer, so the bundled server was started instead. ' +
                'C# breakpoints will NOT bind. Start the "Extension + Language Server" ' +
                'compound (or "Launch: SystemVerilog Language Server (C#)" first).');
            if (shown && typeof shown.catch === 'function') shown.catch(() => { /* host closing */ });
            // Prefer the Debug build so the fallback runs the source being
            // edited (and so a breakpoint can bind if the user attaches later).
            return createSpawnedClient(true);
        }
        const transport = {
            onData: (cb) => socket.on('data', cb),
            onStderr: () => { /* no separate stderr over TCP */ },
            onExit: (cb) => {
                socket.on('close', () => cb('socket closed'));
                socket.on('error', (err) => cb('socket error: ' + err.message));
            },
            write: (buffer) => { if (socket.writable) socket.write(buffer); },
            kill: () => { try { socket.destroy(); } catch (e) { /* ignore */ } },
        };
        return {
            client: new RawLspClient(transport),
            // The connection is already up, so nothing can fail here.
            spawnFailed: new Promise(() => { /* never rejects */ }),
        };
    }

    return createSpawnedClient();
}

function ensureClient() {
    // A client whose transport has closed can never answer again, yet
    // initPromise is already resolved, so without this the extension kept
    // handing out the dead client: every request then waited for its timeout
    // (or forever) and the UI showed "no response". This happened after a
    // Reload Window reconnected to the same TCP server while the old socket
    // was still registered (see the "server exited (code socket closed)" log
    // lines). Forget it so the next call reconnects.
    if (client && client.closed) {
        logLine('client transport is closed; reconnecting');
        client = null;
        initPromise = null;
    }
    if (initPromise) return initPromise;
    if (client) return Promise.resolve(client);

    // createClient() may await the TCP connection, so the whole setup runs
    // inside initPromise: concurrent callers (getChildren, hover, ...) all
    // await the same promise instead of racing to create a second client.
    initPromise = createClient().then((created) => {
        if (!created.client) {
            // No client could be created: surface the reason to the caller.
            return created.spawnFailed;
        }
        client = created.client;
        return wireClient(client, created.spawnFailed);
    }).catch((err) => {
        // Allow a later retry (e.g. the user starts the server and reloads).
        client = null;
        initPromise = null;
        throw err;
    });
    return initPromise;
}

/**
 * Registers the server notifications and performs the LSP handshake.
 * Split out of ensureClient so the transport setup (which may be async) stays
 * readable.
 *
 * @param {RawLspClient} client
 * @param {Promise<never>} spawnFailed rejects if the transport died before the
 *        handshake finished (spawn error). It never resolves, so it is only
 *        used to fail fast via Promise.race.
 */
function wireClient(client, spawnFailed) {
    // Server-initiated "the hierarchy changed" push (non-standard notification,
    // vendor prefix rtl/). The server sends it on didSave / watched-file
    // changes / workspace-folder changes / workspace-root inference, so the
    // tree redraws without the user pressing refresh. The tree is fetched
    // lazily per expanded node, so a plain redraw is enough.
    client.onNotification('rtl/hierarchyInvalidated', (params) => {
        const reason = params && params.reason ? params.reason : '';
        logLine('hierarchy invalidated by server: ' + reason);
        if (hierarchyProviderRef) {
            hierarchyProviderRef.invalidate(params || {});
        }
    });

    // The server re-parsed a document, so its COLOUR TABLE changed while the
    // TEXT did not. An instance click does exactly that: the same text parsed
    // with a different building block selected.
    //
    // VS Code asks for semantic tokens only when the text changes, so without
    // this the previous selection's colours stayed on screen - measured:
    // clicking A, B then C left A's table on screen, so A kept its colours and
    // B / C stayed grey no matter how often they were clicked.
    //
    // <b>It must go through the provider's own event.</b> The obvious
    // `editor.action.refreshSemanticTokens` command does NOT exist in current
    // VS Code builds - it threw "command ... not found" on every click, as an
    // unhandled rejection (the try/catch could not see it, because
    // executeCommand returns a promise). The documented way for a provider to
    // say "ask me again" is `onDidChangeSemanticTokens`, which is what the
    // provider registered below exposes.
    client.onNotification('semanticTokens/refresh', () => {
        logLine('semantic tokens refresh requested by server');
        notifySemanticTokensChanged();
    });

    // The live parse log: the server pushes the lines it wrote (see
    // LspHandler.Log.cs). Appending them is the whole job - which line is worth
    // logging, and how it is coloured, is decided on the C# side.
    client.onNotification('rtl/log', (params) => {
        if (!parseLogViewRef) return;
        try {
            parseLogViewRef.handleNotification(params);
        } catch (e) {
            // A renderer failure must not take the session down.
            logLine('rtl/log handler failed: ' + (e && e.message));
        }
    });

    client.onNotification('textDocument/publishDiagnostics', (params) => {
        const uri = vscode.Uri.parse(params.uri);
        const diags = (params.diagnostics || []).map((d) => {
            const range = new vscode.Range(
                d.range.start.line, d.range.start.character,
                d.range.end.line, d.range.end.character
            );
            const sev = (d.severity === 1) ? vscode.DiagnosticSeverity.Error :
                        (d.severity === 2) ? vscode.DiagnosticSeverity.Warning :
                        (d.severity === 3) ? vscode.DiagnosticSeverity.Information :
                        vscode.DiagnosticSeverity.Hint;
            // The rule id is NOT copied onto the Diagnostic. VS Code renders a
            // diagnostic's `code` as a trailing "(verilog/...)" both in the
            // Problems pane and in the hover widget, where it sat next to the
            // message and read as a second, redundant line:
            //
            //   ● bitwidth mismatch 8 <- 7 (verilog/bit-width-mismatch-8-7)
            //
            // The code still travels on the wire (`publishDiagnostics`), so
            // tooling and rule suppressions can use it; showing it is the
            // host's choice, and this host chooses not to. The message itself
            // is unchanged.
            return new vscode.Diagnostic(range, d.message, sev);
        });
        const collection = getDiagnosticCollection();
        collection.set(uri, diags);
        // <b>The Messages pane follows the re-parse from this event.</b> The
        // server owns the diagnostic list, and this notification is the exact
        // moment it changed - so the pane asks again here instead of polling,
        // and asks only when the file it is showing is the one that changed (see
        // MessageViewProvider#onDiagnosticsPublished). That is what keeps the
        // pane current without walking the workspace.
        if (messageViewProviderRef) {
            try {
                messageViewProviderRef.onDiagnosticsPublished(params.uri);
            } catch (e) {
                logLine('messages: diagnostics follow failed: ' + (e && e.message));
            }
        }
    });

    return Promise.race([
        client.request('initialize', {
            processId: process.pid,
            rootUri: workspaceRootUri(),
            workspaceFolders: workspaceFolderParams(),
            capabilities: {},
        }, 120000),
        spawnFailed,
    ]).then((result) => {
        logLine('initialize succeeded');
        // Ask the wrapper which contributed tool rows map to which commands. The
        // answer comes from the same binary, so it always matches the settings
        // that binary loaded - the extension never keeps a second copy.
        loadWrapperToolCommands(resolveServerCommand(getContext()));
        // Adopt the server's semantic-token legend instead of keeping a copy
        // here: the token type order is defined once, on the C# side.
        try {
            const legend = result && result.capabilities &&
                result.capabilities.semanticTokensProvider &&
                result.capabilities.semanticTokensProvider.legend;
            if (legend && Array.isArray(legend.tokenTypes) && legend.tokenTypes.length > 0) {
                tokenTypesByIndex = legend.tokenTypes.slice();
                logLine('semantic token legend from server: ' + tokenTypesByIndex.join(','));
                // VS Code froze the legend when the provider was registered
                // during activate (before this handshake), so a fallback array
                // that differs from the server's would mis-index every token
                // from the first difference on. Re-register the provider with
                // the authoritative legend; the old registration is disposed.
                reregisterSemanticTokensProvider();
            }
        } catch (e) {
            logLine('could not read the server legend: ' + (e && e.message));
        }
        client.send('initialized', {});
        // The session exists now, so the server can be asked to push its log.
        // It has been collecting since startup, so the lines written before this
        // point (the workspace scan, the first parses) arrive on the next tick.
        if (parseLogViewRef) {
            try {
                parseLogViewRef.onClientReady();
            } catch (e) {
                logLine('parse log enable failed: ' + (e && e.message));
            }
        }
        // sync already-open documents
        for (const doc of vscode.workspace.textDocuments) {
            maybeOpenDocument(doc);
        }
        // The RTL Hierarchy view may have rendered before the session existed
        // (getChildren awaits ensureClient, but the very first render can race
        // the workspace scan). Redraw now that the server is ready; the server
        // also pushes rtl/hierarchyInvalidated once it infers a workspace root.
        if (hierarchyProviderRef) hierarchyProviderRef.refreshIfEmpty();
        const openDisposable = vscode.workspace.onDidOpenTextDocument((doc) => { logLine('didOpen: ' + doc.uri.toString()); maybeOpenDocument(doc); });
        const changeDisposable = vscode.workspace.onDidChangeTextDocument((e) => {
            // A pending diagnostic hover must not fire while the user is typing:
            // the popup would appear over the text being edited. The delay is
            // reset by the next caret move anyway; this drops the one in flight.
            cancelDiagnosticHover();
            if (e.document && openedDocs.has(e.document.uri.toString())) {
                client.send('textDocument/didChange', {
                    textDocument: { uri: e.document.uri.toString(), version: e.document.version },
                    contentChanges: [{ text: e.document.getText() }],
                });
            }
        });
        const closeDisposable = vscode.workspace.onDidCloseTextDocument((doc) => {
            const key = doc.uri.toString();
            if (!openedDocs.has(key)) return;

            // Minimal file-open mode closes the editor of the file the user
            // navigated AWAY from, and that also closes its document. Telling
            // the server would make it drop the parse result, the diagnostics
            // and the hierarchy children for a file that is still part of the
            // design - and switching back would have to re-parse it.
            //
            // So the document is left open on the SERVER side: `openedDocs`
            // keeps the key and no `didClose` is sent. The host is the only
            // thing that forgot the file, which is exactly what the mode
            // promises ("close only in VS Code, keep the LSP cache"). The entry
            // is released when the extension deactivates.
            if (isMinimalFileOpen()) {
                logLine('didClose suppressed (minimal open): ' + key);
                return;
            }

            openedDocs.delete(key);
            client.send('textDocument/didClose', { textDocument: { uri: key } });
            getDiagnosticCollection().delete(doc.uri);
            // The Messages pane rebuilds from the server, so closing a
            // document needs no per-uri bookkeeping here.
        });
        client.disposables = [openDisposable, changeDisposable, closeDisposable];
        return client;
    }, (err) => {
        client.dispose();
        client = null;
        throw err;
    });
}

let context_ = null;
function getContext() { return context_; }

let diagnosticCollection = null;
function getDiagnosticCollection() {
    if (!diagnosticCollection) {
        diagnosticCollection = vscode.languages.createDiagnosticCollection('systemverilogLsp');
    }
    return diagnosticCollection;
}

function maybeOpenDocument(doc) {
    if (!doc || !client) return;
    const lang = doc.languageId;
    if (lang !== 'systemverilog' && lang !== 'verilog') return;
    const key = doc.uri.toString();
    if (openedDocs.has(key)) return;
    openedDocs.set(key, true);
    client.send('textDocument/didOpen', {
        textDocument: {
            uri: key,
            languageId: lang,
            version: doc.version,
            text: doc.getText(),
        },
    });
}

function positionParams(doc, pos, extra) {
    return Object.assign({
        textDocument: { uri: doc.uri.toString() },
        position: { line: pos.line, character: pos.character },
    }, extra || {});
}

/**
 * True when a hover body carries the inline-coloured HTML the server renders
 * (a run of `<span style="color:...;">`), as opposed to plain markdown.
 *
 * <p>Keyed on the markup, not on a setting: the server decides what it sends,
 * and markdown that carries no colours must not get `supportHtml`.</p>
 */
function isHtmlHover(text) {
    if (typeof text !== 'string') return false;
    // A bare run of coloured spans is the only styling the markdown sanitizer
    // keeps (microsoft/vscode#121497), so it is what identifies the form.
    return text.indexOf('<span style="color:') >= 0;
}

// Bumped whenever provideHover's markdown handling changes, so the log proves
// WHICH build of this file answered. A missing/changed marker means VS Code is
// running an older copy (a stale extension host, or a different install).
const HOVER_IMPL_VERSION = 'v8-diagnostic-owns-messages';

function provideHover(doc, pos) {
    logLine('provideHover ' + HOVER_IMPL_VERSION + ' @ ' + pos.line + ':' + pos.character);
    return client.request('textDocument/hover', positionParams(doc, pos)).then((result) => {
        logLine('hover result: ' + JSON.stringify(result));
        if (!result || !result.contents) return null;
        const contents = typeof result.contents === 'string' ? [result.contents] :
            Array.isArray(result.contents) ? result.contents :
            (result.contents.value !== undefined ? [result.contents.value] : []);
        const body = contents.join('\n\n');
        const html = isHtmlHover(body);

        // supportHtml is a PROPERTY, not the constructor's second argument.
        // `new MarkdownString(value, supportThemeIcons)` - the second parameter
        // controls codicons ($(pass)), so passing it here left supportHtml
        // false and every tag escaped: the popup showed the text but no colour.
        //
        // Only `color` / `background-color` survive the sanitizer (6-digit hex);
        // `class` and other CSS properties are removed by design
        // (microsoft/vscode#121497). The server therefore emits only `color`.
        //
        // isTrusted is NOT needed. An earlier attempt set it to false and saw no
        // colour, but that build also had a semicolon-less `color`, a wrapping
        // div and a raw carriage return - the trust flag was never the cause.
        // With the markup valid, supportHtml alone renders the colours, so the
        // hover content stays untrusted.
        const md = new vscode.MarkdownString(body);
        if (html) {
            // supportHtml alone: the sanitizer keeps `color` / `background-color`
            // without the markdown being trusted.
            md.supportHtml = true;
        }
        logLine('hover markdown: supportHtml=' + md.supportHtml +
            ' isTrusted=' + md.isTrusted + ' html=' + html);
        const range = result.range ? new vscode.Range(
            result.range.start.line, result.range.start.character,
            result.range.end.line, result.range.end.character) : undefined;
        return new vscode.Hover(md, range);
    });
}

function provideDefinition(doc, pos) {
    logLine('provideDefinition @ ' + pos.line + ':' + pos.character);
    return client.request('textDocument/definition', positionParams(doc, pos)).then((result) => {
        logLine('definition result: ' + JSON.stringify(result));
        if (!result) return [];
        return toLocations(result);
    });
}

function provideReferences(doc, pos, opts) {
    logLine('provideReferences @ ' + pos.line + ':' + pos.character);
    return client.request('textDocument/references', positionParams(doc, pos, { context: { includeDeclaration: opts.includeDeclaration } })).then((result) => {
        logLine('references result count: ' + (Array.isArray(result) ? result.length : 'null'));
        if (!result) return [];
        return toLocations(result);
    });
}

function provideDocumentSymbols(doc) {
    logLine('provideDocumentSymbols');
    // documentSymbol takes only the textDocument (no position). Using
    // positionParams() here would dereference an undefined position and throw
    // "Cannot read properties of undefined (reading 'line')".
    return client.request('textDocument/documentSymbol', {
        textDocument: { uri: doc.uri.toString() },
    }).then((result) => {
        logLine('documentSymbol result count: ' + (result ? result.length : 'null'));
        if (!result) return [];
        return result.map(toSymbol).filter((s) => s);
    });
}

// CompletionItemKind values used by the server
const completionKinds = {
    3: vscode.CompletionItemKind.Function,
    6: vscode.CompletionItemKind.Variable,
    9: vscode.CompletionItemKind.Module,
    14: vscode.CompletionItemKind.Keyword,
};

function provideCompletion(doc, pos) {
    logLine('provideCompletion @ ' + pos.line + ':' + pos.character);
    return client.request('textDocument/completion', positionParams(doc, pos)).then((result) => {
        if (!result || !result.items) return [];
        logLine('completion result count: ' + result.items.length);
        return result.items.map((item) => {
            const ci = new vscode.CompletionItem(
                item.label,
                completionKinds[item.kind] !== undefined ? completionKinds[item.kind] : vscode.CompletionItemKind.Text
            );
            if (item.detail) ci.detail = item.detail;
            // The server may return a snippet body (e.g. "begin ... end") so that
            // block keywords expand like the desktop editor's autocomplete.
            if (item.insertText) {
                if (item.insertTextFormat === 2) {
                    ci.insertText = new vscode.SnippetString(item.insertText);
                } else {
                    ci.insertText = item.insertText;
                }
            }
            return ci;
        });
    });
}

function toLocations(items) {
    const list = Array.isArray(items) ? items : [items];
    return list.map((loc) => {
        if (!loc || !loc.range) return null;
        const range = new vscode.Range(
            loc.range.start.line, loc.range.start.character,
            loc.range.end.line, loc.range.end.character
        );
        return new vscode.Location(vscode.Uri.parse(loc.uri), range);
    }).filter((l) => l);
}

// semantic tokens: build a vscode.SemanticTokens from the server response.
//
// The token type order is defined once, on the C# side
// (LspHandler.Theme.cs -> SemanticTokenTypes); this array is only a
// placeholder for the window before initialize has answered.
//
// It must nevertheless match the server EXACTLY, because VS Code fixes the
// legend when registerDocumentSemanticTokensProvider is called (which happens
// during activate, before the handshake) and interprets every returned token
// index with that legend forever. Adopting the server legend afterwards only
// changes how this side BUILDS the stream, so any difference shifts every
// later token type by one:
//
//   - this array was missing 'reference' (the generic fallback token the
//     lightweight scanner emits), so server index 12 ('reference') was read as
//     'annotation' and painted lime, and index 13 ('annotation') fell outside
//     the registered legend and lost its colour entirely.
//
// SystemVerilogLanguageServer.Tests/ExtensionLegendTests.cs parses this literal
// and fails when it drifts from the server's SemanticTokenTypes.
// 'inactive' is the parser's ColorType.Inactivated: a building block that is not
// the one the document is currently shown as (an instance click greys the other
// modules of the same file). It must stay LAST - this array is indexed by the
// server's TokenTypes enum value, so inserting it anywhere else shifts every
// later index by one and the tokens are decoded as the wrong type.
let tokenTypesByIndex = ['keyword', 'comment', 'string', 'number', 'macro',
    'function', 'type', 'variable', 'property', 'parameter', 'register', 'identifier',
    'reference', 'annotation', 'inactive'];

// Disposables of the currently registered semantic-token providers. They are
// replaced (not just pushed onto context.subscriptions) when the server's
// legend arrives: VS Code fixes the legend at registration time, so a provider
// registered with a placeholder legend would keep mis-indexing the tokens.
let semanticTokensDisposables = [];

// The emitter behind `onDidChangeSemanticTokens`, shared by every language's
// provider (there is one editor per document, so one event reaches them all).
//
// <b>Why this exists.</b> A provider is only asked for tokens when VS Code
// thinks they may have changed: the text changed, or the provider fired this
// event. `rtl/reparse` re-parses the SAME text with a different building block
// selected - the colour table changes while the text does not - so the server
// pushes `semanticTokens/refresh` and the client fires this. The command
// `editor.action.refreshSemanticTokens` used to be called here; it does not
// exist in current VS Code builds ("command not found", thrown as an unhandled
// rejection), so nothing was ever re-requested and the FIRST click's table
// stayed on screen: module A kept its colours and B / C stayed grey.
let semanticTokensChangedEmitter = null;

/** Creates the emitter on first use (it needs the `vscode` module). */
function getSemanticTokensChangedEmitter() {
    if (!semanticTokensChangedEmitter) {
        semanticTokensChangedEmitter = new vscode.EventEmitter();
    }
    return semanticTokensChangedEmitter;
}

/**
 * Tells VS Code to ask every registered provider again.
 *
 * <p>
 * This is the only supported way for a provider to invalidate its own tokens.
 * It must be used instead of a command: the command that looks right
 * (`editor.action.refreshSemanticTokens`) is not registered in current VS Code
 * builds, and calling it produced an unhandled rejection on every instance
 * click.
 * </p>
 */
function notifySemanticTokensChanged() {
    try {
        getSemanticTokensChangedEmitter().fire();
    } catch (e) {
        logLine('semantic tokens change event ERROR: ' + (e && e.message));
    }
}

/**
 * Registers the semantic-token providers with the current legend.
 *
 * Split out of activateCore because it runs twice: once with the placeholder
 * legend during activate, and again from the initialize handler once the
 * server's authoritative legend is known.
 */
function registerSemanticTokensProvider(context) {
    for (const d of semanticTokensDisposables) {
        try { d.dispose(); } catch (e) { /* already disposed */ }
    }
    semanticTokensDisposables = [];
    const legend = new vscode.SemanticTokensLegend(tokenTypesByIndex.slice(), []);
    for (const language of ['systemverilog', 'verilog']) {
        semanticTokensDisposables.push(
            vscode.languages.registerDocumentSemanticTokensProvider(
                { scheme: 'file', language },
                {
                    provideDocumentSemanticTokens: (doc) => withClient(() => provideDocumentSemanticTokens(doc)),
                    // VS Code asks again when this fires. It is the provider's
                    // own "my answer changed although the text did not" signal,
                    // and the only supported way to invalidate the tokens (the
                    // `editor.action.refreshSemanticTokens` command does not
                    // exist in current builds - see notifySemanticTokensChanged).
                    onDidChangeSemanticTokens: getSemanticTokensChangedEmitter().event,
                },
                legend
            )
        );
    }
    if (context) {
        for (const d of semanticTokensDisposables) context.subscriptions.push(d);
    }
}

/**
 * Re-registers the semantic-token providers after the server legend has been
 * adopted, so the legend VS Code uses matches the one the tokens are encoded
 * with. A no-op until activate has run.
 */
function reregisterSemanticTokensProvider() {
    try {
        registerSemanticTokensProvider(getContext());
        logLine('semantic tokens provider re-registered with the server legend (' +
            tokenTypesByIndex.length + ' token types)');
    } catch (e) {
        logLine('semantic tokens re-registration ERROR: ' + (e && e.message));
    }
}

function provideDocumentSemanticTokens(doc) {
    logLine('provideDocumentSemanticTokens called: ' + doc.uri.toString());
    if (!client) {
        logLine('semanticTokens: client is null');
        return new vscode.SemanticTokens(new Uint32Array(0));
    }
    return client.request('textDocument/semanticTokens/full', { textDocument: { uri: doc.uri.toString() } }).then((result) => {
        logLine('semanticTokens raw result: ' + JSON.stringify(result).substring(0, 200));
        const builder = new vscode.SemanticTokensBuilder(
            new vscode.SemanticTokensLegend(tokenTypesByIndex, []));
        let count = 0;
        if (result && Array.isArray(result.data)) {
            const d = result.data;
            let line = 0, char = 0;
            for (let i = 0; i + 4 < d.length; i += 5) {
                line += d[i];
                if (d[i] > 0) char = d[i + 1]; else char += d[i + 1];
                const length = d[i + 2];
                const type = tokenTypesByIndex[d[i + 3]] || 'identifier';
                const range = new vscode.Range(line, char, line, char + length);
                builder.push(range, type, []);
                count++;
            }
        }
        logLine('semanticTokens: ' + count + ' tokens');
        return builder.build();
    }, (err) => {
        logLine('semanticTokens request ERROR: ' + (err && err.message));
        return new vscode.SemanticTokens(new Uint32Array(0));
    });
}

// DocumentSymbol -> vscode.DocumentSymbol (recursive, SymbolKind passthrough numeric)
function toSymbol(sym) {
    if (!sym || !sym.range || !sym.selectionRange) return null;
    const range = new vscode.Range(
        sym.range.start.line, sym.range.start.character,
        sym.range.end.line, sym.range.end.character
    );
    const sel = new vscode.Range(
        sym.selectionRange.start.line, sym.selectionRange.start.character,
        sym.selectionRange.end.line, sym.selectionRange.end.character
    );
    const vs = new vscode.DocumentSymbol(sym.name || '', sym.detail || '',
        sym.kind !== undefined ? sym.kind : vscode.SymbolKind.Struct,
        range, sel);
    if (sym.children && sym.children.length) {
        vs.children = sym.children.map(toSymbol).filter((s) => s);
    }
    return vs;
}

// ---- standard LSP features wired but not implemented yet ----
// Each provider forwards to the server and maps the (currently empty) result
// into the vscode type. The C# side returns empty collections until the real
// implementation lands, so these are pure plumbing: no logic lives here.

/**
 * The request's `options`, taken from the editor's own settings.
 *
 * These used to be the literals `{ tabSize: 4, insertSpaces: true }`, which is
 * not what the editor does: `editor.insertSpaces` / `editor.tabSize` decide it,
 * and a document may override them. Sending a literal meant a user who indents
 * with spaces got tabs back from every format, so the server's answer could not
 * be accepted without reformatting the file again by hand.
 */
function formattingOptions(doc) {
    const options = doc && doc.options ? doc.options : {};
    return {
        tabSize: typeof options.tabSize === 'number' ? options.tabSize : 4,
        insertSpaces: options.insertSpaces === true,
    };
}

function provideFormatting(doc) {
    return client.request('textDocument/formatting', {
        textDocument: { uri: doc.uri.toString() },
        options: formattingOptions(doc),
    }).then((result) => toTextEdits(result));
}

function provideRangeFormatting(doc, range) {
    return client.request('textDocument/rangeFormatting', {
        textDocument: { uri: doc.uri.toString() },
        range: toLspRange(range),
        options: formattingOptions(doc),
    }).then((result) => toTextEdits(result));
}

function provideRename(doc, pos, newName) {
    return client.request('textDocument/rename', positionParams(doc, pos, { newName }))
        .then((result) => toWorkspaceEdit(result));
}

function providePrepareRename(doc, pos) {
    return client.request('textDocument/prepareRename', positionParams(doc, pos))
        .then((result) => {
            if (!result || !result.range) return null;
            return { range: toRange(result.range), placeholder: result.placeholder };
        });
}

function provideCodeActions(doc, range, context) {
    return client.request('textDocument/codeAction', {
        textDocument: { uri: doc.uri.toString() },
        range: toLspRange(range),
        context: {
            diagnostics: (context.diagnostics || []).map((d) => ({
                range: toLspRange(d.range),
                message: d.message,
                severity: d.severity,
                code: d.code,
            })),
        },
    }).then((result) => (result || []).map(toCodeAction).filter((a) => a));
}

function provideCodeLenses(doc) {
    return client.request('textDocument/codeLens', {
        textDocument: { uri: doc.uri.toString() },
    }).then((result) => (result || []).map(toCodeLens).filter((l) => l));
}

function provideInlayHints(doc, range) {
    return client.request('textDocument/inlayHint', {
        textDocument: { uri: doc.uri.toString() },
        range: toLspRange(range),
    }).then((result) => (result || []).map(toInlayHint).filter((h) => h));
}

function provideDeclaration(doc, pos) {
    return client.request('textDocument/declaration', positionParams(doc, pos))
        .then((result) => toLocations(result));
}

function provideTypeDefinition(doc, pos) {
    return client.request('textDocument/typeDefinition', positionParams(doc, pos))
        .then((result) => toLocations(result));
}

function provideImplementation(doc, pos) {
    return client.request('textDocument/implementation', positionParams(doc, pos))
        .then((result) => toLocations(result));
}

function provideDocumentHighlights(doc, pos) {
    return client.request('textDocument/documentHighlight', positionParams(doc, pos))
        .then((result) => (result || []).map((h) => {
            if (!h || !h.range) return null;
            return new vscode.DocumentHighlight(toRange(h.range), h.kind);
        }).filter((h) => h));
}

function provideFoldingRanges(doc) {
    return client.request('textDocument/foldingRange', {
        textDocument: { uri: doc.uri.toString() },
    }).then((result) => (result || []).map((r) => {
        if (!r) return null;
        return new vscode.FoldingRange(r.startLine, r.endLine, r.kind);
    }).filter((r) => r));
}

function provideSelectionRanges(doc, positions) {
    return client.request('textDocument/selectionRange', {
        textDocument: { uri: doc.uri.toString() },
        positions: positions.map((p) => ({ line: p.line, character: p.character })),
    }).then((result) => (result || []).map(toSelectionRange).filter((r) => r));
}

function provideDocumentLinks(doc) {
    return client.request('textDocument/documentLink', {
        textDocument: { uri: doc.uri.toString() },
    }).then((result) => (result || []).map((l) => {
        if (!l || !l.range) return null;
        return new vscode.DocumentLink(toRange(l.range), l.target ? vscode.Uri.parse(l.target) : undefined);
    }).filter((l) => l));
}

function provideWorkspaceSymbols(query) {
    return client.request('workspace/symbol', { query: query || '' })
        .then((result) => (result || []).map((s) => {
            if (!s || !s.location) return null;
            return new vscode.SymbolInformation(
                s.name, s.kind,
                s.location.range ? toRange(s.location.range) : undefined,
                vscode.Uri.parse(s.location.uri));
        }).filter((s) => s));
}

// ---- LSP <-> vscode conversion helpers (pure mapping, no logic) ----

function toRange(r) {
    return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

function toLspRange(r) {
    return {
        start: { line: r.start.line, character: r.start.character },
        end: { line: r.end.line, character: r.end.character },
    };
}

function toTextEdits(result) {
    return (result || []).map((e) => {
        if (!e || !e.range) return null;
        return new vscode.TextEdit(toRange(e.range), e.newText);
    }).filter((e) => e);
}

function toWorkspaceEdit(result) {
    if (!result || !result.changes) return null;
    const edit = new vscode.WorkspaceEdit();
    for (const uri of Object.keys(result.changes)) {
        for (const e of result.changes[uri] || []) {
            if (e && e.range) edit.replace(vscode.Uri.parse(uri), toRange(e.range), e.newText);
        }
    }
    return edit;
}

function toCodeAction(a) {
    if (!a) return null;
    const action = new vscode.CodeAction(a.title, a.kind);
    if (a.edit) action.edit = toWorkspaceEdit(a.edit);
    return action;
}

function toCodeLens(l) {
    if (!l || !l.range) return null;
    const lens = new vscode.CodeLens(toRange(l.range));
    if (l.command) {
        lens.command = {
            title: l.command.title,
            command: l.command.command,
            arguments: l.command.arguments,
        };
    }
    return lens;
}

/** True for the documents this extension serves. */
function isSignatureHelpDocument(doc) {
    return !!doc && (doc.languageId === 'systemverilog' || doc.languageId === 'verilog');
}

/**
 * True when a published diagnostic covers <code>pos</code>.
 *
 * <p>Used to decide whether to ask for the hover popup after a caret move. The
 * diagnostics are the ones the server published for this document, so this only
 * answers "is there something to explain here"; <em>what</em> the popup says
 * still comes from the server's hover (which carries the parser's messages at
 * the position).</p>
 */
function hasDiagnosticAt(doc, pos) {
    const collection = getDiagnosticCollection();
    const diagnostics = collection.get(doc.uri);
    if (!diagnostics) return false;
    for (const diagnostic of diagnostics) {
        // A parse message often has a zero-length range, so `contains` alone
        // misses the caret sitting exactly on it.
        if (diagnostic.range.contains(pos)) return true;
        if (diagnostic.range.start.isEqual(pos)) return true;
        if (diagnostic.range.end.isEqual(pos)) return true;
    }
    return false;
}

/**
 * How long the caret must stay put before the diagnostic hover is requested.
 *
 * <p><b>Why a delay and not an immediate request.</b> VS Code CLOSES the hover
 * widget when the cursor selection changes, so asking on every move means
 * "close, reopen, close, reopen": the popup blinks with every arrow key. Waiting
 * for the caret to rest turns a burst of moves into ONE request, so the popup
 * appears once and stays.</p>
 *
 * <p>It also keeps typing quiet: while keys arrive faster than this delay the
 * timer is reset, so the popup does not pop up mid-edit.</p>
 */
const DIAGNOSTIC_HOVER_DELAY_MS = 350;

/** Pending diagnostic-hover request, or null. */
let diagnosticHoverTimer = null;

/** Drops a pending diagnostic-hover request (the caret moved again). */
function cancelDiagnosticHover() {
    if (diagnosticHoverTimer) {
        clearTimeout(diagnosticHoverTimer);
        diagnosticHoverTimer = null;
    }
}

/**
 * True when the caret is somewhere the server may have something to explain:
 * a published diagnostic, or an argument list (where the parser records the
 * port / parameter hint).
 *
 * <p>This decides only whether to ASK; what the popup says still comes from the
 * server's hover, which answers null when there is nothing. Keeping the check
 * cheap is the point - it is not a second implementation of the argument rules.
 * The argument-list part matters because the hint moved into the hover: without
 * it, a caret move inside parentheses would never ask, and the port description
 * would only appear when a trigger character was typed.</p>
 */
function wantsHoverAt(editor) {
    if (hasDiagnosticAt(editor.document, editor.selection.active)) return true;
    return isInsideArgumentList(editor);
}

/**
 * Requests the hover popup once the caret has rested somewhere interesting.
 *
 * <p>Replaces asking on every caret move. Everything is re-checked when the
 * timer fires: the user may have moved on, typed, or switched editors in the
 * meantime.</p>
 */
function scheduleDiagnosticHover(editor) {
    cancelDiagnosticHover();
    if (!editor || !editor.selection || !editor.selection.isEmpty) return;
    if (!wantsHoverAt(editor)) return;

    const uri = editor.document.uri.toString();
    diagnosticHoverTimer = setTimeout(() => {
        diagnosticHoverTimer = null;
        const active = vscode.window.activeTextEditor;
        if (!active || active.document.uri.toString() !== uri) return;
        if (!active.selection || !active.selection.isEmpty) return;
        if (!wantsHoverAt(active)) return;
        // VS Code's own command, so the popup looks and dismisses exactly like
        // the mouse-over one; the content still comes from the server.
        Promise.resolve(
            vscode.commands.executeCommand('editor.action.showHover')
        ).catch(() => { /* no editor / command unavailable: ignore */ });
    }, DIAGNOSTIC_HOVER_DELAY_MS);
}

/**
 * True when the caret sits inside a call's argument list on the current line.
 *
 * <p>Decides only whether to RE-REQUEST signature help after a caret move; the
 * server still decides what (if anything) to show, so a false positive costs one
 * request that returns null and a false negative just leaves the old behaviour
 * (no popup until '(' or ',' is typed). It is therefore a cheap text check, not
 * a second implementation of the argument rules.</p>
 *
 * <p>The scan stops at the start of the line: an opening parenthesis on an
 * earlier line is not recognised, which matches what the server can resolve
 * (its partial parse reads the caret's line).</p>
 */
function isInsideArgumentList(editor) {
    const doc = editor.document;
    const pos = editor.selection.active;
    const lineText = doc.lineAt(pos.line).text;
    const caret = Math.min(pos.character, lineText.length);

    let depth = 0;
    for (let i = caret - 1; i >= 0; i--) {
        const c = lineText[i];
        if (c === ')' || c === ']' || c === '}') { depth++; continue; }
        if (c === '(') {
            if (depth === 0) return true;
            depth--;
            continue;
        }
        if (c === '[' || c === '{') {
            if (depth > 0) depth--;
            continue;
        }
    }
    return false;
}

function toInlayHint(h) {
    if (!h || !h.position) return null;
    const hint = new vscode.InlayHint(
        new vscode.Position(h.position.line, h.position.character), h.label);
    if (h.kind !== undefined && h.kind !== null) hint.kind = h.kind;
    return hint;
}

function toSelectionRange(r) {
    if (!r || !r.range) return null;
    const range = toRange(r.range);
    const parent = r.parent ? toSelectionRange(r.parent) : undefined;
    return new vscode.SelectionRange(range, parent);
}

// activate() can run more than once in the same extension host process (a
// "Reload Window" re-activates without restarting the process). Registering the
// providers / commands / listeners a second time would duplicate every event
// handler, so the body runs once and later calls only refresh the context.
let activated = false;
function activate(context) {
    context_ = context;
    initLog(context);
    installCrashHandlers();
    logLine('extension activated');
    logLine('log file: ' + (logFilePath || '<unavailable>'));
    logLine('crash log: ' + (getCrashLogPath() || '<unavailable>'));
    logLine('workspaceFolders: ' + JSON.stringify(workspaceFolderParams()));
    logLine('rootUri: ' + workspaceRootUri());

    if (activated) {
        logLine('activate called again in the same host; providers already registered');
        return;
    }
    activated = true;

    // Everything below registers providers / commands. A throw here disables
    // the whole extension (VS Code reports it once and stops activating), so
    // record it in the crash log before re-throwing: without this the failure
    // left no trace anywhere.
    try {
        activateCore(context);
    } catch (err) {
        const file = crashLog('activate', err);
        try {
            const shown = vscode.window.showErrorMessage(
                'SystemVerilog LSP failed to activate: ' + (err && err.message) +
                (file ? ' (see ' + file + ')' : ''));
            if (shown && typeof shown.catch === 'function') shown.catch(() => { /* host closing */ });
        } catch (e) { /* ignore */ }
        throw err;
    }
}

/** Registers the providers, views and commands (the body of activate). */
function activateCore(context) {

    // Let the user open the log without hunting through the Output dropdown.
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.showLog', () => showLog())
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.showLogFilePath', async () => {
            if (!logFilePath) {
                vscode.window.showWarningMessage('SystemVerilog LSP: log file unavailable');
                return;
            }
            await vscode.env.clipboard.writeText(logFilePath);
            vscode.window.showInformationMessage('Log file path copied: ' + logFilePath);
        })
    );

    // The SERVER's live log (parses, hierarchy walks, timings) in its own
    // channel.
    //
    // `start()` creates the channel NOW, not on first append: VS Code only lists
    // an output channel in the Output dropdown once it exists, so a lazily
    // created one is invisible until the command is run - which reads as "the
    // feature is missing". The push itself is turned on later, from the
    // initialize handler (`onClientReady`), so activation does not force a
    // session into existence.
    if (parseLogViewModule) {
        parseLogViewRef = parseLogViewModule.createParseLogView(context, () => ensureClient(), logLine);
        parseLogViewRef.start();
        context.subscriptions.push(
            vscode.commands.registerCommand('systemverilogLsp.showParseLog', () => {
                if (parseLogViewRef) parseLogViewRef.show();
            })
        );
        // The setting is the on/off switch for the PUSH: with it off the server
        // collects nothing, so a user who does not want the buffer gets it back.
        context.subscriptions.push(
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (!e || !e.affectsConfiguration('systemverilogLsp.parseLog')) return;
                if (!parseLogViewRef) return;
                if (parseLogViewRef.isEnabled()) {
                    parseLogViewRef.show();
                } else {
                    parseLogViewRef.hide();
                }
            })
        );
    } else {
        crashLog('require(./parseLogView)', parseLogViewLoadError);
    }

    // RTL Hierarchy tree view (NavigatePanel equivalent). The standard File
    // Explorer cannot be extended with instance children, so the hierarchy is
    // rendered in a Custom Tree View inside the Explorer container.
    if (!registerHierarchy) {
        crashLog('require(./hierarchy)', hierarchyLoadError);
        throw new Error('hierarchy module failed to load: ' +
            (hierarchyLoadError && hierarchyLoadError.message));
    }
    const hierarchyProvider = registerHierarchy(
        context, () => ensureClient(), logLine, showLog, isMinimalFileOpen);
    hierarchyProviderRef = hierarchyProvider;

    // Message view (RtlEditor2's MessageView equivalent) in the Auxiliary Bar,
    // i.e. a pane on the right-hand side of the editor. It renders the
    // diagnostics the server already publishes, so it needs no extra protocol.
    //
    // The module is optional: if it failed to load (see the guarded require at
    // the top of this file) the rest of the extension must still activate.
    if (registerMessageView) {
        try {
            messageViewProviderRef = registerMessageView(context, ensureClient, logLine);
        } catch (err) {
            crashLog('registerMessageView', err);
            logLine('Message view disabled: ' + (err && err.message));
        }
    } else {
        crashLog('require(./messageView)', messageViewLoadError);
        logLine('Message view disabled: ' + (messageViewLoadError && messageViewLoadError.message));
    }
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument(async (doc) => {
            const lang = doc && doc.languageId;
            if (lang !== 'systemverilog' && lang !== 'verilog') return;
            // The server re-parses on didSave and then pushes
            // rtl/hierarchyInvalidated (see HandleDidSave), which is what makes
            // the tree redraw. `send` is fire-and-forget, so redrawing here as
            // well ran the tree fetch BEFORE the re-parse had happened - the
            // client then rebuilt the hierarchy from the previous parse result
            // and, for an instantiation that only resolves once the file is
            // parsed again (`// @project`), the child node disappeared until the
            // next redraw. The server's push is the ordering guarantee, so the
            // client deliberately does not redraw on its own here.
            try {
                const c = await ensureClient();
                if (c) {
                    c.send('textDocument/didSave', {
                        textDocument: { uri: doc.uri.toString() },
                        text: doc.getText(),
                    });
                }
            } catch (e) {
                logLine('didSave send ERROR: ' + (e && e.message));
                // The notification never reached the server, so no push will
                // follow: redraw once so the tree is not left stale.
                hierarchyProvider.refreshTree();
            }
        })
    );

    // A folder added to / removed from the window changes the workspace tree.
    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders((e) => {
            if (!client) return;
            client.send('workspace/didChangeWorkspaceFolders', {
                event: {
                    added: (e.added || []).map((f) => ({ uri: f.uri.toString(), name: f.name })),
                    removed: (e.removed || []).map((f) => ({ uri: f.uri.toString(), name: f.name })),
                },
            });
            hierarchyProvider.refresh();
        })
    );

    // Files created / deleted / renamed on disk (outside the editor) change the
    // workspace tree, so re-scan the workspace roots when a .sv/.svh/.v/.vh is
    // added or removed.
    const sourceWatcher = vscode.workspace.createFileSystemWatcher(
        '**/*.{sv,svh,v,vh}'
    );
    context.subscriptions.push(sourceWatcher);
    // Forward disk changes to the server as workspace/didChangeWatchedFiles so
    // it can keep its file table in sync (the handler is a no-op for now; the
    // hierarchy view still picks changes up through its explicit rescan).
    const sendWatchedFiles = (uris, type) => {
        if (!client) return;
        client.send('workspace/didChangeWatchedFiles', {
            changes: (uris || []).map((u) => ({
                uri: (u && u.toString) ? u.toString() : String(u),
                type,
            })),
        });
    };
    context.subscriptions.push(
        sourceWatcher.onDidCreate((uri) => { sendWatchedFiles([uri], 1); hierarchyProvider.refresh(); })
    );
    context.subscriptions.push(
        sourceWatcher.onDidChange((uri) => { sendWatchedFiles([uri], 2); })
    );
    context.subscriptions.push(
        sourceWatcher.onDidDelete((uri) => { sendWatchedFiles([uri], 3); hierarchyProvider.refresh(); })
    );
    context.subscriptions.push(
        vscode.workspace.onDidRenameFiles((e) => {
            const deleted = (e.files || []).map((f) => f.oldUri);
            const created = (e.files || []).map((f) => f.newUri);
            sendWatchedFiles(deleted, 3);
            sendWatchedFiles(created, 1);
            hierarchyProvider.refresh();
        })
    );

    // configurationDefaults does not reliably apply to already-open
    // workspaces; force-enable semantic highlighting programmatically
    // (only when the current value is the default 'configuredByTheme').
    const editorConfig = vscode.workspace.getConfiguration('editor');
    const current = editorConfig.inspect('semanticHighlighting.enabled');
    if (current.globalValue === undefined && current.workspaceValue === undefined) {
        editorConfig.update('semanticHighlighting.enabled', true, vscode.ConfigurationTarget.Global)
            .then(() => logLine('semanticHighlighting.enabled set to true (user settings)'));
    }

    // configurationDefaults does not reliably apply semanticTokenColorCustomizations;
    // write the palette into user settings when absent.
    //
    // The palette itself comes from the server (rtl/theme), which derives it
    // from the plugin's CodeDrawStyle: the editor and the extension then share
    // one source of truth instead of the extension keeping its own copy.
    const existingColors = editorConfig.inspect('semanticTokenColorCustomizations');
    // Values this extension wrote in the past and that are now known to be
    // wrong. They must be replaced, otherwise the stale palette sticks in the
    // user's settings forever:
    //   #D4D4D4 - identifier mapped to ColorType.Normal, which made the module
    //             name / instance name / port labels grey although the editor
    //             colours them teal. The palette written by such a build also
    //             has no "reference" rule, so that check below catches it too.
    const staleIdentifierColors = ['#D4D4D4'];
    const existingIdentifier = existingColors.globalValue &&
        existingColors.globalValue.rules && existingColors.globalValue.rules.identifier;
    const prevDefault = typeof existingIdentifier === 'string' &&
        staleIdentifierColors.indexOf(existingIdentifier.toUpperCase()) >= 0;
    if (prevDefault) {
        logLine('replacing a stale semanticTokenColorCustomizations palette (identifier ' +
            existingIdentifier + ')');
    }
    // The palette written by older builds has no rule for the "annotation"
    // token type (comment annotations inside a comment: `// @sync:clk`,
    // `// @clock`, `// @scope ...`). Without it VS Code draws them with the
    // "comment" colour, so they are indistinguishable from the comment text.
    // Detecting the missing rule and rewriting the palette upgrades those
    // settings automatically.
    const existingRules = (existingColors.globalValue && existingColors.globalValue.rules) ||
        (existingColors.workspaceValue && existingColors.workspaceValue.rules) || null;
    const missingAnnotationRule = existingRules !== null && existingRules.annotation === undefined;
    if (missingAnnotationRule) {
        logLine('semanticTokenColorCustomizations has no "annotation" rule; rewriting the palette');
    }
    // Same reasoning for the "reference" token type: builds before it existed
    // mapped every unclassified word onto "identifier", which is now the teal
    // declaration colour. A palette without the rule would paint those words
    // teal, so it is rewritten.
    const missingReferenceRule = existingRules !== null && existingRules.reference === undefined;
    if (missingReferenceRule) {
        logLine('semanticTokenColorCustomizations has no "reference" rule; rewriting the palette');
    }
    // Same again for "inactive": builds before it existed have no rule for the
    // greyed-out blocks, so an instance click greyed NOTHING (the token had no
    // colour and fell back to the theme, which is the reported "invalid colour
    // never shows"). The palette is rewritten so existing users pick it up
    // without editing their settings.
    const missingInactiveRule = existingRules !== null && existingRules.inactive === undefined;
    if (missingInactiveRule) {
        logLine('semanticTokenColorCustomizations has no "inactive" rule; rewriting the palette');
    }
    if (!existingColors.globalValue && !existingColors.workspaceValue
        || prevDefault || missingAnnotationRule || missingReferenceRule || missingInactiveRule) {
        withClient(async () => {
            const theme = await client.request('rtl/theme', {});
            if (!theme || !theme.rules) {
                logLine('rtl/theme returned no rules; leaving colours untouched');
                return;
            }
            await editorConfig.update(
                'semanticTokenColorCustomizations',
                { rules: theme.rules },
                vscode.ConfigurationTarget.Global);
            logLine('semanticTokenColorCustomizations written from rtl/theme (user settings)');
        });
    }
    context.subscriptions.push(
        vscode.languages.registerHoverProvider(
            [{ scheme: 'file', language: 'systemverilog' }, { scheme: 'file', language: 'verilog' }],
            { provideHover: (doc, pos) => withClient(() => provideHover(doc, pos)) }
        )
    );
    context.subscriptions.push(
        vscode.languages.registerDefinitionProvider(
            [{ scheme: 'file', language: 'systemverilog' }, { scheme: 'file', language: 'verilog' }],
            { provideDefinition: (doc, pos) => withClient(() => provideDefinition(doc, pos)) }
        )
    );
    context.subscriptions.push(
        vscode.languages.registerDocumentSymbolProvider(
            [{ scheme: 'file', language: 'systemverilog' }, { scheme: 'file', language: 'verilog' }],
            { provideDocumentSymbols: (doc) => withClient(() => provideDocumentSymbols(doc)) }
        )
    );
    context.subscriptions.push(
        vscode.languages.registerReferenceProvider(
            [{ scheme: 'file', language: 'systemverilog' }, { scheme: 'file', language: 'verilog' }],
            { provideReferences: (doc, pos, opts) => withClient(() => provideReferences(doc, pos, opts)) }
        )
    );
    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            [{ scheme: 'file', language: 'systemverilog' }, { scheme: 'file', language: 'verilog' }],
            { provideCompletionItems: (doc, pos) => withClient(() => provideCompletion(doc, pos)) },
            '.', '`', '$'
        )
    );
    // ---- standard LSP features wired but not implemented yet ----
    // The server advertises these capabilities and returns empty results until
    // the C# implementation lands, so registering the providers now makes the
    // round-trip work end to end without any logic on this side.
    const svDocSelector = [
        { scheme: 'file', language: 'systemverilog' },
        { scheme: 'file', language: 'verilog' },
    ];
    context.subscriptions.push(
        vscode.languages.registerDocumentFormattingEditProvider(
            svDocSelector,
            { provideDocumentFormattingEdits: (doc) => withClient(() => provideFormatting(doc)) })
    );
    context.subscriptions.push(
        vscode.languages.registerDocumentRangeFormattingEditProvider(
            svDocSelector,
            { provideDocumentRangeFormattingEdits: (doc, range) => withClient(() => provideRangeFormatting(doc, range)) })
    );
    context.subscriptions.push(
        vscode.languages.registerRenameProvider(
            svDocSelector,
            {
                provideRenameEdits: (doc, pos, newName) => withClient(() => provideRename(doc, pos, newName)),
                prepareRename: (doc, pos) => withClient(() => providePrepareRename(doc, pos)),
            })
    );
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(
            svDocSelector,
            { provideCodeActions: (doc, range, ctx) => withClient(() => provideCodeActions(doc, range, ctx)) })
    );
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
            svDocSelector,
            { provideCodeLenses: (doc) => withClient(() => provideCodeLenses(doc)) })
    );
    // NO signatureHelpProvider: the argument hint ("input [7:0] DATA_I") is
    // part of the HOVER now.
    //
    // The standard signature help popup cannot be coloured - its
    // SignatureInformation.label is plain text - while the parser hands the
    // hint over as palette runs. The server therefore puts the same hint in the
    // hover, which is rendered from inline HTML and keeps the colours. That also
    // leaves one popup instead of two competing for the same screen area.
    //
    // A caret move asks for the hover when the server has something to say
    // about the position - a diagnostic, or an argument hint. `editor.action.
    // showHover` is VS Code's own command, so the popup looks and dismisses
    // exactly like the mouse-over one; the content still comes from the server.
    // It is DEBOUNCED, because an immediate request per move made the popup
    // blink (see scheduleDiagnosticHover).
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection((event) => {
            const editor = event.textEditor;
            if (!editor || !isSignatureHelpDocument(editor.document)) return;
            // Only a collapsed caret is interesting; a selection drag must not
            // pop the widgets up.
            if (!event.selections || event.selections.length !== 1) return;
            if (!event.selections[0].isEmpty) return;

            // NOT an immediate showHover: VS Code closes the widget when the
            // cursor selection changes, so asking on every move made the popup
            // blink with each arrow key. Waiting for the caret to rest turns a
            // burst of moves into one request (see scheduleDiagnosticHover).
            scheduleDiagnosticHover(editor);
        })
    );
    context.subscriptions.push(
        vscode.languages.registerInlayHintsProvider(
            svDocSelector,
            { provideInlayHints: (doc, range) => withClient(() => provideInlayHints(doc, range)) })
    );
    context.subscriptions.push(
        vscode.languages.registerDeclarationProvider(
            svDocSelector,
            { provideDeclaration: (doc, pos) => withClient(() => provideDeclaration(doc, pos)) })
    );
    context.subscriptions.push(
        vscode.languages.registerTypeDefinitionProvider(
            svDocSelector,
            { provideTypeDefinition: (doc, pos) => withClient(() => provideTypeDefinition(doc, pos)) })
    );
    context.subscriptions.push(
        vscode.languages.registerImplementationProvider(
            svDocSelector,
            { provideImplementation: (doc, pos) => withClient(() => provideImplementation(doc, pos)) })
    );
    context.subscriptions.push(
        vscode.languages.registerDocumentHighlightProvider(
            svDocSelector,
            { provideDocumentHighlights: (doc, pos) => withClient(() => provideDocumentHighlights(doc, pos)) })
    );
    context.subscriptions.push(
        vscode.languages.registerFoldingRangeProvider(
            svDocSelector,
            { provideFoldingRanges: (doc) => withClient(() => provideFoldingRanges(doc)) })
    );
    context.subscriptions.push(
        vscode.languages.registerSelectionRangeProvider(
            svDocSelector,
            { provideSelectionRanges: (doc, positions) => withClient(() => provideSelectionRanges(doc, positions)) })
    );
    context.subscriptions.push(
        vscode.languages.registerDocumentLinkProvider(
            svDocSelector,
            { provideDocumentLinks: (doc) => withClient(() => provideDocumentLinks(doc)) })
    );
    context.subscriptions.push(
        vscode.languages.registerWorkspaceSymbolProvider(
            { provideWorkspaceSymbols: (query) => withClient(() => provideWorkspaceSymbols(query)) })
    );
    logLine('standard LSP providers registered (formatting / rename / codeAction / codeLens / signatureHelp / inlayHint / declaration / typeDefinition / implementation / documentHighlight / foldingRange / selectionRange / documentLink / workspaceSymbol)');

    // Snippets: the text is produced by the server (rtl/snippet); the
    // extension only inserts it.
    registerSnippetCommands(context);

    // Tool menu: the desktop editor opens it with Shift+Space at the caret.
    // The list comes from the server (rtl/toolMenu); this side shows a
    // QuickPick and dispatches to the commands above.
    registerToolMenuCommand(context);

    // Auto-connect form: the rows come from the server (rtl/autoConnect) and
    // the chosen connections go back through rtl/autoConnectApply. The
    // extension only renders the webview and forwards the choices.
    registerAutoConnectCommand(context);

    try {
        registerSemanticTokensProvider(context);
        logLine('semantic tokens provider registered');
    } catch (e) {
        logLine('semantic tokens registration ERROR: ' + (e && e.message));
    }

    // Eagerly start the LSP session as soon as a matching document is
    // (or becomes) open, so didOpen + publishDiagnostics work without
    // requiring the user to hover first.
    const isMatchingDoc = (doc) => doc &&
        (doc.languageId === 'systemverilog' || doc.languageId === 'verilog');
    if (vscode.workspace.textDocuments.some(isMatchingDoc)) {
        ensureClient().catch((err) => logLine('ERROR: ' + (err && err.stack ? err.stack : err.message)));
    }
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((doc) => {
        if (isMatchingDoc(doc)) {
            ensureClient().catch((err) => logLine('ERROR: ' + (err && err.stack ? err.stack : err.message)));
            // The server infers a workspace root from the first opened
            // SystemVerilog document when the window has no folder open. The
            // hierarchy view is rendered as soon as the extension activates,
            // which can be before that didOpen has been processed, so the first
            // fetch may come back empty. Redraw once the document is open; the
            // server also pushes rtl/hierarchyInvalidated when it infers the
            // root, so the tree fills in without the user pressing refresh.
            hierarchyProvider.refreshIfEmpty();
        }
    }));
}

// ---- snippets (rtl/snippet) -------------------------------------------
//
// The snippet logic (what to insert: port enumeration, parameter overrides,
// connection generation, port inversion, modport derivation) lives in the
// server. The extension only performs the mechanical part: ask the server for
// the text, then insert it with TextEditor.insertSnippet (or replace a range).
// This keeps the extension a pure pipe, per the architecture note in
// memory/vscode_extension_architecture.md.

/** Converts a vscode Position to the LSP line/character shape. */
function toLspPosition(pos) {
    return { line: pos.line, character: pos.character };
}

/**
 * Requests a snippet from the server and applies it.
 *
 * @param {string} kind one of the server's snippet names (alwaysFF /
 *        autoFormat / moduleInstance / portConnectionCreate / portInvert /
 *        modport). The server rejects an unknown kind with
 *        "unknown snippet: <kind>", which also happens when the running server
 *        binary is older than the extension (see resolveServerCommand).
 * @param {string} [argument] extra argument (module name for moduleInstance)
 */
async function applySnippet(kind, argument) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('SystemVerilog LSP: open a SystemVerilog file first.');
        return;
    }
    const doc = editor.document;
    if (doc.languageId !== 'systemverilog' && doc.languageId !== 'verilog') {
        vscode.window.showWarningMessage('SystemVerilog LSP: the active file is not SystemVerilog / Verilog.');
        return;
    }

    const params = {
        textDocument: { uri: doc.uri.toString() },
        position: toLspPosition(editor.selection.active),
        kind,
    };
    if (argument) params.argument = argument;
    if (!editor.selection.isEmpty) {
        params.selection = {
            start: toLspPosition(editor.selection.start),
            end: toLspPosition(editor.selection.end),
        };
    }

    let result;
    try {
        const c = await ensureClient();
        result = await c.request('rtl/snippet', params);
    } catch (e) {
        logLine('rtl/snippet ERROR: ' + (e && e.stack ? e.stack : e));
        vscode.window.showErrorMessage('SystemVerilog LSP: snippet request failed (see the log).');
        return;
    }

    if (!result) {
        vscode.window.showWarningMessage('SystemVerilog LSP: no snippet returned.');
        return;
    }

    // The server may need a further choice (e.g. which module to instantiate).
    if ((!result.snippets || result.snippets.length === 0) && result.candidates && result.candidates.length > 0) {
        const picked = await vscode.window.showQuickPick(result.candidates, {
            placeHolder: 'Select a module to instantiate',
        });
        if (!picked) return;
        return applySnippet(kind, picked);
    }

    if (!result.snippets || result.snippets.length === 0) {
        let message = result.message || 'no snippet available at the caret';
        // "unknown snippet: X" means the server answered but does not know the
        // kind: the running binary predates the kind (a stale bundled server,
        // see resolveServerCommand). Say so, otherwise the message reads like a
        // bug in the extension.
        if (/^unknown snippet/i.test(message)) {
            message += ' — the running language server does not know this tool yet. ' +
                'Republish it (dotnet publish SystemVerilogLanguageServer.csproj -c Release ' +
                '-o RtlEditorVscodeExtension/server) and Reload Window. See the log for the server binary in use.';
        }
        vscode.window.showInformationMessage('SystemVerilog LSP: ' + message);
        return;
    }

    for (const snippet of result.snippets) {
        await applyOneSnippet(editor, doc, snippet);
    }
}

/**
 * Applies one snippet entry (insert at the caret, or replace a range).
 *
 * The body always comes from the server (plugin CoreBridge.SnippetAdapter), so
 * the editor and this extension insert the same text from one implementation.
 * The server renders the same template twice: `snippetText` with `${n}` tab
 * stops (used here) and `plainText` with the defaults inlined. When the server
 * reports no fields the text is literal, so `plainText` is inserted as-is to
 * avoid a stray `$` / `}` being read as snippet syntax.
 */
async function applyOneSnippet(editor, doc, snippet) {
    const hasFields = Array.isArray(snippet.fields) && snippet.fields.length > 0;
    const range = snippet.kind === 'replace'
        ? new vscode.Range(doc.positionAt(snippet.start), doc.positionAt(snippet.end))
        : new vscode.Range(editor.selection.active, editor.selection.active);

    if (hasFields) {
        // Tab stops: let VS Code run the snippet session.
        await editor.insertSnippet(new vscode.SnippetString(snippet.snippetText), range);
    } else {
        // Literal text (port inversion, auto-format): a plain edit, so a '$'
        // or '}' in the generated code is never read as snippet syntax.
        const body = snippet.plainText || snippet.snippetText;
        await editor.edit((builder) => builder.replace(range, body));
    }
    logLine('snippet applied: ' + (snippet.label || snippet.kind)
        + (hasFields ? ' (' + snippet.fields.length + ' field(s))' : ''));
}

/** Registers the snippet commands. */
function registerSnippetCommands(context) {
    const commands = [
        ['systemverilogLsp.snippet.alwaysFF', 'alwaysFF', undefined],
        ['systemverilogLsp.snippet.autoFormat', 'autoFormat', undefined],
        ['systemverilogLsp.snippet.moduleInstance', 'moduleInstance', undefined],
        ['systemverilogLsp.snippet.portConnectionCreate', 'portConnectionCreate', undefined],
        ['systemverilogLsp.snippet.portInvert', 'portInvert', undefined],
        ['systemverilogLsp.snippet.modport', 'modport', undefined],
    ];
    for (const [command, kind, argument] of commands) {
        context.subscriptions.push(
            vscode.commands.registerCommand(command, () => applySnippet(kind, argument))
        );
    }

    // Runs a snippet whose kind is not known to this file: a snippet the wrapper
    // contributed (a settings template, or the C# example). The kind is the
    // argument, so adding one on the C# side needs no change here - the same
    // rule the generated hierarchy menu rows follow.
    context.subscriptions.push(
        vscode.commands.registerCommand(SNIPPET_KIND_COMMAND,
            (kind, argument) => {
                if (!kind) {
                    vscode.window.showWarningMessage('SystemVerilog LSP: no snippet kind given.');
                    return;
                }
                return applySnippet(kind, argument);
            })
    );

    logLine('snippet commands registered (alwaysFF / autoFormat / moduleInstance / portConnectionCreate / portInvert / modport / applyKind)');
}

// ---- tool menu (Shift+Space) -------------------------------------------
//
// The desktop editor opens its tool list with Shift+Space at the caret. The
// VS Code counterpart asks the server for the same list (rtl/toolMenu) and
// shows it in a QuickPick, because VS Code has no API to place a flyout at the
// caret. The list itself lives in the plugin's CoreBridge.ToolMenuCatalog, and
// each row's availability is decided by the server, so the two menus cannot
// drift apart; this file only maps a row id to the VS Code command that runs
// it.

/**
 * Maps a server tool id to the command that runs it.
 *
 * The snippet tools reuse the systemverilogLsp.snippet.* commands registered
 * above, so there is one implementation per tool. The remaining ids map to VS
 * Code's own commands; `connectionCheck` has no counterpart (it shows a tree
 * view only the desktop editor has) and is reported as unavailable.
 *
 * `autoFormat` deliberately does NOT map to editor.action.formatDocument: the
 * editor's tool reformats only the instantiation at the caret, while VS Code's
 * format command asks the server for textDocument/formatting, which rewrites
 * every instantiation in the file. It therefore goes through rtl/snippet like
 * the other tools (kind "autoFormat").
 */
const TOOL_MENU_COMMANDS = {
    alwaysFF: 'systemverilogLsp.snippet.alwaysFF',
    autoConnect: 'systemverilogLsp.autoConnect',
    autoFormat: 'systemverilogLsp.snippet.autoFormat',
    moduleInstance: 'systemverilogLsp.snippet.moduleInstance',
    portConnectionCreate: 'systemverilogLsp.snippet.portConnectionCreate',
    portInvert: 'systemverilogLsp.snippet.portInvert',
    modport: 'systemverilogLsp.snippet.modport',
    // A form, not an edit: the server describes the driver / receiver rows and
    // the same webview renders them. It used to be null (the result lived in a
    // tree view only the desktop editor had).
    connectionCheck: 'systemverilogLsp.snippet.connectionCheckForm',
    toUpper: 'editor.action.transformToUppercase',
    toLower: 'editor.action.transformToLowercase',
};

/**
 * Rows the wrapper contributed from wrapper.settings.yaml (id → command).
 *
 * The settings file is the single source: this map is filled from the wrapper
 * at startup instead of being kept in sync by hand here. A row whose id is in
 * this map is run by the command it names; a contributed row with no command is
 * never offered (the server already reports it as unavailable).
 */
let wrapperToolCommands = {};

/**
 * Asks the wrapper which contributed tool ids map to which VS Code commands.
 *
 * Runs `--wrapper-tool-commands` on the SAME binary the session uses, so the
 * answer always matches the settings that binary loaded. A failure is not fatal:
 * the built-in tools keep working and only the contributed rows are missing.
 */
function loadWrapperToolCommands(server) {
    if (!server || !server.command) return;
    try {
        const { spawnSync } = require('child_process');
        const result = spawnSync(server.command, (server.args || []).concat('--wrapper-tool-commands'), {
            encoding: 'utf8',
            timeout: 20000,
        });
        if (result.status !== 0 || !result.stdout) {
            logLine('wrapper tool commands: none (' + (result.stderr || result.status) + ')');
            return;
        }
        const parsed = JSON.parse(result.stdout);
        if (parsed && typeof parsed === 'object') {
            wrapperToolCommands = parsed;
            logLine('wrapper tool commands: ' + Object.keys(parsed).length + ' row(s)');
        }
    } catch (e) {
        logLine('wrapper tool commands could not be read: ' + (e && e.message ? e.message : e));
    }
}

/**
 * True when the wrapper contributes this tool id as a SNIPPET.
 *
 * A contributed snippet has no VS Code command: its text is produced by the
 * wrapper through `rtl/snippet`, with the tool id as the `kind`. The wrapper
 * reports those rows as available (see WrapperMenuContribution.GetToolDisabledReason),
 * so the client has to know how to run one: `systemverilogLsp.snippet.applyKind`
 * takes the id as its argument.
 */
const SNIPPET_KIND_COMMAND = 'systemverilogLsp.snippet.applyKind';

/** The command that runs a tool row, or null when nothing can run it. */
function toolCommandFor(id) {
    if (Object.prototype.hasOwnProperty.call(wrapperToolCommands, id)) {
        return wrapperToolCommands[id];
    }
    const builtIn = TOOL_MENU_COMMANDS[id];
    if (builtIn !== undefined) return builtIn;
    // Not a built-in and not mapped to a command: a wrapper-contributed snippet
    // is the only remaining kind that can run, and it runs through its own id.
    return SNIPPET_KIND_COMMAND;
}

/** Shows the tool menu (the Shift+Space list) as a QuickPick. */
async function showToolMenu() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('SystemVerilog LSP: open a SystemVerilog file first.');
        return;
    }
    const doc = editor.document;
    if (doc.languageId !== 'systemverilog' && doc.languageId !== 'verilog') {
        vscode.window.showWarningMessage('SystemVerilog LSP: the active file is not SystemVerilog / Verilog.');
        return;
    }

    const params = {
        textDocument: { uri: doc.uri.toString() },
        position: toLspPosition(editor.selection.active),
    };
    if (!editor.selection.isEmpty) {
        params.selection = {
            start: toLspPosition(editor.selection.start),
            end: toLspPosition(editor.selection.end),
        };
    }

    let result;
    try {
        const c = await ensureClient();
        result = await c.request('rtl/toolMenu', params);
    } catch (e) {
        logLine('rtl/toolMenu ERROR: ' + (e && e.stack ? e.stack : e));
        vscode.window.showErrorMessage('SystemVerilog LSP: tool menu request failed (see the log).');
        return;
    }

    if (!result || !result.entries || result.entries.length === 0) {
        const message = (result && result.message) || 'no tool available at the caret';
        vscode.window.showInformationMessage('SystemVerilog LSP: ' + message);
        return;
    }

    const items = [];
    for (const entry of result.entries) {
        const command = toolCommandFor(entry.id);
        // A row with neither a command nor server-side availability cannot be
        // run here at all, so it is not offered.
        if (!command) continue;
        // showQuickPick cannot disable an item, so a row that cannot run stays
        // visible with the reason in its description (the user can still pick
        // it; the guard after the pick explains why nothing happened). Hiding
        // it instead would make the menu look different from the editor's,
        // which always lists every tool.
        const description = entry.enabled
            ? entry.detail
            : (entry.detail ? entry.detail + ' — ' : '') + (entry.reason || 'not available at the caret');
        items.push({ label: entry.label, description, toolId: entry.id });
    }

    if (items.length === 0) {
        vscode.window.showInformationMessage('SystemVerilog LSP: no tool available at the caret.');
        return;
    }

    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'SystemVerilog tool (Shift+Space)',
        matchOnDescription: true,
        matchOnDetail: true,
    });
    if (!picked) return;

    const entry = result.entries.find((e) => e.id === picked.toolId);
    if (entry && !entry.enabled) {
        vscode.window.showInformationMessage(
            'SystemVerilog LSP: ' + entry.label + ' is not available — ' +
            (entry.reason || 'nothing to do at the caret'));
        return;
    }

    const command = toolCommandFor(picked.toolId);
    if (!command) return;

    logLine('tool menu: ' + picked.toolId + ' -> ' + command);
    try {
        // A contributed snippet runs through its own kind, which is the tool id
        // itself; every other row names a command that takes no argument.
        if (command === SNIPPET_KIND_COMMAND) {
            await vscode.commands.executeCommand(command, picked.toolId);
        } else {
            await vscode.commands.executeCommand(command);
        }
    } catch (e) {
        logLine('tool menu command ERROR (' + command + '): ' + (e && e.stack ? e.stack : e));
        vscode.window.showErrorMessage('SystemVerilog LSP: ' + command + ' failed (see the log).');
    }
}

/** Registers the tool menu command. */
function registerToolMenuCommand(context) {
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.showToolMenu', () => showToolMenu())
    );
    logLine('tool menu command registered (systemverilogLsp.showToolMenu)');
}

/**
 * Registers the auto-connect command.
 *
 * The whole form (rows, states, keyboard model, what "accept" means) lives in
 * the server's AutoConnectFormController; this only asks for the tree and
 * forwards the user's interactions back through `rtl/ui/event`.
 */
function registerAutoConnectCommand(context) {
    if (!uiView) {
        crashLog('uiView', uiViewLoadError || new Error('module not loaded'));
        logLine('auto-connect command NOT registered (uiView.js failed to load)');
        return;
    }
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.autoConnect', () =>
            uiView.showUiForm({ ensureClient, log: logLine }, { kind: 'autoConnect' }))
    );
    // A second form, from a DIFFERENT snippet: "Fill Port Connections" offers one
    // row per port instead of inserting tab stops. It needs no new client code -
    // the server describes it (rtl/ui/open with kind "snippetForm") and the same
    // webview renders it, because the interaction model lives in the generic
    // UiSelectionFormController rather than in the auto-connect form.
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.snippet.portConnectionsForm', () =>
            uiView.showUiForm({ ensureClient, log: logLine }, {
                kind: 'snippetForm',
                snippet: 'portConnectionCreate',
            }))
    );

    // Connection Check: one row per driver / receiver of the signal at the
    // caret, across the hierarchy. Clicking a row selects the node in the RTL
    // Hierarchy and the drive / receive site in the editor.
    //
    // Same mechanism as the port form: the server describes the rows and the
    // generic UiSelectionFormController owns the interaction, so this adds no
    // client-side logic - only the snippet id.
    context.subscriptions.push(
        vscode.commands.registerCommand('systemverilogLsp.snippet.connectionCheckForm', () =>
            uiView.showUiForm({ ensureClient, log: logLine }, {
                kind: 'snippetForm',
                snippet: 'connectionCheck',
            }))
    );

    logLine('auto-connect command registered');
    logLine('snippet form commands registered (portConnectionsForm / connectionCheckForm)');
}

function deactivate() {
    // deactivate() runs while the host is being torn down, so every step is
    // guarded: a throw here is reported as a failed deactivation and can take
    // the host down with it.
    //
    // The process-level crash handlers are intentionally NOT removed: they are
    // installed once per process (see installCrashHandlers) and must stay in
    // place for the next activation in the same process.
    try {
        if (client) {
            if (client.disposables) {
                for (const d of client.disposables) {
                    try { d.dispose(); } catch (e) { /* ignore */ }
                }
            }
            client.dispose();
            client = null;
        }
    } catch (e) { /* ignore */ }
    try { openedDocs.clear(); } catch (e) { /* ignore */ }
    try { if (diagnosticCollection) diagnosticCollection.clear(); } catch (e) { /* ignore */ }
    // The semantic-token providers are also in context.subscriptions, but the
    // list is owned here (see registerSemanticTokensProvider) so it is cleared
    // explicitly: a stale entry would make the next activation dispose
    // providers that belong to the new session.
    try {
        for (const d of semanticTokensDisposables) {
            try { d.dispose(); } catch (e) { /* ignore */ }
        }
        semanticTokensDisposables = [];
    } catch (e) { /* ignore */ }
    // Allow the next activation to register everything again.
    activated = false;
}

module.exports = { activate, deactivate };
