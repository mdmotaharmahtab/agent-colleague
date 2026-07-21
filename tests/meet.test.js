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

function meetChatDom() {
  const dom = new JSDOM(`
    <html><body>
      <button aria-label="Chat with everyone"></button>
      <textarea aria-label="Send a message to everyone"></textarea>
      <button aria-label="Send a message"></button>
      <div id="chatlog"></div>
    </body></html>
  `);
  const doc = dom.window.document;
  // Provide the DOM globals meet.js relies on when running under jsdom.
  global.Event = dom.window.Event;
  global.KeyboardEvent = dom.window.KeyboardEvent;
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

    const result = await Meet.postChatMessage(doc, "Hello from UsefulNote");

    expect(result).toEqual({ ok: true, method: "button" });
    expect(input.value).toBe("Hello from UsefulNote");
    expect(clickSpy).toHaveBeenCalledOnce();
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
        d.body.append(ta, btn);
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

    const result = await Meet.postChatMessage(doc, "hi");

    expect(result).toEqual({ ok: true, method: "enter" });
    expect(keydownSpy).toHaveBeenCalledOnce();
    expect(keyupSpy).toHaveBeenCalledOnce();
  });

  it("reports when no chat input can be found", async () => {
    const dom = new JSDOM("<html><body></body></html>");
    expect(await Meet.postChatMessage(dom.window.document, "hi", { openTimeoutMs: 100 })).toEqual({
      ok: false,
      reason: "no_chat_input",
    });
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
