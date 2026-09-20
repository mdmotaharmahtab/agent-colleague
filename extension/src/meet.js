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
  // A meeting-code URL is also used for Meet's lobby. Require an in-call
  // control before reporting that the user has actually joined.
  const IN_CALL_SELECTORS = [
    'button[aria-label*="Leave call" i]',
    '[role="button"][aria-label*="Leave call" i]',
    'button[data-tooltip*="Leave call" i]',
    '[role="button"][data-tooltip*="Leave call" i]',
  ];
  // Meet exposes no stable non-localized post-call attribute in the captured
  // page evidence. Keep the English fallback deliberately narrow: exact text
  // or aria-label matches on visible heading/status/button semantics only.
  const POST_CALL_STATE_GROUPS = [
    {
      kind: "heading",
      selector: 'h1, h2, [role="heading"], [role="status"]',
      labels: ["you've left the meeting", "you left the meeting", "the meeting has ended"],
    },
    {
      kind: "action",
      selector: 'button, [role="button"]',
      labels: ["rejoin", "return to home screen"],
    },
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
  // A caption row's leading part is a speaker name when it is short, has at
  // most five words, and carries no sentence punctuation (review R9).
  function _looksLikeSpeakerName(text) {
    if (typeof text !== "string") return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 80) return false;
    if (/[.!?,;:]$/.test(trimmed)) return false;
    return trimmed.split(/\s+/).length <= 5;
  }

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

  function _parentElementOrHost(el) {
    if (el.parentElement) {
      return el.parentElement;
    }
    const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : null;
    return rootNode && rootNode.host ? rootNode.host : null;
  }

  function _isVisibleElement(el) {
    if (!el || el.nodeType !== 1) {
      return false;
    }
    if (typeof el.checkVisibility === "function") {
      try {
        if (
          !el.checkVisibility({
            visibilityProperty: true,
            contentVisibilityAuto: true,
          })
        ) {
          return false;
        }
      } catch {
        // Attribute and computed-style checks below remain the fallback for
        // DOM implementations that do not support these Chrome options.
      }
    }
    for (let current = el; current && current.nodeType === 1;) {
      if (
        current.hidden ||
        current.hasAttribute("hidden") ||
        (current.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true"
      ) {
        return false;
      }
      const inlineStyle = current.style;
      if (
        inlineStyle &&
        (inlineStyle.display === "none" ||
          inlineStyle.visibility === "hidden" ||
          inlineStyle.visibility === "collapse" ||
          inlineStyle.contentVisibility === "hidden")
      ) {
        return false;
      }
      const view = current.ownerDocument && current.ownerDocument.defaultView;
      if (view && typeof view.getComputedStyle === "function") {
        const computed = view.getComputedStyle(current);
        if (
          computed.display === "none" ||
          computed.visibility === "hidden" ||
          computed.visibility === "collapse" ||
          computed.contentVisibility === "hidden"
        ) {
          return false;
        }
      }
      current = _parentElementOrHost(current);
    }
    return true;
  }

  function _firstVisibleMatch(doc, selectors) {
    for (const selector of selectors) {
      const matches = doc.querySelectorAll(selector);
      for (let i = 0; i < matches.length; i++) {
        if (_isVisibleElement(matches[i])) {
          return matches[i];
        }
      }
    }
    return null;
  }

  function _normalizedStateLabels(el) {
    const labels = [el.getAttribute("aria-label") || "", el.textContent || ""];
    return labels.map((value) => value.replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean);
  }

  function _hasVisiblePostCallState(doc) {
    let visibleHeading = false;
    const visibleActions = new Set();
    for (const group of POST_CALL_STATE_GROUPS) {
      const visibleLabels = new Set();
      const matches = doc.querySelectorAll(group.selector);
      for (let i = 0; i < matches.length; i++) {
        const el = matches[i];
        if (_isVisibleElement(el)) {
          for (const label of _normalizedStateLabels(el)) {
            visibleLabels.add(label);
          }
        }
      }
      if (group.kind === "heading") {
        visibleHeading = group.labels.some((label) => visibleLabels.has(label));
      } else {
        for (const label of group.labels) {
          if (visibleLabels.has(label)) {
            visibleActions.add(label);
          }
        }
      }
    }
    const actionLabels = POST_CALL_STATE_GROUPS.find((group) => group.kind === "action").labels;
    return (
      (visibleHeading && visibleActions.size > 0) ||
      actionLabels.every((label) => visibleActions.has(label))
    );
  }

  function findChatInput(doc) {
    return _firstVisibleMatch(doc, CHAT_INPUT_SELECTORS);
  }

  function findSendButton(doc) {
    return _firstVisibleMatch(doc, SEND_BUTTON_SELECTORS);
  }

  function _isEnabledControl(el) {
    return Boolean(
      el &&
      el.disabled !== true &&
      (el.getAttribute("aria-disabled") || "").trim().toLowerCase() !== "true",
    );
  }

  function findChatToggle(doc) {
    return _firstVisibleMatch(doc, CHAT_TOGGLE_SELECTORS);
  }

  // The waiting room shows a red hang-up control too; a guest who is asking to
  // join is not in the call until the host lets them in (UN-285).
  const WAITING_ROOM_TEXT_RE =
    /please wait until a meeting host brings you into the call|asking to join|when someone lets you in|someone will let you in soon|waiting for the host to let you in/i;

  function _hasVisibleWaitingRoomState(doc) {
    if (!doc.body || typeof doc.createTreeWalker !== "function") return false;
    const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */);
    let node;
    let seen = 0;
    while ((node = walker.nextNode()) && seen < 3000) {
      seen += 1;
      const text = node.textContent || "";
      if (text.length < 12 || !WAITING_ROOM_TEXT_RE.test(text)) continue;
      const parent = node.parentElement;
      if (parent && (typeof _isVisibleElement !== "function" || _isVisibleElement(parent))) {
        return true;
      }
    }
    return false;
  }

  function isInMeeting(doc) {
    if (!doc || _hasVisiblePostCallState(doc)) {
      return false;
    }
    if (!_firstVisibleMatch(doc, IN_CALL_SELECTORS)) return false;
    return !_hasVisibleWaitingRoomState(doc);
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

  function _normalizedText(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function _visibleExactMessageMatches(doc, text) {
    const expected = _normalizedText(text);
    if (!expected) {
      return [];
    }
    return Array.from(doc.querySelectorAll('div, span, p, li, [role="listitem"]')).filter(
      (element) =>
        !element.closest?.("#usefulnote-stt-panel") &&
        _isVisibleElement(element) &&
        _normalizedText(element.textContent) === expected,
    );
  }

  /**
   * Post a message into the Meet chat. Opens the chat panel if needed (waiting
   * for it to mount, since Meet inserts it asynchronously), fills the input, and
   * clicks send (falling back to pressing Enter). A click/key event is not
   * delivery proof: success requires a newly visible exact message outside
   * UsefulNote's own panel.
   * @param {Document} doc
   * @param {string} text
   * @param {{openTimeoutMs?: number, confirmationTimeoutMs?: number, pollMs?: number}} [options]
   * @returns {Promise<{ok: boolean, method?: string, reason?: string}>}
   */
  async function postChatMessage(doc, text, options) {
    const { openTimeoutMs = 2000, confirmationTimeoutMs = 5000, pollMs = 100 } = options || {};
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

    // Capture identities after filling the input so a contenteditable composer
    // cannot be mistaken for a newly delivered chat message.
    const matchesBeforeSend = new Set(_visibleExactMessageMatches(doc, text));

    let sendButton = findSendButton(doc);
    if (sendButton && !_isEnabledControl(sendButton)) {
      sendButton = await _waitFor(
        () => {
          const candidate = findSendButton(doc);
          return _isEnabledControl(candidate) ? candidate : null;
        },
        Math.min(openTimeoutMs, 1000),
        pollMs,
      );
    }
    let method;
    if (sendButton) {
      sendButton.click();
      method = "button";
    } else {
      _pressEnter(input);
      method = "enter";
    }

    const delivered = await _waitFor(
      () =>
        _visibleExactMessageMatches(doc, text).some((element) => !matchesBeforeSend.has(element)),
      confirmationTimeoutMs,
      pollMs,
    );
    return delivered
      ? { ok: true, method }
      : { ok: false, method, reason: "chat_message_not_observed" };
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

  /**
   * Structured captions: one entry per caption row with the speaker separated
   * from the spoken text. Meet renders a row as [avatar] [name] [text…]; when a
   * row has two or more text-bearing children the first is the speaker, else the
   * speaker is unknown. `line` equals the string extractCaptions would produce.
   * @returns {{speaker: string|null, text: string, line: string}[]}
   */
  function extractCaptionEntries(doc) {
    const region = _firstMatch(doc, CAPTION_REGION_SELECTORS);
    if (!region) {
      return [];
    }
    const rows = Array.from(region.children).filter((el) => !_isControlEl(el));
    const entries = [];
    for (const row of rows) {
      const parts = Array.from(row.childNodes || [])
        .map((node) =>
          node.nodeType === 3
            ? node.textContent.replace(/\s+/g, " ").trim()
            : node.nodeType === 1 && !_isControlEl(node)
              ? _visibleText(node)
              : "",
        )
        .filter(Boolean);
      const line = parts.join(" ").replace(/\s+/g, " ").trim();
      if (!line) continue;
      // The first part is a speaker name only when it reads like one: short,
      // few words, no sentence punctuation. A row split into two text nodes
      // ("Yeah." / "we can't ship that") is speech, not a name (review R9).
      if (parts.length >= 2 && _looksLikeSpeakerName(parts[0])) {
        entries.push({ speaker: parts[0], text: parts.slice(1).join(" ").trim(), line });
      } else {
        entries.push({ speaker: null, text: line, line });
      }
    }
    return entries;
  }

  return {
    getMeetingCode,
    AGENT_PREFIX,
    withAgentPrefix,
    findChatInput,
    findSendButton,
    findChatToggle,
    extractCaptionEntries,
    isInMeeting,
    postChatMessage,
    extractCaptions,
    _selectors: {
      CHAT_INPUT_SELECTORS,
      SEND_BUTTON_SELECTORS,
      CHAT_TOGGLE_SELECTORS,
      CAPTION_REGION_SELECTORS,
      IN_CALL_SELECTORS,
      POST_CALL_STATE_GROUPS,
    },
  };
});
