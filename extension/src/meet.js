/**
 * Pure, DOM-level helpers for interacting with the Google Meet web UI.
 *
 * These functions contain all the brittle, selector-dependent logic in one
 * place so it can be unit-tested against fixtures (see tests/) and adjusted as
 * Meet's DOM changes. They are intentionally free of extension/browser APIs.
 *
 * Loaded both as a content script (exposing `self.UsefulNoteMeet`) and in Node
 * for tests (via `module.exports`).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.UsefulNoteMeet = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // A Google Meet meeting code looks like "abc-defg-hij".
  const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;

  // The agent posts through the user's own session (identity model "A"), so we
  // prefix its messages to make it clear they come from the assistant.
  const AGENT_MARKER = "🤖 UsefulNote:";
  const AGENT_PREFIX = `${AGENT_MARKER} `;

  /**
   * Prepend the agent prefix to a message (idempotently, tolerant of spacing).
   * @param {string} text
   * @returns {string}
   */
  function withAgentPrefix(text) {
    const trimmed = (text || "").trim();
    if (!trimmed) {
      return trimmed;
    }
    return trimmed.startsWith(AGENT_MARKER) ? trimmed : AGENT_PREFIX + trimmed;
  }

  // Selector lists are ordered most-specific first; the first match wins. Meet's
  // DOM changes over time, so each capability has several fallbacks.
  const CHAT_INPUT_SELECTORS = [
    'textarea[aria-label*="Send a message" i]',
    'textarea[placeholder*="Send a message" i]',
    'div[contenteditable="true"][aria-label*="message" i]',
    'textarea[aria-label*="message" i]',
  ];
  const SEND_BUTTON_SELECTORS = [
    'button[aria-label*="Send a message" i]',
    'button[aria-label*="Send message" i]',
    'button[data-tooltip*="Send" i]',
  ];
  const CHAT_TOGGLE_SELECTORS = [
    'button[aria-label*="Chat with everyone" i]',
    'button[aria-label*="Chat" i]',
  ];
  // jsname is more stable than Meet's obfuscated class names; fall back to the
  // semantic captions region, then to a legacy class as a last resort.
  const CAPTION_REGION_SELECTORS = [
    '[jsname="tgaKEf"]',
    'div[role="region"][aria-label*="caption" i]',
    'div[aria-label*="caption" i]',
    ".a4cQT",
  ];

  /**
   * Extract the meeting code from a Meet URL, or null if not a valid Meet URL.
   * @param {string} url
   * @returns {string|null}
   */
  function getMeetingCode(url) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== "meet.google.com") {
        return null;
      }
      const segment = parsed.pathname.replace(/^\/+/, "").split("/")[0] || "";
      return MEETING_CODE_RE.test(segment) ? segment : null;
    } catch {
      return null;
    }
  }

  // True for elements that are UI controls/icons rather than caption content
  // (e.g. the "Jump to the bottom" button and material-symbol icons).
  function _isControlEl(el) {
    if (!el || !el.getAttribute) {
      return false;
    }
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "button") {
      return true;
    }
    if (el.getAttribute("role") === "button") {
      return true;
    }
    if (el.getAttribute("aria-hidden") === "true") {
      return true;
    }
    const cls = el.getAttribute("class") || "";
    return /google-symbols|material-icons|material-symbols/i.test(cls);
  }

  // Collect the human-readable text of an element, skipping control/icon
  // subtrees and collapsing whitespace (so speaker + text join with a space).
  function _visibleText(el) {
    let out = "";
    const nodes = el.childNodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.nodeType === 3) {
        out += node.textContent;
      } else if (node.nodeType === 1 && !_isControlEl(node)) {
        out += " " + _visibleText(node);
      }
    }
    return out.replace(/\s+/g, " ").trim();
  }

  function _firstMatch(doc, selectors) {
    for (const selector of selectors) {
      const el = doc.querySelector(selector);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function findChatInput(doc) {
    return _firstMatch(doc, CHAT_INPUT_SELECTORS);
  }

  function findSendButton(doc) {
    return _firstMatch(doc, SEND_BUTTON_SELECTORS);
  }

  function findChatToggle(doc) {
    return _firstMatch(doc, CHAT_TOGGLE_SELECTORS);
  }

  function _setInputValue(el, text) {
    if (el.isContentEditable) {
      el.textContent = text;
    } else {
      el.value = text;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function _pressEnter(el) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        }),
      );
    }
  }

  function _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Poll for a truthy value until the timeout elapses; resolves null on timeout.
  async function _waitFor(getter, timeoutMs, pollMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = getter();
      if (value) {
        return value;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await _sleep(pollMs);
    }
  }

  /**
   * Post a message into the Meet chat. Opens the chat panel if needed (waiting
   * for it to mount, since Meet inserts it asynchronously), fills the input, and
   * clicks send (falling back to pressing Enter).
   * @param {Document} doc
   * @param {string} text
   * @param {{openTimeoutMs?: number, pollMs?: number}} [options]
   * @returns {Promise<{ok: boolean, method?: string, reason?: string}>}
   */
  async function postChatMessage(doc, text, options) {
    const { openTimeoutMs = 2000, pollMs = 100 } = options || {};
    if (!text || !text.trim()) {
      return { ok: false, reason: "empty_text" };
    }

    let input = findChatInput(doc);
    if (!input) {
      const toggle = findChatToggle(doc);
      if (toggle) {
        toggle.click();
        // The chat panel mounts asynchronously; wait for the input to appear.
        input = await _waitFor(() => findChatInput(doc), openTimeoutMs, pollMs);
      }
    }
    if (!input) {
      return { ok: false, reason: "no_chat_input" };
    }

    if (typeof input.focus === "function") {
      input.focus();
    }
    _setInputValue(input, text);

    const sendButton = findSendButton(doc);
    if (sendButton) {
      sendButton.click();
      return { ok: true, method: "button" };
    }

    _pressEnter(input);
    return { ok: true, method: "enter" };
  }

  /**
   * Read the currently visible caption lines (requires the user to have turned
   * captions on in Meet). Each caption row becomes one line; control/icon
   * subtrees (like the "Jump to the bottom" button) are excluded.
   * @param {Document} doc
   * @returns {string[]}
   */
  function extractCaptions(doc) {
    const region = _firstMatch(doc, CAPTION_REGION_SELECTORS);
    if (!region) {
      return [];
    }

    const rows = Array.from(region.children).filter((el) => !_isControlEl(el));
    const lines = rows.map((el) => _visibleText(el)).filter(Boolean);
    if (lines.length) {
      return lines;
    }

    const whole = _visibleText(region);
    return whole ? [whole] : [];
  }

  return {
    getMeetingCode,
    AGENT_PREFIX,
    withAgentPrefix,
    findChatInput,
    findSendButton,
    findChatToggle,
    postChatMessage,
    extractCaptions,
    _selectors: {
      CHAT_INPUT_SELECTORS,
      SEND_BUTTON_SELECTORS,
      CHAT_TOGGLE_SELECTORS,
      CAPTION_REGION_SELECTORS,
    },
  };
});
