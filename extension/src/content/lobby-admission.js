// Admitting invited teammates from the Meet lobby when this tab is the host:
// spots "<name> wants to join", asks the background whether that name is a
// teammate the user brought in, and only then clicks Admit.
(function () {
  "use strict";

  const { demoVisible, demoButtons, demoButtonText } = self.UsefulNoteMeetButtons;

  function create(host) {
    const { Meet, sendRuntimeMessage } = host;

    // When this tab is the host and Meet shows "<name> wants to join", ask the
    // background whether that name is a teammate the user brought in
    // from the dashboard (knocking from its own seat). Only then click Admit.
    const LOBBY_KNOCK_RE = /wants to join|asking to join|would like to join|is knocking/i;
    const LOBBY_REQUEST_RE =
      /^(.{1,80}?)\s+(?:wants to join|is asking to join|would like to join|is knocking)\b/i;
    // Diagnostic: what the last scan of this page saw, and
    // every knock-like text or label seen since the page loaded.
    let lastLobbyScan = null;
    const lobbyKnockHistory = [];
    const LOBBY_RECHECK_MS = 15_000;
    const lobbyHandledAt = new Map();
    const lobbyAdmitted = [];
    let lobbyCheckInFlight = false;

    // Meet tells the host only "Someone wants to join this call. Use 'People' to
    // admit or deny." The name and the Admit button live in the People panel, so
    // the plugin opens that panel when it sees the notice and admits from there.
    let lastPeopleOpenAt = 0;

    function openPeoplePanel() {
      if (Date.now() - lastPeopleOpenAt < 8_000) return false;
      const buttons = demoButtons();
      // Meet's People control carries no label: it is the button showing only
      // the participant count, beside "Chat with everyone" and "Meeting tools".
      const labelled = buttons.find((el) =>
        /^(people|show everyone|participants)\b/i.test(
          `${el.getAttribute("aria-label") || ""} ${demoButtonText(el)}`.trim(),
        ),
      );
      const anchor = buttons.find((el) =>
        /^(chat with everyone|meeting tools|meeting details)/i.test(
          el.getAttribute("aria-label") || "",
        ),
      );
      let counted = null;
      for (
        let scope = anchor?.parentElement, depth = 0;
        scope && depth < 4 && !counted;
        depth++, scope = scope.parentElement
      ) {
        counted =
          [...scope.querySelectorAll('button, [role="button"]')].find(
            (el) => demoVisible(el) && /^\d{1,3}$/.test(demoButtonText(el)),
          ) || null;
      }
      const button =
        labelled || counted || buttons.find((el) => /^\d{1,3}$/.test(demoButtonText(el))) || null;
      if (!button) return false;
      lastPeopleOpenAt = Date.now();
      button.click();
      return true;
    }

    // The waiting row in the People panel: avatar, the name, then "Deny entry"
    // and "Admit". Strip the control words and what is left is the name.
    // Words that belong to the row's controls and their tooltips, never to a name.
    const LOBBY_ROW_CONTROL_RE =
      /^(more actions|more options|admit( all)?|deny( entry| all)?|view all|waiting( to join)?|in this call|in the call|contributors|\d{1,3})$/i;
    let lastAdmitRowPieces = [];

    function admitRowName(button) {
      let container = button.parentElement;
      const seenPieces = [];
      for (let depth = 0; container && depth < 6; depth++, container = container.parentElement) {
        // Only text outside the row's own controls counts as the name. Meet keeps
        // each control's tooltip ("More actions") as plain text beside the
        // control, so tooltip text and control words are skipped too.
        const parts = [];
        const walker = document.createTreeWalker(container, 4);
        let textNode;
        while ((textNode = walker.nextNode())) {
          const owner = textNode.parentElement;
          if (
            !owner ||
            owner.closest('button, [role="button"], [role="tooltip"], [aria-hidden="true"]')
          ) {
            continue;
          }
          const piece = (textNode.textContent || "").replace(/\s+/g, " ").trim();
          if (piece && !LOBBY_ROW_CONTROL_RE.test(piece)) parts.push(piece);
        }
        if (seenPieces.length < 8) seenPieces.push(...parts.slice(0, 4).map((p) => p.slice(0, 40)));
        const text = parts.join(" ").replace(/\s+/g, " ").trim();
        // A notice like "John wants to join" is handled by the notice path above.
        if (LOBBY_KNOCK_RE.test(text)) break;
        if (text && text.length <= 80) {
          lastAdmitRowPieces = seenPieces;
          return text.replace(/\s*\((?:guest|external)\)\s*$/i, "");
        }
        if (text.length > 80) break;
      }
      lastAdmitRowPieces = seenPieces;
      return null;
    }

    function findLobbyRequests() {
      const requests = [];
      if (!document.body) return requests;
      // 4 is NodeFilter.SHOW_TEXT; the constant object is not always in scope.
      const walker = document.createTreeWalker(document.body, 4);
      let node;
      let seen = 0;
      let noticeSeen = false;
      const snippets = [];
      // Meet's page carries thousands of text nodes; the notice sits late in the
      // tree, so the walk must be generous.
      while ((node = walker.nextNode()) && seen < 8000) {
        seen += 1;
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (!LOBBY_KNOCK_RE.test(text)) continue;
        noticeSeen = true;
        if (snippets.length < 4) snippets.push(text.slice(0, 120));
        // Older layout: "<name> wants to join this call" next to an Admit button.
        let container = node.parentElement;
        let admitButton = null;
        let name = null;
        for (
          let depth = 0;
          container && depth < 8 && !(name && admitButton);
          depth++, container = container.parentElement
        ) {
          const whole = (container.innerText || container.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          const match = LOBBY_REQUEST_RE.exec(whole);
          if (match && !name) {
            name = match[1].replace(/\s*\((?:guest|external)\)\s*$/i, "").trim() || null;
          }
          admitButton ||=
            [...container.querySelectorAll('button, [role="button"]')].find((el) =>
              /^admit$/i.test((el.innerText || el.textContent || "").trim()),
            ) || null;
        }
        if (name && admitButton && !requests.some((r) => r.name === name)) {
          requests.push({ name, admitButton });
        }
      }
      // Current layout: one Admit button per waiting person inside the People panel.
      const admitButtons = demoButtons().filter((el) => {
        const text = demoButtonText(el);
        const label = el.getAttribute("aria-label") || "";
        return /^admit$/i.test(text) || (/^admit\b/i.test(label) && !/admit all/i.test(label));
      });
      for (const button of admitButtons) {
        const name = admitRowName(button);
        if (name && !requests.some((r) => r.name === name)) {
          requests.push({ name, admitButton: button });
        }
      }
      const openedPeople = noticeSeen && !admitButtons.length ? openPeoplePanel() : false;
      lastLobbyScan = {
        at: Date.now(),
        textNodes: seen,
        knocks: snippets,
        admitButtons: admitButtons.length,
        openedPeople,
        requests: requests.map((r) => r.name),
        // What the last Admit row's text looked like, for diagnosing a wrong name.
        rowPieces: admitButtons.length ? lastAdmitRowPieces.slice(0, 8) : [],
      };
      if (snippets.length || admitButtons.length || openedPeople) {
        const entry = {
          at: Date.now(),
          knocks: snippets,
          admitButtons: admitButtons.length,
          openedPeople,
          requests: requests.map((r) => r.name),
        };
        // Keep one entry per change of picture, not one per scan, so the first
        // knock is still in the history when the meeting ends.
        const last = lobbyKnockHistory.at(-1);
        const same =
          last &&
          JSON.stringify([last.knocks, last.admitButtons, last.openedPeople, last.requests]) ===
            JSON.stringify([entry.knocks, entry.admitButtons, entry.openedPeople, entry.requests]);
        if (same) last.until = entry.at;
        else {
          lobbyKnockHistory.push(entry);
          if (lobbyKnockHistory.length > 24) lobbyKnockHistory.splice(12, 1);
        }
      }
      return requests;
    }

    async function processLobbyRequests() {
      if (lobbyCheckInFlight || !Meet.isInMeeting(document)) return;
      const requests = findLobbyRequests();
      const now = Date.now();
      const fresh = requests.filter(
        (r) => now - (lobbyHandledAt.get(r.name.toLowerCase()) || 0) > LOBBY_RECHECK_MS,
      );
      if (!fresh.length) return;
      lobbyCheckInFlight = true;
      try {
        const response = await sendRuntimeMessage({
          type: "LOBBY_REQUEST",
          names: fresh.map((r) => r.name),
        });
        const admit = new Set(
          (Array.isArray(response?.admit) ? response.admit : []).map((n) =>
            String(n).toLowerCase(),
          ),
        );
        for (const request of fresh) {
          lobbyHandledAt.set(request.name.toLowerCase(), Date.now());
          if (!admit.has(request.name.toLowerCase())) continue;
          request.admitButton.click();
          lobbyAdmitted.push({ name: request.name, atMs: Date.now() });
          if (lobbyAdmitted.length > 20) lobbyAdmitted.shift();
        }
      } catch {
        // Best effort: the next page change tries again.
      } finally {
        lobbyCheckInFlight = false;
      }
    }

    // What the scripted demo reports about the lobby.
    function lobbyStatus() {
      return {
        lobbyAdmitted: lobbyAdmitted.slice(-5),
        lobbyScan: lastLobbyScan,
        lobbyKnockHistory: lobbyKnockHistory.slice(-12),
      };
    }

    return { processLobbyRequests, lobbyStatus };
  }

  self.UsefulNoteLobbyAdmission = Object.freeze({ create });
})();
