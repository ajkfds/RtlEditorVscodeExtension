'use strict';

// The renderer script injected into a webview for a server-described form.
//
// Shared by both webviews:
//   - uiView.js      (a panel opened by a command, e.g. auto-connect)
//   - messageView.js (the Auxiliary Bar pane)
//
// The script is pure mapping: node -> DOM. It decides nothing about what a node
// means; every interaction goes back to the server as `{ nodeId, kind, ... }`.
// It builds DOM with createElement / textContent (never innerHTML), so a port
// name or a parser message can never inject markup.
//
// Vocabulary (must match SystemVerilogCore.Ui):
//   stack { horizontal, gap, children } / text { text, kind } /
//   button { label, enabled, onClick } / divider { }

/**
 * Builds the <script> body that renders a UI tree.
 *
 * @param {object} options
 * @param {string} options.nonce CSP nonce for the inline script
 * @param {any} options.tree initial tree (embedded so the first paint needs no
 *   round trip)
 * @param {string[]} [options.handledKeys] keys forwarded to the server; defaults
 *   to the auto-connect keyboard model
 * @returns {string} the script source (without the <script> tag)
 */
function buildRendererScript(options) {
    const treeJson = JSON.stringify(options.tree || null).replace(/</g, '\\u003c');
    const handled = options.handledKeys || [
        'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', ' ',
    ];
    const handledJson = JSON.stringify(handled);

    // The palette for UiText.tone, exactly as the server's rtl/theme sent it.
    // Embedded with the tree so a coloured run needs no extra round trip, and
    // escaped the same way (the tree may contain file content).
    const toneJson = JSON.stringify(options.tones || {}).replace(/</g, '\\u003c');

    return `
  const vscode = acquireVsCodeApi();
  let TREE = ${treeJson};
  const TONE_TABLE = ${toneJson};

  // What the user has typed into a field since the last render, keyed by node
  // id: { value, selectionStart, selectionEnd }. It outranks the server's value
  // (see renderInput), because an answer produced before the last keystroke must
  // not roll the field back.
  const PENDING_INPUT = {};

  // The id of the field that had the focus, so a re-render can put it back:
  // rebuilding the DOM moves the focus to <body>, and the user's next keystroke
  // would otherwise go to the keyboard model instead of the box they were in.
  let FOCUSED_INPUT = null;

  // Monotonic tag for the tree currently on screen. A reply carrying an older
  // tag describes a state the user has already moved past, so it is dropped
  // rather than painted over the newer one.
  let RENDER_SEQ = 0;

  // ---- rendering ---------------------------------------------------
  // Pure mapping: node -> DOM. No decision about what a node *means*.
  function renderNode(node) {
    if (!node || typeof node !== 'object') return null;

    switch (node.type) {
      case 'stack': {
        const el = document.createElement('div');
        el.className = 'stack' + (node.horizontal ? ' horizontal' : '');
        if (node.gap) el.style.gap = node.gap + 'px';
        applyCommon(el, node);
        for (const child of node.children || []) {
          const childEl = renderNode(child);
          if (childEl) el.appendChild(childEl);
        }
        return el;
      }
      case 'text': {
        const el = document.createElement('span');
        el.className = 'text' + kindClass(node.kind);
        // noWrap is orthogonal to kind: the server says "this is one line",
        // the CSS here says "so let it overflow instead of breaking".
        if (node.noWrap) el.classList.add('nowrap');
        el.textContent = node.text == null ? '' : String(node.text);
        applyCommon(el, node);
        // The parser's palette slot for this run, if the server sent one. The
        // colour comes from the tone table the server ships (rtl/theme), so the
        // webview holds no palette of its own - see TONES below.
        applyTone(el, node.tone);
        return el;
      }
      case 'button': {
        const el = document.createElement('button');
        el.textContent = node.label == null ? '' : String(node.label);
        el.disabled = node.enabled === false;
        if (node.style === 'primary') el.classList.add('primary');
        if (node.tooltip) el.title = node.tooltip;
        applyCommon(el, node);
        // The click must not bubble to the row underneath (a row is clickable
        // too), and focus must return to <body>: <body> owns the keyboard model,
        // so Enter / Space would otherwise re-activate the focused button
        // instead of reaching the server.
        el.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          fire(node, 'click');
          document.body.focus();
        });
        return el;
      }
      case 'divider':
        return document.createElement('hr');
      case 'input':
        return renderInput(node);
      default: {
        // Unknown node type: show its text if it has one, so a newer server
        // does not render an empty panel on an older client.
        if (node.text == null) return null;
        const el = document.createElement('span');
        el.className = 'text';
        el.textContent = String(node.text);
        return el;
      }
    }
  }

  // A labelled text field.
  //
  // The value is the SERVER's: every keystroke is forwarded as
  // { kind: 'input', nodeId, value } and the server answers with a new tree, so
  // the box is re-rendered from that.
  //
  // <b>But an answer can be STALE.</b> Every keystroke sends a request, and the
  // answers come back in whatever order the server produced them - so a reply to
  // the third character can arrive after the fourth was typed. Rendering it
  // verbatim wrote the older text back, which is the reported "the field jumps
  // back while I am typing". Two things prevent that:
  //
  //  - PENDING_INPUT remembers what the user has typed for a node since the last
  //    render, together with the caret / selection, and it WINS over the
  //    server's value. The server is still the authority for everything else
  //    (rows, labels, enabled state); it just cannot overrule the keys the user
  //    pressed after it produced that tree.
  //  - RENDER_SEQ lets a reply that is older than the last rendered tree be
  //    discarded, so an out-of-order answer cannot roll the whole form back.
  //
  // The pending entry is cleared when the server's value AGREES with it: at that
  // point the round trip has caught up and the field is the server's again.
  //
  // multiLine is the only difference between the two shapes; readOnly keeps
  // the text selectable (a resolved path must be copyable), which is why it is
  // not disabled.
  function renderInput(node) {
    const row = document.createElement('div');
    row.className = 'input-row';
    applyCommon(row, node);

    const label = document.createElement('label');
    label.className = 'input-label';
    label.textContent = node.label == null ? '' : String(node.label);
    if (node.id) label.setAttribute('for', 'input-' + node.id);
    row.appendChild(label);

    const field = document.createElement(node.multiLine ? 'textarea' : 'input');
    if (!node.multiLine) field.type = 'text';
    if (node.multiLine) field.rows = 4;
    field.className = 'input-field';
    if (node.id) field.id = 'input-' + node.id;

    const serverValue = node.value == null ? '' : String(node.value);
    const pending = node.id ? PENDING_INPUT[node.id] : null;
    // The user's unconfirmed text wins; see the note above renderInput.
    field.value = pending ? pending.value : serverValue;

    if (node.placeholder) field.placeholder = node.placeholder;
    field.readOnly = node.readOnly === true;
    field.disabled = node.enabled === false;
    if (node.tooltip) field.title = node.tooltip;

    // The round trip caught up: the server agrees with what was typed, so the
    // field is the server's again and the pending entry is no longer needed.
    if (pending && pending.value === serverValue) {
      delete PENDING_INPUT[node.id];
    }

    // The keyboard model belongs to the server, so a text field must not let
    // Enter / arrows reach it as navigation keys: typing is not navigating.
    field.addEventListener('keydown', (event) => event.stopPropagation());

    // 'input' (not 'change'): the server re-validates on every edit, and 'change'
    // only fires on blur.
    field.addEventListener('input', () => {
      if (node.id) {
        PENDING_INPUT[node.id] = {
          value: field.value,
          selectionStart: field.selectionStart,
          selectionEnd: field.selectionEnd,
        };
      }
      fire(node, 'input', { value: field.value });
    });

    // Caret / selection are restored AFTER the element is in the document:
    // a detached input ignores selectionStart, and a textarea's selection can
    // only be set once it is laid out.
    if (pending && (pending.selectionStart != null || pending.selectionEnd != null)) {
      const start = pending.selectionStart;
      const end = pending.selectionEnd;
      // Deferred one frame so the browser's own value set has settled.
      requestAnimationFrame(() => {
        if (!field.isConnected) return;
        if (document.activeElement !== field) return;
        try {
          field.selectionStart = start == null ? field.value.length : start;
          field.selectionEnd = end == null ? field.value.length : end;
        } catch (e) { /* readOnly / unsupported: leave the caret alone */ }
      });
    }

    row.appendChild(field);
    return row;
  }

  function kindClass(kind) {
    switch (kind) {
      case 'muted': return ' muted';
      case 'monospace': return ' monospace';
      case 'error': return ' error';
      case 'success': return ' success';
      case 'warning': return ' warning';
      default: return '';
    }
  }

  // TONE_TABLE (declared above, from options.tones) maps a tone name to
  // '#RRGGBB'. It comes from the SERVER: the webview cannot read
  // editor.semanticTokenColorCustomizations, and a palette copied here would
  // recolour the editor without recolouring the form the first time the palette
  // changed. An unknown tone paints nothing (the default foreground), which is
  // what a newer server's new slot should look like on an older client.
  function applyTone(el, tone) {
    if (!tone) return;
    const color = TONE_TABLE[tone];
    if (!color) return;
    // Only the colour property, and only from the server's table: this is a
    // palette index the parser recorded, never text from the document.
    el.style.color = color;
  }

  function applyCommon(el, node) {
    if (node.id) el.setAttribute('data-node-id', node.id);
    if (node.tooltip && !el.title) el.title = node.tooltip;
    if (node.style === 'muted') el.classList.add('muted');
    if (node.style === 'selected') el.classList.add('selected', 'row');
    if (node.style === 'emphasis') el.classList.add('emphasis');
    if (node.state) el.classList.add('state-' + node.state);

    // A stack can be a clickable row (the server marks it with onClick).
    //
    // 'click' (not 'mousedown'): mousedown fired first, the server re-rendered
    // the tree, and the button element the user was pressing was destroyed
    // before its click could fire - so clicking "accept" only ever selected the
    // row. The button's own handler stops propagation, so a click on it never
    // also selects the row.
    if (node.onClick && node.type === 'stack') {
      el.style.cursor = 'pointer';
      el.addEventListener('click', (event) => {
        event.preventDefault();
        fire(node, 'click');
        document.body.focus();
      });
    }
  }

  function render() {
    // Remember which field the user was in BEFORE the DOM is thrown away: the
    // rebuild cannot move the focus for us, and losing it means the next
    // keystroke goes to the keyboard model instead of the box.
    const active = document.activeElement;
    if (active && active.classList && active.classList.contains('input-field')
        && active.id && active.id.indexOf('input-') === 0) {
      FOCUSED_INPUT = active.id.substring('input-'.length);
    }

    const root = document.getElementById('root');
    while (root.firstChild) root.removeChild(root.firstChild);
    const el = renderNode(TREE);
    if (el) root.appendChild(el);

    // Put the focus back where the user left it. Done here, after the tree is in
    // the document, so the element can actually take it.
    if (FOCUSED_INPUT) {
      const restored = document.getElementById('input-' + FOCUSED_INPUT);
      if (restored && !restored.disabled) {
        restored.focus();
        // The caret was restored from PENDING_INPUT when the field was built;
        // re-assert it because focus() can move it to the end.
        const pending = PENDING_INPUT[FOCUSED_INPUT];
        if (pending) {
          try {
            restored.selectionStart = pending.selectionStart == null
              ? restored.value.length : pending.selectionStart;
            restored.selectionEnd = pending.selectionEnd == null
              ? restored.value.length : pending.selectionEnd;
          } catch (e) { /* readOnly / unsupported */ }
        }
      } else {
        FOCUSED_INPUT = null;
      }
    }
  }

  // ---- events ------------------------------------------------------
  function fire(node, kind, extra) {
    const message = {
      type: 'uiEvent',
      nodeId: (node && node.onClick) || (node && node.id) || null,
      kind,
    };
    if (extra) Object.assign(message, extra);
    vscode.postMessage(message);
  }

  // Every key goes to the server: the keyboard model is the controller's, so
  // every host behaves the same and the rules live in one place.
  const HANDLED_KEYS = ${handledJson};
  document.addEventListener('keydown', function (event) {
    if (HANDLED_KEYS.indexOf(event.key) < 0) return;
    event.preventDefault();
    vscode.postMessage({ type: 'uiEvent', nodeId: 'root', kind: 'key', key: event.key });
  });

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || message.type !== 'render') return;

    // <b>Drop a reply the user has already moved past.</b> Each keystroke sends
    // a request and the answers are not guaranteed to come back in order, so a
    // reply tagged older than the tree on screen would paint a state the user
    // has since left - the reported "the form rolls back while I type".
    //
    // The tag is optional: a host that does not send one is treated as always
    // current, which keeps this a client-side safeguard rather than a new
    // requirement on the wire.
    if (typeof message.seq === 'number' && message.seq < RENDER_SEQ) return;
    if (typeof message.seq === 'number') RENDER_SEQ = message.seq;

    TREE = message.tree;
    // A re-render (the Messages pane posts every rebuild) carries its own tone
    // table, because that pane's page was built before any form existed. A host
    // that baked the table in at load time simply keeps it.
    if (message.tones) mergeTones(message.tones);
    render();
  });

  function mergeTones(tones) {
    for (const key of Object.keys(tones)) TONE_TABLE[key] = tones[key];
  }

  render();
  document.body.focus();

  // Tell the host the page is up and can receive a tree.
  //
  // The Messages pane starts on a placeholder tree (see messageView.js) and
  // replaces it when the server answers, so it needs no handshake to paint.
  // This announcement is what tells the host the page's script is running and
  // can receive a { type: 'render' } message: webview.postMessage does NOT
  // queue, so a tree posted before this point is discarded. A form opened by a
  // command already carries its tree, so the extra message is ignored there
  // (the handler checks the type).
  vscode.postMessage({ type: 'ready' });
`;
}

/**
 * The stylesheet shared by the webviews. Semantic tokens map to VS Code theme
 * variables here, so the server never sends colours.
 */
const RENDERER_CSS = `
  /*
   * The form is CODE, so it uses the editor's font and foreground, not the
   * workbench UI font: a row shows an identifier, and the reader compares it
   * with the same identifier in the editor next door.
   */
  body {
    font-family: var(--vscode-editor-font-family, var(--vscode-font-family));
    font-size: var(--vscode-editor-font-size, var(--vscode-font-size));
    font-weight: var(--vscode-editor-font-weight, normal);
    color: var(--vscode-editor-foreground, var(--vscode-foreground));
    padding: 8px;
    outline: none;
  }
  .stack { display: flex; flex-direction: column; }
  .stack.horizontal { flex-direction: row; align-items: center; }
  .text { white-space: pre-wrap; }
  /*
   * De-emphasis is a COLOUR, never opacity: an opacity on a row dims the
   * parser-toned runs inside it too, so a correctly coloured row looked
   * washed out (the reported "the form's items are semi-transparent").
   */
  .text.muted { color: var(--vscode-descriptionForeground); }
  .text.monospace { font-family: var(--vscode-editor-font-family); white-space: nowrap; }
  /* UiStyle.Emphasis: this row offers something to pick (a candidate). */
  .emphasis { font-weight: 600; }
  /*
   * 'noWrap' is the server saying "this text is one line". How the host honours
   * it is the host's business (the Messages pane scrolls sideways, see
   * messageView.js); what the renderer must guarantee is that the text itself
   * never breaks, and that a row does not shrink below its content.
   */
  .text.nowrap { white-space: pre; flex: 0 0 auto; }
  .text.error { color: var(--vscode-errorForeground); }
  .text.success { color: var(--vscode-charts-green, #89d185); }
  .text.warning { color: var(--vscode-editorWarning-foreground); }
  .row { padding: 2px 6px; }
  .row.selected {
    background: var(--vscode-list-inactiveSelectionBackground);
    box-shadow: inset 2px 0 0 var(--vscode-focusBorder);
  }
  /*
   * The state-accepted / state-kept / state-rejected / state-empty classes carry
   * NO rule on purpose. The decision is already visible in the glyph (C# picks
   * its kind: success / error / muted), and styling the row here either dimmed
   * the whole subtree (opacity, the "the items are semi-transparent" report) or
   * overrode the parser's tones on the runs inside it. The classes stay as hooks
   * for a host that wants its own treatment.
   *
   * No backticks above, even around a class name: this comment sits INSIDE a
   * template literal, so one would close it and break the whole module - which
   * silently disables every form (uiView.js requires this file).
   */
  button {
    font-size: 0.9em;
    line-height: 1.5;
    padding: 2px 8px;
    border: 1px solid transparent;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    cursor: pointer;
  }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  button.primary:hover:not(:disabled) { opacity: 0.9; }
  button:disabled { opacity: 0.4; cursor: default; }
  hr { border: none; border-top: 1px solid var(--vscode-panel-border); margin: 6px 0; }
  /*
   * A labelled field. The label sits above the box rather than beside it: a form
   * in a narrow panel has more vertical room than horizontal, and a long label
   * beside a full-width box would squeeze the box to nothing.
   */
  .input-row { display: flex; flex-direction: column; gap: 2px; }
  /* Colour, not opacity: opacity here dimmed the box's own text. */
  .input-label { font-size: 0.9em; color: var(--vscode-descriptionForeground); }
  .input-field {
    font-family: var(--vscode-editor-font-family, var(--vscode-font-family));
    font-size: var(--vscode-editor-font-size, var(--vscode-font-size));
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    padding: 3px 6px;
    width: 100%;
    box-sizing: border-box;
  }
  textarea.input-field {
    font-family: var(--vscode-editor-font-family);
    resize: vertical;
  }
  .input-field:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .input-field:read-only { opacity: 0.85; }
  .input-field:disabled { opacity: 0.4; }
`;

/**
 * Wraps the renderer in a complete document.
 *
 * @param {object} options
 * @param {string} options.nonce
 * @param {any} options.tree
 * @param {string[]} [options.handledKeys]
 * @param {string} [options.extraCss]
 */
function buildDocument(options) {
    // `tones` reaches the renderer through buildRendererScript (it is embedded
    // in the page), so nothing else has to be threaded here.
    const script = buildRendererScript(options);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${options.nonce}';">
<style>${RENDERER_CSS}${options.extraCss || ''}</style>
</head>
<body tabindex="0">
<div id="root"></div>
<script nonce="${options.nonce}">${script}</script>
</body>
</html>`;
}

module.exports = { buildDocument, buildRendererScript, RENDERER_CSS };
