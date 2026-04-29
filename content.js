/**
 * Gutenberg Text Replacer — content script v2
 *
 * PRIMARY METHOD — wp.data Block API
 *   Uses wp.data.select("core/block-editor").getBlocks() to get every block
 *   on the page, recursively walks innerBlocks, inspects every attribute
 *   value (strings, nested objects, arrays), replaces matches, then pushes
 *   changed attributes back with updateBlockAttributes().
 *   This is the only method that reliably works with Kadence Blocks, Spectra,
 *   and other third-party blocks because it operates on stored block data,
 *   not on what's currently rendered in the DOM.
 *
 * FALLBACK METHOD — DOM TreeWalker
 *   If wp.data is not available (rare), falls back to walking text nodes
 *   inside the editor canvas and any same-origin iframes.
 */

// ---------------------------------------------------------------------------
// Message listener
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action !== "replaceText") return;

  const { findText, replaceText, caseSensitive } = message;

  try {
    const result = performReplacement(findText, replaceText, caseSensitive !== false);
    sendResponse({ success: true, ...result });
  } catch (err) {
    sendResponse({ success: false, error: err.message });
  }

  return true; // keep channel open for async sendResponse
});

// ---------------------------------------------------------------------------
// Entry point — try API first, fall back to DOM
// ---------------------------------------------------------------------------

function performReplacement(findText, replaceText, caseSensitive) {
  if (window.wp?.data) {
    try {
      const result = replaceViaBlockApi(findText, replaceText, caseSensitive);
      // Trust the API result even if count === 0; the user can read the
      // diagnostic message in the popup.
      return result;
    } catch (err) {
      // If the API throws (store not ready, etc.) fall through to DOM.
      console.warn("[GutenbergReplacer] block API error, trying DOM fallback:", err);
    }
  }

  return replaceViaDom(findText, replaceText, caseSensitive);
}

// ===========================================================================
// PRIMARY: wp.data Block API
// ===========================================================================

function replaceViaBlockApi(findText, replaceText, caseSensitive) {
  const { select, dispatch } = window.wp.data;

  const blockEditor = select("core/block-editor");
  if (!blockEditor) throw new Error("core/block-editor store not available");

  const blocks = blockEditor.getBlocks();

  let totalCount    = 0;
  let blocksChecked = 0;
  let blocksUpdated = 0;

  // Recursive block processor — handles innerBlocks at any depth
  function processBlock(block) {
    blocksChecked++;

    const { changedAttrs, count } = replaceInAttributes(
      block.attributes,
      findText,
      replaceText,
      caseSensitive
    );

    if (count > 0) {
      // updateBlockAttributes merges — only pass what changed
      dispatch("core/block-editor").updateBlockAttributes(
        block.clientId,
        changedAttrs
      );
      totalCount += count;
      blocksUpdated++;
    }

    // Recurse into container blocks (rows, columns, groups, tabs, etc.)
    if (block.innerBlocks?.length) {
      block.innerBlocks.forEach(processBlock);
    }
  }

  blocks.forEach(processBlock);

  // Mark the post dirty so the Update button activates
  if (totalCount > 0) {
    markEditorDirty();
  }

  return { method: "api", count: totalCount, blocksChecked, blocksUpdated };
}

// ---------------------------------------------------------------------------
// Attribute-level replacement
// ---------------------------------------------------------------------------

/**
 * Walk every attribute of a block and replace string values.
 * Returns only the attributes that actually changed (for a clean merge).
 */
function replaceInAttributes(attributes, find, replacement, caseSensitive) {
  const changedAttrs = {};
  let totalCount = 0;

  for (const [key, value] of Object.entries(attributes)) {
    const { newValue, count } = replaceInValue(value, find, replacement, caseSensitive);
    if (count > 0) {
      changedAttrs[key] = newValue;
      totalCount += count;
    }
  }

  return { changedAttrs, count: totalCount };
}

/**
 * Recursively replace `find` inside any value:
 *   - string  → replace in plain text or safely inside HTML markup
 *   - array   → recurse into each element
 *   - object  → recurse into each property
 *   - other   → return unchanged
 */
function replaceInValue(value, find, replacement, caseSensitive) {
  if (typeof value === "string") {
    // If the value contains HTML tags, parse it so we only touch text nodes
    // and never corrupt tag names or attribute values.
    if (/<[a-z][\s\S]*>/i.test(value)) {
      return replaceInHtmlString(value, find, replacement, caseSensitive);
    }
    return replaceInPlainString(value, find, replacement, caseSensitive);
  }

  if (Array.isArray(value)) {
    let totalCount = 0;
    const newArr = value.map((item) => {
      const { newValue, count } = replaceInValue(item, find, replacement, caseSensitive);
      totalCount += count;
      return newValue;
    });
    return { newValue: totalCount > 0 ? newArr : value, count: totalCount };
  }

  if (value !== null && typeof value === "object") {
    let totalCount = 0;
    const newObj = {};
    for (const [k, v] of Object.entries(value)) {
      const { newValue, count } = replaceInValue(v, find, replacement, caseSensitive);
      newObj[k] = newValue;
      totalCount += count;
    }
    return { newValue: totalCount > 0 ? newObj : value, count: totalCount };
  }

  // Numbers, booleans, null — nothing to replace
  return { newValue: value, count: 0 };
}

// ---------------------------------------------------------------------------
// String helpers
// ---------------------------------------------------------------------------

/** Replace in a plain (non-HTML) string. */
function replaceInPlainString(str, find, replacement, caseSensitive) {
  const flags   = caseSensitive ? "g" : "gi";
  const regex   = new RegExp(escapeRegExp(find), flags);
  const matches = str.match(regex);
  if (!matches) return { newValue: str, count: 0 };
  return { newValue: str.replace(regex, replacement), count: matches.length };
}

/**
 * Replace text inside an HTML string without touching tag names or
 * HTML attributes.  Uses DOMParser to parse the fragment, replaces
 * text nodes, then re-serialises with innerHTML.
 *
 * DOMParser always wraps in <html><head></head><body>…</body></html>.
 * We operate on body.innerHTML so the wrapper is stripped on output.
 */
function replaceInHtmlString(html, find, replacement, caseSensitive) {
  const parser = new DOMParser();
  const doc    = parser.parseFromString(html, "text/html");
  const nodes  = collectTextNodes(doc.body);

  const flags = caseSensitive ? "g" : "gi";
  const regex = new RegExp(escapeRegExp(find), flags);

  let count = 0;
  for (const node of nodes) {
    const matches = node.nodeValue.match(regex);
    if (!matches) continue;
    count += matches.length;
    node.nodeValue = node.nodeValue.replace(regex, replacement);
  }

  if (count === 0) return { newValue: html, count: 0 };

  return { newValue: doc.body.innerHTML, count };
}

/** Escape a string for safe use in a RegExp. */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ===========================================================================
// FALLBACK: DOM TreeWalker
// ===========================================================================

function replaceViaDom(findText, replaceText, caseSensitive) {
  const targets = buildSearchTargets();
  const flags   = caseSensitive ? "g" : "gi";
  const regex   = new RegExp(escapeRegExp(findText), flags);

  let totalCount   = 0;
  let totalScanned = 0;
  const changedNodes = [];

  for (const { root } of targets) {
    const textNodes = collectTextNodes(root);
    totalScanned += textNodes.length;

    for (const node of textNodes) {
      if (!regex.test(node.nodeValue)) continue;
      regex.lastIndex = 0; // reset after test()

      const { count, newNodes } = splitTextNode(node, regex, replaceText);
      totalCount += count;
      changedNodes.push(...newNodes);
    }
  }

  if (totalCount > 0) {
    notifyGutenberg(changedNodes);
  }

  return {
    method:    "dom",
    count:     totalCount,
    scanned:   totalScanned,
    locations: targets.length,
  };
}

// ---------------------------------------------------------------------------
// Search-target discovery — main document + iframes
// ---------------------------------------------------------------------------

function buildSearchTargets() {
  const targets = [];

  targets.push({ doc: document, root: findEditorRoot(document) });

  // WordPress 6.2+ can render the canvas inside an iframe
  for (const iframe of document.querySelectorAll("iframe")) {
    try {
      const iDoc = iframe.contentDocument || iframe.contentWindow?.document;
      if (!iDoc?.body) continue;
      const iRoot = findEditorRoot(iDoc);
      if (iRoot !== iDoc.body || iDoc.body.querySelector("[data-block]")) {
        targets.push({ doc: iDoc, root: iRoot });
      }
    } catch (_) {
      // Cross-origin iframe — skip silently
    }
  }

  return targets;
}

function findEditorRoot(doc) {
  const candidates = [
    ".edit-post-visual-editor__content-area",
    ".edit-post-visual-editor",
    ".block-editor-writing-flow",
    ".block-editor-block-list__layout",
    ".editor-styles-wrapper",
    "#editor",
  ];
  for (const sel of candidates) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return doc.body;
}

// ---------------------------------------------------------------------------
// DOM text-node helpers
// ---------------------------------------------------------------------------

/**
 * Collect all TEXT_NODEs under root, excluding <script> and <style>.
 * Uses root.ownerDocument so it works with nodes from parsed DOMParser
 * documents as well as the live page document.
 */
function collectTextNodes(root) {
  const ownerDoc = root.ownerDocument || document;
  const walker   = ownerDoc.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const tag = node.parentElement?.tagName?.toLowerCase();
        return tag === "script" || tag === "style"
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);
  return nodes;
}

/**
 * Replace all regex matches in a single text node by splitting it into
 * sibling text nodes.  Returns the new nodes and the match count.
 */
function splitTextNode(node, regex, replacement) {
  const original = node.nodeValue;
  regex.lastIndex = 0;

  const fragment = document.createDocumentFragment();
  const newNodes = [];
  let count  = 0;
  let cursor = 0;
  let match;

  while ((match = regex.exec(original)) !== null) {
    // Text before this match
    if (match.index > cursor) {
      const t = document.createTextNode(original.slice(cursor, match.index));
      fragment.appendChild(t);
      newNodes.push(t);
    }
    // Replacement
    if (replacement.length > 0) {
      const t = document.createTextNode(replacement);
      fragment.appendChild(t);
      newNodes.push(t);
    }
    count++;
    cursor = match.index + match[0].length;

    // Guard against zero-length matches causing infinite loops
    if (match[0].length === 0) regex.lastIndex++;
  }

  // Remaining text after last match
  if (cursor < original.length) {
    const t = document.createTextNode(original.slice(cursor));
    fragment.appendChild(t);
    newNodes.push(t);
  }

  node.parentNode.replaceChild(fragment, node);
  return { count, newNodes };
}

// ---------------------------------------------------------------------------
// Gutenberg dirty-state notification (used by DOM fallback)
// ---------------------------------------------------------------------------

function notifyGutenberg(changedNodes) {
  const fired = new Set();

  for (const node of changedNodes) {
    for (const target of [closestEditable(node), closestBlock(node)]) {
      if (!target || fired.has(target)) continue;
      fired.add(target);
      target.dispatchEvent(new InputEvent("input",   { bubbles: true, cancelable: true }));
      target.dispatchEvent(new Event("change",        { bubbles: true, cancelable: true }));
      target.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
    }
  }

  markEditorDirty();
}

function closestEditable(node) {
  let el = node.parentElement;
  while (el) {
    if (el.getAttribute("contenteditable") === "true") return el;
    el = el.parentElement;
  }
  return null;
}

function closestBlock(node) {
  let el = node.parentElement;
  while (el) {
    if (el.dataset?.block) return el;
    el = el.parentElement;
  }
  return null;
}

/**
 * Use wp.data to flip the editor's dirty flag so the Update button
 * activates after programmatic changes.
 */
function markEditorDirty() {
  try {
    if (!window.wp?.data) return;
    const { dispatch, select } = window.wp.data;
    const coreEditor = select("core/editor");
    if (!coreEditor) return;
    const current = coreEditor.getEditedPostContent();
    // Write the content back verbatim — this is enough to set isDirty
    dispatch("core/editor").editPost({ content: current });
  } catch (_) { /* best-effort */ }
}
