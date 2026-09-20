import { describe, it, expect, beforeEach, vi } from "vitest";
import { JSDOM } from "jsdom";

// meet.js is a classic (non-module) content script that assigns its API to
// globalThis.UsefulNoteMeet as a side effect. Import it for that effect.
import "../extension/src/meet.js";

const Meet = globalThis.UsefulNoteMeet;

describe("withAgentPrefix", () => {
  it("prepends the agent prefix", () => {
    expect(Meet.withAgentPrefix("hello")).toBe(`${Meet.AGENT_PREFIX}hello`);
  });

  it("does not double-prefix", () => {
    const once = Meet.withAgentPrefix("hello");
    expect(Meet.withAgentPrefix(once)).toBe(once);
  });

  it("does not double-prefix even without the trailing space", () => {
    expect(Meet.withAgentPrefix("🤖 UsefulNote:hi")).toBe("🤖 UsefulNote:hi");
  });

  it("returns empty for blank input", () => {
    expect(Meet.withAgentPrefix("   ")).toBe("");
    expect(Meet.withAgentPrefix("")).toBe("");
  });
});

describe("getMeetingCode", () => {
  it("extracts a valid meeting code", () => {
    expect(Meet.getMeetingCode("https://meet.google.com/abc-defg-hij")).toBe("abc-defg-hij");
  });

  it("handles query strings and trailing paths", () => {
    expect(Meet.getMeetingCode("https://meet.google.com/abc-defg-hij?authuser=0")).toBe(
      "abc-defg-hij",
    );
  });

  it("returns null for non-meeting Meet URLs", () => {
    expect(Meet.getMeetingCode("https://meet.google.com/")).toBeNull();
    expect(Meet.getMeetingCode("https://meet.google.com/landing")).toBeNull();
  });

  it("returns null for other hosts and garbage", () => {
    expect(Meet.getMeetingCode("https://example.com/abc-defg-hij")).toBeNull();
    expect(Meet.getMeetingCode("not a url")).toBeNull();
  });
});

describe("isInMeeting", () => {
  it("does not treat a meeting-code lobby as joined", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Ask to join"></button>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
  });

  it("detects the in-call leave control", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("does not treat the waiting room as joined even though it shows a hang-up control (UN-285)", () => {
    const dom = new JSDOM(`
      <html><body>
        <div><span>Please wait until a meeting host brings you into the call</span></div>
        <button aria-label="Leave call"></button>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
  });

  it.each([
    ["hidden attribute", '<div hidden><button aria-label="Leave call"></button></div>'],
    [
      "aria-hidden ancestor",
      '<div aria-hidden="true"><button aria-label="Leave call"></button></div>',
    ],
    [
      "display-none ancestor",
      '<div style="display:none"><button aria-label="Leave call"></button></div>',
    ],
    [
      "visibility-hidden ancestor",
      '<div style="visibility:hidden"><button aria-label="Leave call"></button></div>',
    ],
    [
      "content-visibility-hidden ancestor",
      '<div style="content-visibility:hidden"><button aria-label="Leave call"></button></div>',
    ],
    [
      "CSS-class-hidden ancestor",
      '<style>.retained-hidden{display:none}</style><div class="retained-hidden"><button aria-label="Leave call"></button></div>',
    ],
  ])("rejects a retained Leave control under a %s", (_label, body) => {
    const dom = new JSDOM(`<html><body>${body}</body></html>`);
    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
  });

  it("continues past a hidden retained Leave control to a visible one", () => {
    const dom = new JSDOM(`
      <html><body>
        <div aria-hidden="true"><button aria-label="Leave call"></button></div>
        <button aria-label="Leave call"></button>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("keeps a Leave control visible through a display-contents ancestor", () => {
    const dom = new JSDOM(`
      <html><body>
        <div style="display:contents"><button aria-label="Leave call"></button></div>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it.each([
    [
      "hidden host",
      (host) => {
        host.hidden = true;
      },
      false,
    ],
    [
      "aria-hidden host",
      (host) => {
        host.setAttribute("aria-hidden", " TRUE ");
      },
      false,
    ],
    ["visible host", () => {}, true],
  ])("walks through a %s for a shadow-root Leave candidate", (_label, configure, expected) => {
    const dom = new JSDOM('<html><body><div id="host"></div></body></html>');
    const host = dom.window.document.getElementById("host");
    configure(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<button aria-label="Leave call"></button>';
    const leave = shadow.querySelector("button");
    const selectorFacade = {
      querySelectorAll(selector) {
        return selector === Meet._selectors.IN_CALL_SELECTORS[0] ? [leave] : [];
      },
    };

    expect(Meet.isInMeeting(selectorFacade)).toBe(expected);
  });

  it("uses Chrome checkVisibility options when the API is available", () => {
    const dom = new JSDOM('<html><body><button aria-label="Leave call"></button></body></html>');
    const leave = dom.window.document.querySelector("button");
    leave.checkVisibility = vi.fn(() => false);

    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
    expect(leave.checkVisibility).toHaveBeenCalledWith({
      visibilityProperty: true,
      contentVisibilityAuto: true,
    });
  });

  it("lets a visible post-call state override a stale visible Leave control", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <main><h1>You've left the meeting</h1><button>Return to home screen</button></main>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
  });

  it("does not let a hidden post-call marker override a genuine visible Leave control", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <div aria-hidden="true"><button>Rejoin</button></div>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("does not let a lone visible Rejoin button override a genuine Leave control", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <main><button>Rejoin</button></main>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("does not let a heading without a visible post-call action override Leave", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <main><h1>You've left the meeting</h1></main>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("does not let a hidden post-call composite override a genuine Leave control", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <main style="display:none">
          <h1>You've left the meeting</h1>
          <button>Rejoin</button><button>Return to home screen</button>
        </main>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(true);
  });

  it("recognizes the visible post-call button pair without a heading", () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Leave call"></button>
        <main><button>Rejoin</button><button>Return to home screen</button></main>
      </body></html>
    `);
    expect(Meet.isInMeeting(dom.window.document)).toBe(false);
  });
});

function appendChatMessage(doc, text) {
  const message = doc.createElement("div");
  message.textContent = text;
  doc.getElementById("chatlog").append(message);
}

function meetChatDom({ deliverOnClick = true } = {}) {
  const dom = new JSDOM(`
    <html><body>
      <button aria-label="Chat with everyone"></button>
      <section aria-label="In-call messages">
        <div id="chatlog"></div>
        <textarea aria-label="Send a message to everyone"></textarea>
        <button aria-label="Send a message"></button>
      </section>
    </body></html>
  `);
  const doc = dom.window.document;
  // Provide the DOM globals meet.js relies on when running under jsdom.
  global.Event = dom.window.Event;
  global.KeyboardEvent = dom.window.KeyboardEvent;
  if (deliverOnClick) {
    doc
      .querySelector('button[aria-label="Send a message"]')
      .addEventListener("click", () => appendChatMessage(doc, doc.querySelector("textarea").value));
  }
  return doc;
}

describe("postChatMessage", () => {
  let doc;

  beforeEach(() => {
    doc = meetChatDom();
  });

  it("fills the input and clicks send", async () => {
    const input = doc.querySelector("textarea");
    const sendButton = doc.querySelector('button[aria-label="Send a message"]');
    const clickSpy = vi.fn();
    sendButton.addEventListener("click", clickSpy);

    const result = await Meet.postChatMessage(doc, "Hello from UsefulNote", { pollMs: 5 });

    expect(result).toEqual({ ok: true, method: "button" });
    expect(input.value).toBe("Hello from UsefulNote");
    expect(clickSpy).toHaveBeenCalledOnce();
  });

  it("waits for Meet to enable the send control after the composer updates", async () => {
    const input = doc.querySelector("textarea");
    const sendButton = doc.querySelector('button[aria-label="Send a message"]');
    sendButton.disabled = true;
    input.addEventListener("input", () => {
      setTimeout(() => {
        sendButton.disabled = false;
      }, 20);
    });

    const result = await Meet.postChatMessage(doc, "enabled after input", {
      openTimeoutMs: 200,
      pollMs: 5,
    });

    expect(result).toEqual({ ok: true, method: "button" });
    expect(input.value).toBe("enabled after input");
    expect(sendButton.disabled).toBe(false);
  });

  it("skips a hidden retained send control and clicks the visible one", async () => {
    const input = doc.querySelector("textarea");
    const visibleButton = doc.querySelector('button[aria-label="Send a message"]');
    const hiddenButton = doc.createElement("button");
    hiddenButton.setAttribute("aria-label", "Send a message");
    hiddenButton.hidden = true;
    visibleButton.before(hiddenButton);
    const hiddenClick = vi.fn();
    const visibleClick = vi.fn();
    hiddenButton.addEventListener("click", hiddenClick);
    visibleButton.addEventListener("click", visibleClick);

    const result = await Meet.postChatMessage(doc, "visible delivery", { pollMs: 5 });

    expect(result).toEqual({ ok: true, method: "button" });
    expect(input.value).toBe("visible delivery");
    expect(hiddenClick).not.toHaveBeenCalled();
    expect(visibleClick).toHaveBeenCalledOnce();
  });

  it("opens the chat panel and waits for the input to mount", async () => {
    const dom = new JSDOM(`
      <html><body>
        <button aria-label="Chat with everyone"></button>
      </body></html>
    `);
    const d = dom.window.document;
    global.Event = dom.window.Event;
    global.KeyboardEvent = dom.window.KeyboardEvent;

    // Simulate Meet mounting the chat panel a moment after the toggle is clicked.
    d.querySelector('button[aria-label="Chat with everyone"]').addEventListener("click", () => {
      setTimeout(() => {
        const ta = d.createElement("textarea");
        ta.setAttribute("aria-label", "Send a message to everyone");
        const btn = d.createElement("button");
        btn.setAttribute("aria-label", "Send a message");
        const chatlog = d.createElement("div");
        chatlog.id = "chatlog";
        btn.addEventListener("click", () => appendChatMessage(d, ta.value));
        d.body.append(chatlog, ta, btn);
      }, 50);
    });

    const result = await Meet.postChatMessage(d, "hi", { openTimeoutMs: 1000, pollMs: 20 });
    expect(result).toEqual({ ok: true, method: "button" });
    expect(d.querySelector("textarea").value).toBe("hi");
  });

  it("rejects empty text", async () => {
    expect(await Meet.postChatMessage(doc, "   ")).toEqual({ ok: false, reason: "empty_text" });
  });

  it("falls back to Enter when there is no send button", async () => {
    doc.querySelector('button[aria-label="Send a message"]').remove();
    const input = doc.querySelector("textarea");
    const keydownSpy = vi.fn();
    const keyupSpy = vi.fn();
    input.addEventListener("keydown", keydownSpy);
    input.addEventListener("keyup", keyupSpy);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") appendChatMessage(doc, input.value);
    });

    const result = await Meet.postChatMessage(doc, "hi", { pollMs: 5 });

    expect(result).toEqual({ ok: true, method: "enter" });
    expect(keydownSpy).toHaveBeenCalledOnce();
    expect(keyupSpy).toHaveBeenCalledOnce();
  });

  it("reports failure when text appears only in UsefulNote's panel", async () => {
    const d = meetChatDom({ deliverOnClick: false });
    const panel = d.createElement("div");
    panel.id = "usefulnote-stt-panel";
    panel.textContent = "🤖 UsefulNote: Here's the recap.";
    d.body.append(panel);

    await expect(
      Meet.postChatMessage(d, "🤖 UsefulNote: Here's the recap.", {
        confirmationTimeoutMs: 25,
        pollMs: 5,
      }),
    ).resolves.toEqual({
      ok: false,
      method: "button",
      reason: "chat_message_not_observed",
    });
  });

  it("does not accept a pre-existing identical message as a new delivery", async () => {
    const d = meetChatDom({ deliverOnClick: false });
    appendChatMessage(d, "same message");

    await expect(
      Meet.postChatMessage(d, "same message", { confirmationTimeoutMs: 25, pollMs: 5 }),
    ).resolves.toEqual({
      ok: false,
      method: "button",
      reason: "chat_message_not_observed",
    });
  });

  it("reports when no chat input can be found", async () => {
    const dom = new JSDOM("<html><body></body></html>");
    expect(await Meet.postChatMessage(dom.window.document, "hi", { openTimeoutMs: 100 })).toEqual({
      ok: false,
      reason: "no_chat_input",
    });
  });
});

describe("extractCaptionEntries", () => {
  it("separates the speaker from the spoken text and keeps the joined line", () => {
    const dom = new JSDOM(`
      <html><body>
        <div role="region" aria-label="Captions">
          <div><img alt=""><span>Alice</span><span>hello team, John start a tracker</span></div>
          <div><i class="material-symbols" aria-hidden="true">mic</i><span>Bob</span><span>hi there</span></div>
          <div><span>only one text child</span></div>
          <div><span>Yeah.</span><span>we can't ship that</span></div>
          <div><span>Sam Rivera</span><span>agreed</span></div>
          <button aria-label="Jump to the bottom">Jump to the bottom</button>
        </div>
      </body></html>
    `);
    expect(Meet.extractCaptionEntries(dom.window.document)).toEqual([
      {
        speaker: "Alice",
        text: "hello team, John start a tracker",
        line: "Alice hello team, John start a tracker",
      },
      { speaker: "Bob", text: "hi there", line: "Bob hi there" },
      { speaker: null, text: "only one text child", line: "only one text child" },
      // A sentence split across two nodes is speech, not a speaker name (review R9).
      { speaker: null, text: "Yeah. we can't ship that", line: "Yeah. we can't ship that" },
      { speaker: "Sam Rivera", text: "agreed", line: "Sam Rivera agreed" },
    ]);
    // The joined line matches what extractCaptions produces, so the merger sees the same strings.
    expect(Meet.extractCaptions(dom.window.document)).toEqual(
      Meet.extractCaptionEntries(dom.window.document).map((entry) => entry.line),
    );
  });

  it("returns an empty array when captions are off", () => {
    const dom = new JSDOM("<html><body></body></html>");
    expect(Meet.extractCaptionEntries(dom.window.document)).toEqual([]);
  });
});

describe("extractCaptions", () => {
  it("reads caption lines from separate rows (speaker + text joined)", () => {
    const dom = new JSDOM(`
      <html><body>
        <div role="region" aria-label="Captions">
          <div><span>Alice</span><span>hello team</span></div>
          <div><span>Bob</span><span>hi there</span></div>
        </div>
      </body></html>
    `);
    expect(Meet.extractCaptions(dom.window.document)).toEqual(["Alice hello team", "Bob hi there"]);
  });

  it("excludes the 'Jump to the bottom' button and icon subtrees", () => {
    const dom = new JSDOM(`
      <html><body>
        <div role="region" aria-label="Captions">
          <div><span>You</span><span>How are you? Yes, I'm fine.</span></div>
          <button aria-label="Jump to the bottom">
            <i class="google-symbols">arrow_downward</i>Jump to the bottom
          </button>
        </div>
      </body></html>
    `);
    expect(Meet.extractCaptions(dom.window.document)).toEqual(["You How are you? Yes, I'm fine."]);
  });

  it("ignores an icon nested inside a caption row", () => {
    const dom = new JSDOM(`
      <html><body>
        <div role="region" aria-label="Captions">
          <div><i class="material-symbols" aria-hidden="true">mic</i><span>Bob</span><span>hi</span></div>
        </div>
      </body></html>
    `);
    expect(Meet.extractCaptions(dom.window.document)).toEqual(["Bob hi"]);
  });

  it("returns an empty array when captions are off", () => {
    const dom = new JSDOM("<html><body></body></html>");
    expect(Meet.extractCaptions(dom.window.document)).toEqual([]);
  });
});
