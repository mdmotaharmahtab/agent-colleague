// The scripted demo's steps inside the Meet tab. The background drives this tab
// through the same controls a person would use (join, prepare, configure, load,
// start, play, stop, leave) and gets a status report back after each one.
(function () {
  "use strict";

  const { demoButtons, demoButtonText, findDemoAriaButton } = self.UsefulNoteMeetButtons;

  function create(host, { testPanel, lobby }) {
    const { Meet, SOURCE_MARKER, currentMeetingCode, startConfiguredStt, stopConfiguredStt } = host;
    const {
      ENGINE_ID,
      TASK_KIND_ID,
      ACTION_FIXTURE_ID,
      DEV_RELOAD_CONTROL_ID,
      DEV_RELOAD_INPUT_ID,
      DEV_RELOAD_BUTTON_ID,
      DEV_FIXTURE_MODE_ID,
      DEV_FIXTURE_SHA_ID,
      DEV_FIXTURE_STATUS_ID,
    } = host.ids;
    const {
      updateFixtureControls,
      revealVisibleDevReload,
      prepareVisibleFixture,
      loadRepositoryFixture,
      playLoadedFixture,
    } = testPanel;
    const { lobbyStatus } = lobby;

    // --- One-action demo run -----------------------------------------------
    // The background orchestrator drives this tab through the same controls a
    // person would use: mute, join, prepare, configure, load, start, play, stop,
    // leave. Nothing here bypasses Meet; it clicks Meet's own buttons.
    const DEMO_JOIN_LABELS = [/^join here too$/i, /^join now$/i, /^ask to join$/i];

    function demoSleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function findDemoJoinButton() {
      const buttons = demoButtons();
      for (const pattern of DEMO_JOIN_LABELS) {
        const match = buttons.find((el) => pattern.test(demoButtonText(el)));
        if (match) return match;
      }
      return null;
    }

    function demoStatus(extra = {}) {
      return {
        ok: true,
        sourceMarker: SOURCE_MARKER,
        active: host.active,
        meetingCode: currentMeetingCode(),
        inMeeting: Meet.isInMeeting(document),
        sttStatus: host.sttStatus,
        bridge: host.bridgePage
          ? {
              mode: host.bridgePage.mode,
              state: host.bridgePage.state,
              fixtureLoaded: host.bridgePage.fixtureLoaded === true,
              error: host.bridgePage.error || null,
            }
          : null,
        fixtureStatus: (document.getElementById(DEV_FIXTURE_STATUS_ID)?.textContent || "").slice(
          0,
          200,
        ),
        ...lobbyStatus(),
        ...extra,
      };
    }

    function applyDemoSelections(message) {
      const setSelect = (id, value) => {
        if (typeof value !== "string") return true;
        const el = document.getElementById(id);
        if (!el) return false;
        el.value = value;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.value === value;
      };
      const results = [
        setSelect(ENGINE_ID, message.engineSetting),
        setSelect(TASK_KIND_ID, message.taskKind),
        setSelect(ACTION_FIXTURE_ID, message.fixtureId),
        setSelect(DEV_FIXTURE_MODE_ID, message.mode),
      ];
      const sha = document.getElementById(DEV_FIXTURE_SHA_ID);
      if (sha && typeof message.expectedSha256 === "string") {
        sha.value = message.expectedSha256;
        sha.dispatchEvent(new Event("input", { bubbles: true }));
        sha.dispatchEvent(new Event("change", { bubbles: true }));
      }
      updateFixtureControls();
      return results.every(Boolean);
    }

    // Best effort: click Meet's "Turn on captions" control when it is visible and
    // captions are off. Returns true when a click was made. Never throws.
    function enableMeetCaptions() {
      try {
        const button = findDemoAriaButton(/^turn on captions/i);
        if (!button) return false;
        button.click();
        return true;
      } catch {
        return false;
      }
    }

    async function demoJoin(message) {
      const wantMute = new Set(Array.isArray(message.mute) ? message.mute : []);
      const timeoutMs = Math.min(Math.max(Number(message.timeoutMs) || 75_000, 5_000), 180_000);
      const deadline = Date.now() + timeoutMs;
      let attempts = 0;
      let lastClickAt = 0;
      while (Date.now() < deadline) {
        if (Meet.isInMeeting(document)) {
          // The meeting record needs speaker names, which only Meet's captions
          // carry; the listening tab turns them on once it is in the call.
          if (message.captions === true) enableMeetCaptions();
          return demoStatus({ joined: true, attempts });
        }
        // When the browser cannot use a microphone or camera (locked screen,
        // no devices), Meet first asks to continue without them. The demo
        // needs neither: it listens through tab capture and speaks through the
        // audio bridge, so agree and move on to the pre-join card.
        const continueWithout = demoButtons().find((el) =>
          /continue without (microphone|camera)/i.test(demoButtonText(el)),
        );
        if (continueWithout) {
          continueWithout.click();
          await demoSleep(1_000);
          continue;
        }
        for (const control of ["microphone", "camera"]) {
          if (!wantMute.has(control)) continue;
          const button = findDemoAriaButton(new RegExp(`^turn off ${control}`, "i"));
          if (button) {
            button.click();
            await demoSleep(300);
          }
        }
        const join = findDemoJoinButton();
        if (join && Date.now() - lastClickAt > 15_000) {
          join.click();
          attempts += 1;
          lastClickAt = Date.now();
        }
        await demoSleep(1_000);
      }
      return demoStatus({
        joined: Meet.isInMeeting(document),
        attempts,
        error: "join_timeout",
        visibleButtons: demoButtons()
          .map((el) => demoButtonText(el) || el.getAttribute("aria-label") || "")
          .filter(Boolean)
          .slice(0, 16),
      });
    }

    async function handleDemoMessage(message) {
      switch (message.type) {
        case "DEMO_PING":
          return demoStatus();
        case "DEMO_JOIN":
          return demoJoin(message);
        case "DEMO_CONFIGURE":
          return demoStatus({ applied: applyDemoSelections(message) });
        case "DEMO_PREPARE": {
          const applied = applyDemoSelections(message);
          if (!applied) return demoStatus({ ok: false, error: "demo_selection_failed" });
          // The development controls appear only after the background confirms
          // a development install, so preparing waits until they are visible.
          const prepareWaitMs = Math.min(
            Math.max(Number(message.timeoutMs) || 20_000, 500),
            60_000,
          );
          const deadline = Date.now() + prepareWaitMs;
          let control = document.getElementById(DEV_RELOAD_CONTROL_ID);
          let revealAttempts = 0;
          while ((!host.active || !control || control.hidden) && Date.now() < deadline) {
            if (host.active && control?.hidden && revealAttempts < 4) {
              // The controls are revealed once at panel mount; ask again in case
              // that first status request raced the join.
              revealAttempts += 1;
              await revealVisibleDevReload(
                control,
                document.getElementById(DEV_RELOAD_INPUT_ID),
                document.getElementById(DEV_RELOAD_BUTTON_ID),
              );
            }
            await demoSleep(500);
            control = document.getElementById(DEV_RELOAD_CONTROL_ID);
          }
          if (!host.active || !control || control.hidden) {
            return demoStatus({
              ok: false,
              error: "dev_controls_unavailable",
              revealAttempts,
              controlPresent: Boolean(control),
            });
          }
          if (host.bridgePage && host.bridgePage.state !== "cleaned") {
            return demoStatus({ ok: false, error: "bridge_already_active" });
          }
          if (["starting", "running", "stopping"].includes(host.sttStatus)) {
            return demoStatus({ ok: false, error: "session_busy" });
          }
          // Respond first: prepare reloads the page and would drop the reply.
          setTimeout(() => prepareVisibleFixture(), 50);
          return demoStatus({ preparing: true });
        }
        case "DEMO_LOAD_FIXTURE":
          await loadRepositoryFixture();
          return demoStatus();
        case "DEMO_START": {
          const result = await startConfiguredStt({
            engineSetting: message.engineSetting,
            taskKind: message.taskKind,
            fixtureId: message.fixtureId,
          });
          return demoStatus({ started: result?.ok === true, error: result?.error || null });
        }
        case "DEMO_PLAY":
          await playLoadedFixture();
          return demoStatus();
        case "DEMO_STOP":
          await stopConfiguredStt();
          return demoStatus();
        case "DEMO_LEAVE": {
          const leave = findDemoAriaButton(/leave call/i);
          if (leave) leave.click();
          await demoSleep(500);
          return demoStatus({ left: Boolean(leave) });
        }
        default:
          return { ok: false, error: "demo_unknown_message" };
      }
    }

    return { handleDemoMessage };
  }

  self.UsefulNoteDemoDriver = Object.freeze({ create });
})();
