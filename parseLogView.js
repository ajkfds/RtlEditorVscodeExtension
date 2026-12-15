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
// Colours: VS Code renders ANSI SGR codes in an Output channel, and the server
// sends a SEMANTIC token (`error` / `warning` / ...), never a colour - the data
// layer must not name a UI concept. The mapping lives here, which is the same
// split as UiStyle / VerilogColorType: C# says what it is, the host says how it
// looks.
//
// NOTHING here parses, filters or decides. A line arrives, it is appended.

const vscode = require('vscode');

/**
 * ANSI SGR codes per semantic colour.
 *
 * 256-colour indexes (38;5;N) rather than the 16 basic ones: the basic palette
 * is remapped by the user's terminal theme, so "yellow" can render as a muddy
 * olive in a light theme. These indexes are close to VS Code's own chart colours
 * and stay readable on both backgrounds.
 */
const ANSI = {
    debug: '\u001b[38;5;244m',    // grey
    muted: '\u001b[38;5;244m',    // grey
    info: '\u001b[38;5;75m',      // blue
    success: '\u001b[38;5;114m',  // green
    warning: '\u001b[38;5;179m',  // amber
    error: '\u001b[38;5;203m',    // red
};
const ANSI_RESET = '\u001b[0m';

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

    function ensureChannel() {
        if (channel) return channel;
        channel = vscode.window.createOutputChannel('SystemVerilog Parse Log');
        context.subscriptions.push(channel);
        return channel;
    }

    /** Appends one already-formatted line, guarded like logLine() in extension.js. */
    function append(colour, text) {
        const target = ensureChannel();
        const prefix = ANSI[colour] || ANSI.info;
        try {
            target.appendLine(prefix + text + ANSI_RESET);
        } catch (e) {
            // The channel is closed once the extension host is being torn down.
            // Throwing here would become an uncaughtException, which aborts the
            // whole host (exit code 134) - the same failure logLine() guards.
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
     * Handles one `rtl/log` notification.
     *
     * @param {{lines?: Array<{message: string, color: string, time: number}>,
     *          dropped?: number}} params
     */
    function handleNotification(params) {
        if (!params || !Array.isArray(params.lines)) return;

        // Append only once the user has asked for the log (show() creates the
        // channel). Otherwise a channel would pop into the Output dropdown on
        // the first parse without anybody opening it. The server keeps collecting
        // into a bounded buffer in the meantime, so show() still reveals what
        // happened BEFORE it was opened - which is the point of the buffer.
        if (!channel) return;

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

    /** Reveals the channel, turning the push on first if it is off. */
    function show() {
        const target = ensureChannel();
        try { target.show(true); } catch (e) { /* channel closed */ }

        if (!enabledOnServer) setServerEnabled(true);
    }

    /** Stops the push (the view was closed or the setting was turned off). */
    function hide() {
        if (!enabledOnServer) return;
        setServerEnabled(false);
    }

    return { handleNotification, show, hide, isEnabled, append };
}

module.exports = { createParseLogView, ANSI, ANSI_RESET, formatTime };
