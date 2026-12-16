'use strict';

// The live parse log: an Output channel the server pushes lines into.
//
// Why a second channel and not the existing "SystemVerilog LSP" one:
//
//   - "SystemVerilog LSP" is the CLIENT's log (transport, handshake, request
//     failures). It is written by this extension, in this process.
//   - this channel is the SERVER's log (parses, walks, timings). It is written by
//     the language server, which pushes `rtl/log` notifications; nothing here
//     decides what is worth logging.
//
// Mixing them would mean one stream where the client's own chatter and the
// server's parse tail interleave, and neither can be read on its own.
//
// Colours: the server sends a SEMANTIC token (`error` / `warning` / ...), never
// a colour - the data layer must not name a UI concept. The mapping lives here,
// which is the same split as UiStyle / VerilogColorType: C# says what it is, the
// host says how it looks.
//
// How the colour actually gets on screen: a plain `createOutputChannel` does NOT
// interpret ANSI - writing SGR codes into one prints the escape characters
// verbatim. Only a **LogOutputChannel** (`{ log: true }`) is coloured, and it
// colours by SEVERITY (trace / debug / info / warning / error) rather than by
// escape code. So the semantic token is mapped onto one of those levels and the
// channel paints it with the user's theme. That also means the palette is the
// theme's, not a hard-coded one, which is what this extension wants everywhere
// else.
//
// NOTHING here parses, filters or decides. A line arrives, it is appended at the
// level its token names.

const vscode = require('vscode');

/**
 * The channel method that appends at a semantic colour's severity.
 *
 * `LogOutputChannel` has exactly five levels and no `appendLine`, so the six
 * tokens collapse onto them:
 *
 * | token     | method           | why                                   |
 * |-----------|------------------|---------------------------------------|
 * | `error`   | `error`          | a parse that failed                   |
 * | `warning` | `warn`           | a parse that succeeded with messages   |
 * | `success` | `info`           | a normal, good event                   |
 * | `info`    | `info`           | a normal event                         |
 * | `debug`   | `debug`          | internal detail, dimmed by the theme   |
 * | `muted`   | `debug`          | same: context the user rarely wants    |
 *
 * `success` cannot get its own colour: VS Code has no "success" severity. It
 * goes to `info` rather than inventing a level, so a green line is the one
 * thing this channel cannot show - and `info` is already the "nothing is wrong"
 * colour, which is what `success` means.
 */
const LEVEL = {
    debug: 'debug',
    muted: 'debug',
    info: 'info',
    success: 'info',
    warning: 'warn',
    error: 'error',
};

/** Whether `systemverilogLsp.parseLog` is on (read per push, so it is live). */
function isEnabled() {
    try {
        const config = vscode.workspace.getConfiguration('systemverilogLsp');
        const value = config.get('parseLog');
        return value !== false;
    } catch (e) {
        return true;
    }
}

/** Formats one line as `HH:MM:ss.mmm message`. */
function formatTime(ms) {
    // The server sends Unix milliseconds captured when the line was WRITTEN, so a
    // batch that arrives late still shows when each thing actually happened.
    const date = new Date(typeof ms === 'number' ? ms : Date.now());
    const pad = (n, width) => String(n).padStart(width, '0');
    return pad(date.getHours(), 2) + ':' + pad(date.getMinutes(), 2) + ':' +
        pad(date.getSeconds(), 2) + '.' + pad(date.getMilliseconds(), 3);
}

/**
 * Creates the parse-log channel and returns its API.
 *
 * @param {vscode.ExtensionContext} context
 * @param {() => Promise<any>} ensureClient resolves the LSP client
 * @param {(msg: string) => void} [log] the CLIENT log, for this module's own errors
 */
function createParseLogView(context, ensureClient, log) {
    let channel = null;
    // The last "N dropped" count we reported, so the warning is printed once
    // instead of on every push after the first drop.
    let reportedDropped = 0;
    // Set once the server acknowledged `rtl/log/enable`, so the switch is sent
    // once per session rather than on every show().
    let enabledOnServer = false;

    /**
     * The channel, created on first use.
     *
     * <b>Created eagerly at activation</b> (see <see cref="start"/>), not on the
     * first appended line: VS Code only lists an output channel in the Output
     * dropdown once it EXISTS, so a lazily created one is invisible until the
     * user runs the command - and a user who looks for "SystemVerilog Parse Log"
     * in the dropdown reasonably concludes the feature is missing.
     */
    function ensureChannel() {
        if (channel) return channel;
        // `{ log: true }` is what makes it a LogOutputChannel: coloured by
        // severity, with a level filter in the UI. A plain channel would print
        // the escape codes verbatim (there are none any more, but it also would
        // not colour anything).
        channel = vscode.window.createOutputChannel('SystemVerilog Parse Log', { log: true });
        context.subscriptions.push(channel);
        return channel;
    }

    /**
     * Appends one line at the severity its colour names.
     *
     * Guarded like logLine() in extension.js: the channel is closed once the
     * extension host is being torn down, and throwing here would become an
     * uncaughtException that aborts the whole host (exit code 134).
     */
    function append(colour, text) {
        const target = ensureChannel();
        const level = LEVEL[colour] || 'info';
        try {
            // A LogOutputChannel has no appendLine: each line goes through the
            // method for its severity, which is what the theme colours.
            if (typeof target[level] === 'function') {
                target[level](text);
                return;
            }
            // An older VS Code (or a plain channel, if the option was ignored)
            // has appendLine only. The text still arrives, just uncoloured -
            // better than losing it.
            if (typeof target.appendLine === 'function') {
                target.appendLine(text);
            }
        } catch (e) {
            // Channel closed (see above).
        }
    }

    /**
     * Tells the server whether to push. A failure is not worth interrupting the
     * user for: the log is a diagnostic aid, and the next show() retries.
     */
    function setServerEnabled(enabled) {
        let capacity = 4000;
        try {
            const configured = vscode.workspace.getConfiguration('systemverilogLsp').get('parseLogCapacity');
            if (typeof configured === 'number' && configured >= 100) capacity = Math.floor(configured);
        } catch (e) { /* keep the default */ }

        ensureClient()
            .then((client) => client.request('rtl/log/enable', { enabled, capacity }))
            .then((result) => {
                enabledOnServer = !!(result && result.enabled);
            })
            .catch((err) => {
                enabledOnServer = false;
                if (log) log('rtl/log/enable failed: ' + (err && err.message ? err.message : err));
            });
    }

    /**
     * Creates the channel. <b>Called at activation.</b>
     *
     * This is what makes "SystemVerilog Parse Log" appear in the Output
     * dropdown: VS Code lists a channel only once it exists, so creating it
     * lazily on the first appended line (or on the command) left it invisible -
     * a user looking for it reasonably concluded the feature was missing.
     *
     * It deliberately does NOT touch the client: activation must not force an
     * LSP session into existence (that is `ensureClient`'s callers' decision).
     * The push is turned on by {@link onClientReady} instead.
     */
    function start() {
        ensureChannel();
    }

    /**
     * Turns the server's push on, once a session exists.
     *
     * Called from the `initialize` handler. The server collects from startup
     * into a bounded buffer, so the lines written before this point (the
     * workspace scan, the first parses) are still delivered - they are simply
     * flushed on the next tick.
     */
    function onClientReady() {
        if (!isEnabled()) return;
        if (enabledOnServer) return;
        setServerEnabled(true);
    }

    /**
     * Handles one `rtl/log` notification.
     *
     * @param {{lines?: Array<{message: string, color: string, time: number}>,
     *          dropped?: number}} params
     */
    function handleNotification(params) {
        if (!params || !Array.isArray(params.lines)) return;

        // Appended as they arrive: the point is to watch the server work. The
        // channel exists from activation, so there is no "nobody is looking"
        // state to skip - and the server does not push at all when the setting
        // is off, so an unwanted log costs nothing here either.
        for (const line of params.lines) {
            append(line.color, formatTime(line.time) + ' ' + line.message);
        }

        // Report a drop ONCE, when it first happens. Repeating it per push would
        // bury the lines that did arrive.
        const dropped = typeof params.dropped === 'number' ? params.dropped : 0;
        if (dropped > reportedDropped) {
            append('warning',
                '--- ' + (dropped - reportedDropped) +
                ' line(s) dropped: the log buffer is full (systemverilogLsp.parseLogCapacity)');
            reportedDropped = dropped;
        }
    }

    /** Reveals the channel (the push is already on from <see cref="start"/>). */
    function show() {
        const target = ensureChannel();
        try { target.show(true); } catch (e) { /* channel closed */ }

        // The server may have been (re)started since activation - a reload
        // creates a new session whose push is off until asked.
        if (isEnabled() && !enabledOnServer) setServerEnabled(true);
    }

    /** Stops the push (the view was closed or the setting was turned off). */
    function hide() {
        if (!enabledOnServer) return;
        setServerEnabled(false);
    }

    return { start, onClientReady, handleNotification, show, hide, isEnabled, append };
}

module.exports = { createParseLogView, LEVEL, formatTime };
