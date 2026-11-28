// The development part of the in-meeting panel: applying a source update by its
// marker, preparing this tab as the listener or the speaker of a test meeting,
// and loading and playing a test recording through the speaker bridge. Also
// relays the development requests that local test tools post into the page.
(function () {
  "use strict";

  const DEV_RELOAD_MARKER = "usefulnote-dev-reload-v1";
  const DEV_RELOAD_DIRECTION_IN = "controller-to-content";
  const DEV_RELOAD_DIRECTION_OUT = "content-to-controller";
  const DEV_RELOAD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
  const SOURCE_MARKER_RE = /^sha256:[a-f0-9]{64}$/;
  const DEV_RELOAD_TYPES = new Set([
    "DEV_RELOAD_STATUS",
    "DEV_RELOAD_ACTIVATE",
    "DEV_RELOAD_CONFIRM",
    "DEV_TAB_ACTIVATE",
  ]);
  const DEV_TAB_ACTIVATE_TARGETS = new Set(["self", "other"]);
  const DEV_RELOAD_ERRORS = new Set([
    "dev_reload_busy",
    "dev_reload_not_available",
    "dev_reload_not_development",
    "dev_reload_source_mismatch",
    "dev_reload_invalid_request",
    "dev_reload_activation_busy",
    "dev_reload_activation_expired",
    "dev_reload_activation_missing_or_used",
    "dev_tab_not_found",
  ]);

  const BRIDGE_MAX_WAV_BYTES = 24 * 1024 * 1024;
  const BRIDGE_WAV_CHUNK_BYTES = 48 * 1024;
  const BRIDGE_REQUEST_TIMEOUT_MS = 10000;

  const { FIXTURE_CONTRACTS, LIVE_MEETING_OPTION, fixtureContract } = self.UsefulNoteFixtures;

  // `host` is content.js's view of the page: its live state through getters,
  // and the constants and helpers this file shares with it.
  function create(host) {
    const {
      Meet,
      SOURCE_MARKER,
      BRIDGE_ACTIVATION_KEY,
      BRIDGE_ACTIVATION_MARKER,
      DEFAULT_BRIDGE_MAX_DURATION_MS,
      GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS,
      pendingFixtureRequests,
      sendRuntimeMessage,
      postBridgeMessage,
      currentMeetingCode,
    } = host;
    const {
      TASK_KIND_ID,
      ACTION_FIXTURE_ID,
      DEV_RELOAD_CONTROL_ID,
      DEV_RELOAD_INPUT_ID,
      DEV_RELOAD_BUTTON_ID,
      DEV_RELOAD_STATUS_ID,
      DEV_FIXTURE_MODE_ID,
      DEV_FIXTURE_SHA_ID,
      DEV_FIXTURE_PREPARE_ID,
      DEV_FIXTURE_FILE_ID,
      DEV_FIXTURE_LOAD_ID,
      DEV_FIXTURE_REPOSITORY_LOAD_ID,
      DEV_FIXTURE_PLAY_ID,
      DEV_FIXTURE_STATUS_ID,
    } = host.ids;
    let fixtureRequestSequence = 0;

    function newDevReloadRequestId() {
      return `visible-reload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    }

    function setVisibleDevReloadStatus(text, isError = false) {
      const status = document.getElementById(DEV_RELOAD_STATUS_ID);
      if (!status) return;
      status.textContent = text;
      status.style.color = isError ? "#f28b82" : "#bdc1c6";
    }

    function validDevReloadActivation(response, targetSourceMarker) {
      return Boolean(
        response?.ok === true &&
        response.backgroundSourceMarker === SOURCE_MARKER &&
        response.targetSourceMarker === targetSourceMarker &&
        DEV_RELOAD_REQUEST_ID_RE.test(response.activationId || "") &&
        /^[a-f0-9]{48}$/.test(response.activationToken || "") &&
        Number.isSafeInteger(response.expiresAt) &&
        response.expiresAt > Date.now(),
      );
    }

    async function applyVisibleDevReload() {
      const control = document.getElementById(DEV_RELOAD_CONTROL_ID);
      const input = document.getElementById(DEV_RELOAD_INPUT_ID);
      const button = document.getElementById(DEV_RELOAD_BUTTON_ID);
      if (!host.active || !control || control.hidden || !input || !button || button.disabled)
        return;

      const targetSourceMarker = input.value;
      if (!SOURCE_MARKER_RE.test(targetSourceMarker)) {
        setVisibleDevReloadStatus("Enter an exact sha256 source marker.", true);
        return;
      }
      if (targetSourceMarker === SOURCE_MARKER) {
        setVisibleDevReloadStatus("That source is already active.", true);
        return;
      }

      const requestId = newDevReloadRequestId();
      const meetingCode = host.currentCode;
      button.disabled = true;
      input.disabled = true;
      setVisibleDevReloadStatus("Starting development update…");
      const activation = await sendRuntimeMessage({
        type: "DEV_RELOAD_ACTIVATE",
        requestId,
        contentSourceMarker: SOURCE_MARKER,
        currentSourceMarker: SOURCE_MARKER,
        targetSourceMarker,
      });
      if (!validDevReloadActivation(activation, targetSourceMarker)) {
        button.disabled = false;
        input.disabled = false;
        setVisibleDevReloadStatus("Development update could not start.", true);
        return;
      }
      if (
        !host.active ||
        host.currentCode !== meetingCode ||
        !currentMeetingCode() ||
        !Meet.isInMeeting(document) ||
        document.getElementById(DEV_RELOAD_CONTROL_ID) !== control
      ) {
        return;
      }

      setVisibleDevReloadStatus("Confirming development update…");
      const confirmation = await sendRuntimeMessage({
        type: "DEV_RELOAD_CONFIRM",
        requestId,
        contentSourceMarker: SOURCE_MARKER,
        currentSourceMarker: SOURCE_MARKER,
        targetSourceMarker,
        activationId: activation.activationId,
        activationToken: activation.activationToken,
      });
      if (
        confirmation?.ok === true &&
        confirmation.backgroundSourceMarker === SOURCE_MARKER &&
        confirmation.targetSourceMarker === targetSourceMarker &&
        confirmation.activationId === activation.activationId
      ) {
        setVisibleDevReloadStatus("Update accepted. Reloading…");
        return;
      }
      button.disabled = false;
      input.disabled = false;
      setVisibleDevReloadStatus("Development update was not confirmed.", true);
    }

    async function revealVisibleDevReload(control, input, button) {
      const meetingCode = host.currentCode;
      const response = await sendRuntimeMessage({
        type: "DEV_RELOAD_STATUS",
        requestId: newDevReloadRequestId(),
        contentSourceMarker: SOURCE_MARKER,
      });
      if (
        response?.ok !== true ||
        response.backgroundSourceMarker !== SOURCE_MARKER ||
        !host.active ||
        host.currentCode !== meetingCode ||
        document.getElementById(DEV_RELOAD_CONTROL_ID) !== control
      ) {
        return;
      }
      control.hidden = false;
      input.disabled = false;
      button.disabled = false;
      updateFixtureControls();
    }

    function postDevReloadResponse(requestId, type, response) {
      const message = {
        marker: DEV_RELOAD_MARKER,
        direction: DEV_RELOAD_DIRECTION_OUT,
        type,
        requestId,
        ok: response?.ok === true,
        contentSourceMarker: SOURCE_MARKER,
      };
      if (SOURCE_MARKER_RE.test(response?.backgroundSourceMarker || "")) {
        message.backgroundSourceMarker = response.backgroundSourceMarker;
      }
      if (SOURCE_MARKER_RE.test(response?.targetSourceMarker || "")) {
        message.targetSourceMarker = response.targetSourceMarker;
      }
      if (host.bridgePage?.sourceMarker === SOURCE_MARKER) {
        message.mainBridgeSourceMarker = host.bridgePage.sourceMarker;
      }
      if (DEV_RELOAD_REQUEST_ID_RE.test(response?.activationId || "")) {
        message.activationId = response.activationId;
      }
      if (/^[a-f0-9]{48}$/.test(response?.activationToken || "")) {
        message.activationToken = response.activationToken;
      }
      if (Number.isSafeInteger(response?.expiresAt)) message.expiresAt = response.expiresAt;
      if (Number.isSafeInteger(response?.activatedTabId)) {
        message.activatedTabId = response.activatedTabId;
      }
      if (Number.isSafeInteger(response?.reloadAfterMs)) {
        message.reloadAfterMs = response.reloadAfterMs;
      }
      if (response?.ok !== true) {
        message.error = DEV_RELOAD_ERRORS.has(response?.error)
          ? response.error
          : "dev_reload_not_available";
      }
      window.postMessage(message, location.origin);
    }

    function validDevReloadWindowMessage(event) {
      const message = event?.data;
      // Tab activation is the one development request a Meet pre-join page may
      // make: Google Meet only finishes joining a visible tab, so a hidden
      // task tab must be able to front itself before it can be "in a meeting".
      const preJoinAllowed = message?.type === "DEV_TAB_ACTIVATE";
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        location.origin !== "https://meet.google.com" ||
        (!preJoinAllowed && !host.active) ||
        !currentMeetingCode() ||
        (!preJoinAllowed && !Meet.isInMeeting(document)) ||
        !message ||
        message.marker !== DEV_RELOAD_MARKER ||
        message.direction !== DEV_RELOAD_DIRECTION_IN ||
        !DEV_RELOAD_TYPES.has(message.type) ||
        !DEV_RELOAD_REQUEST_ID_RE.test(message.requestId || "")
      ) {
        return false;
      }
      if (message.type === "DEV_RELOAD_STATUS") return true;
      if (message.type === "DEV_TAB_ACTIVATE") return DEV_TAB_ACTIVATE_TARGETS.has(message.target);
      if (
        !SOURCE_MARKER_RE.test(message.currentSourceMarker || "") ||
        !SOURCE_MARKER_RE.test(message.targetSourceMarker || "")
      ) {
        return false;
      }
      if (message.type === "DEV_RELOAD_ACTIVATE") return true;
      return (
        DEV_RELOAD_REQUEST_ID_RE.test(message.activationId || "") &&
        /^[a-f0-9]{48}$/.test(message.activationToken || "")
      );
    }

    function handleDevReloadWindowMessage(event) {
      if (!validDevReloadWindowMessage(event)) return;
      const request = event.data;
      const runtimeMessage = {
        type: request.type,
        requestId: request.requestId,
        contentSourceMarker: SOURCE_MARKER,
      };
      if (request.type === "DEV_TAB_ACTIVATE") {
        runtimeMessage.target = request.target;
      } else if (request.type !== "DEV_RELOAD_STATUS") {
        runtimeMessage.currentSourceMarker = request.currentSourceMarker;
        runtimeMessage.targetSourceMarker = request.targetSourceMarker;
      }
      if (request.type === "DEV_RELOAD_CONFIRM") {
        runtimeMessage.activationId = request.activationId;
        runtimeMessage.activationToken = request.activationToken;
      }
      void sendRuntimeMessage(runtimeMessage).then((response) => {
        postDevReloadResponse(request.requestId, `${request.type}_RESULT`, response);
      });
    }

    function setFixtureStatus(text, isError = false) {
      const status = document.getElementById(DEV_FIXTURE_STATUS_ID);
      if (!status) return;
      status.textContent = text;
      status.style.color = isError ? "#f28b82" : "#bdc1c6";
    }

    function storedBridgeFixtureSelection() {
      let value;
      try {
        value = JSON.parse(sessionStorage.getItem(BRIDGE_ACTIVATION_KEY) || "null");
      } catch {
        return null;
      }
      const taskKind = value?.taskKind || "action_item";
      const fixtureId = value?.fixtureId || null;
      // A listener in a live meeting has no recording; a speaker always plays one.
      const recordingValid = fixtureId
        ? Boolean(fixtureContract(fixtureId, taskKind))
        : value?.mode === "listener";
      return value?.marker === BRIDGE_ACTIVATION_MARKER &&
        value.meetingPath === location.pathname &&
        Number.isFinite(value.expiresAt) &&
        value.expiresAt > Date.now() &&
        recordingValid
        ? { ...value, taskKind, fixtureId }
        : null;
    }

    function activeSpeakerActivation() {
      const value = storedBridgeFixtureSelection();
      const contract = value && fixtureContract(value.fixtureId, value.taskKind);
      return value?.mode === "speaker" &&
        value.runId === host.bridgePage?.runId &&
        value.expectedSha256 === contract?.sha256
        ? value
        : null;
    }

    function updateFixtureControls() {
      const mode = document.getElementById(DEV_FIXTURE_MODE_ID);
      const sha = document.getElementById(DEV_FIXTURE_SHA_ID);
      const prepare = document.getElementById(DEV_FIXTURE_PREPARE_ID);
      const file = document.getElementById(DEV_FIXTURE_FILE_ID);
      const load = document.getElementById(DEV_FIXTURE_LOAD_ID);
      const repositoryLoad = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
      const play = document.getElementById(DEV_FIXTURE_PLAY_ID);
      if (!mode || !sha || !prepare || !file || !load || !repositoryLoad || !play) return;

      const speaker = host.bridgePage?.mode === "speaker";
      const bridgeActive = Boolean(host.bridgePage && host.bridgePage.state !== "cleaned");
      sha.hidden = mode.value !== "speaker" && !speaker;
      prepare.disabled =
        bridgeActive || ["starting", "running", "stopping"].includes(host.sttStatus);
      file.hidden = !speaker;
      load.hidden = !speaker;
      repositoryLoad.hidden = !speaker;
      play.hidden = !speaker;
      file.disabled = !speaker || !["ready", "complete"].includes(host.bridgePage?.state);
      load.disabled = file.disabled || !file.files?.length;
      repositoryLoad.disabled = file.disabled;
      play.disabled =
        !speaker || host.bridgePage.fixtureLoaded !== true || host.bridgePage.state !== "ready";

      if (speaker && host.bridgePage.state === "complete") {
        setFixtureStatus("Conversation playback complete.");
      } else if (speaker && host.bridgePage.state === "running") {
        setFixtureStatus("Playing the conversation into this Meet participant…");
      } else if (speaker && host.bridgePage.error) {
        setFixtureStatus(`Fixture failed: ${host.bridgePage.error}.`, true);
      } else if (speaker && host.bridgePage.fixtureLoaded === true) {
        setFixtureStatus("Conversation loaded and ready to play.");
      } else if (speaker && host.bridgePage.state === "ready") {
        setFixtureStatus("Choose the test recording (WAV), then load it.");
      } else if (host.bridgePage?.mode === "listener") {
        setFixtureStatus("Listener bridge ready. Choose an action route and press Start.");
      }
    }

    function prepareVisibleFixture() {
      const control = document.getElementById(DEV_RELOAD_CONTROL_ID);
      const mode = document.getElementById(DEV_FIXTURE_MODE_ID)?.value;
      const taskKind = document.getElementById(TASK_KIND_ID)?.value || "action_item";
      const selection = document.getElementById(ACTION_FIXTURE_ID)?.value || LIVE_MEETING_OPTION;
      const fixtureId = selection === LIVE_MEETING_OPTION ? null : selection;
      const selectedFixture = fixtureContract(fixtureId, taskKind);
      const sha = document.getElementById(DEV_FIXTURE_SHA_ID)?.value.trim().toLowerCase();
      if (
        !host.active ||
        !control ||
        control.hidden ||
        !["listener", "speaker"].includes(mode) ||
        (fixtureId ? !selectedFixture : mode === "speaker") ||
        ["starting", "running", "stopping"].includes(host.sttStatus)
      ) {
        setFixtureStatus("The fixture cannot be prepared while this tab is busy.", true);
        return;
      }
      if (host.bridgePage && host.bridgePage.state !== "cleaned") {
        setFixtureStatus("This tab already has an active fixture role.", true);
        return;
      }
      if (mode === "speaker" && sha !== selectedFixture.sha256) {
        setFixtureStatus("The WAV SHA-256 does not match the selected task fixture.", true);
        return;
      }
      const runId = `visible-${mode}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const activation = {
        marker: BRIDGE_ACTIVATION_MARKER,
        runId,
        mode,
        expiresAt: Date.now() + 10 * 60 * 1000,
        meetingPath: location.pathname,
        maxDurationMs: ["general_meeting_companion", "safe_local_tools"].includes(taskKind)
          ? GENERAL_COMPANION_BRIDGE_MAX_DURATION_MS
          : DEFAULT_BRIDGE_MAX_DURATION_MS,
        taskKind,
        ...(fixtureId ? { fixtureId } : {}),
        ...(mode === "speaker" ? { expectedSha256: sha } : {}),
      };
      try {
        sessionStorage.setItem(BRIDGE_ACTIVATION_KEY, JSON.stringify(activation));
      } catch {
        setFixtureStatus("Meet could not retain the fixture role for reload.", true);
        return;
      }
      setFixtureStatus(`Preparing this tab as the ${mode}; reloading Meet…`);
      location.reload();
    }

    function bytesToBase64(bytes) {
      let binary = "";
      for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]);
      }
      return btoa(binary);
    }

    async function sha256Hex(bytes) {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      );
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    }

    function requestSpeakerBridge(type, fields = {}) {
      if (
        !host.bridgePage ||
        host.bridgePage.mode !== "speaker" ||
        host.bridgePage.cleanupRequested
      ) {
        return Promise.resolve({ ok: false, error: "bridge_not_ready" });
      }
      const requestId = `fixture-${Date.now().toString(36)}-${++fixtureRequestSequence}`;
      return new Promise((resolve) => {
        const timeout = setTimeout(() => {
          pendingFixtureRequests.delete(requestId);
          resolve({ ok: false, error: "bridge_request_timeout" });
        }, BRIDGE_REQUEST_TIMEOUT_MS);
        pendingFixtureRequests.set(requestId, { resolve, timeout });
        postBridgeMessage({
          type,
          requestId,
          runId: host.bridgePage.runId,
          mode: "speaker",
          ...fields,
        });
      });
    }

    async function loadFixtureBytes(bytes, activation) {
      const loadButton = document.getElementById(DEV_FIXTURE_LOAD_ID);
      const repositoryLoadButton = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
      const playButton = document.getElementById(DEV_FIXTURE_PLAY_ID);
      if (loadButton) loadButton.disabled = true;
      if (repositoryLoadButton) repositoryLoadButton.disabled = true;
      if (playButton) playButton.disabled = true;
      setFixtureStatus("Verifying and loading the conversation…");
      try {
        const actualSha256 = await sha256Hex(bytes);
        if (actualSha256 !== activation.expectedSha256) {
          throw new Error("audio_hash_mismatch");
        }
        let sequence = 0;
        for (let offset = 0; offset < bytes.length; offset += BRIDGE_WAV_CHUNK_BYTES) {
          sequence += 1;
          const response = await requestSpeakerBridge("BRIDGE_SPEAKER_CHUNK", {
            sequence,
            wavBase64: bytesToBase64(bytes.subarray(offset, offset + BRIDGE_WAV_CHUNK_BYTES)),
          });
          if (!response?.ok) throw new Error(response?.error || "audio_load_failed");
        }
        const finish = await requestSpeakerBridge("BRIDGE_SPEAKER_FINISH", {
          finalSequence: sequence,
        });
        if (!finish?.ok) throw new Error(finish?.error || "audio_load_failed");
        host.bridgePage.fixtureLoaded = true;
        host.bridgePage.state = "ready";
        setFixtureStatus("Conversation loaded and ready to play.");
      } catch (error) {
        const reason = /^[a-z0-9_]{1,64}$/.test(error?.message || "")
          ? error.message
          : "audio_load_failed";
        host.bridgePage.fixtureLoaded = false;
        setFixtureStatus(`Fixture load failed: ${reason}.`, true);
      } finally {
        updateFixtureControls();
      }
    }

    async function loadSelectedFixture() {
      const fileInput = document.getElementById(DEV_FIXTURE_FILE_ID);
      const file = fileInput?.files?.[0];
      const activation = activeSpeakerActivation();
      if (!file || !activation || !host.bridgePage || host.bridgePage.state !== "ready") {
        setFixtureStatus("Choose the test recording after the speaker bridge is ready.", true);
        return;
      }
      if (file.size < 44 || file.size > BRIDGE_MAX_WAV_BYTES) {
        setFixtureStatus("The selected WAV size is outside the supported fixture limit.", true);
        return;
      }
      try {
        await loadFixtureBytes(new Uint8Array(await file.arrayBuffer()), activation);
      } catch {
        setFixtureStatus("The selected WAV could not be read.", true);
        updateFixtureControls();
      }
    }

    function decodeFixtureBase64(value) {
      if (
        typeof value !== "string" ||
        !value ||
        value.length > Math.ceil((BRIDGE_MAX_WAV_BYTES * 4) / 3) + 4 ||
        value.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
      ) {
        return null;
      }
      try {
        const binary = atob(value);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
      } catch {
        return null;
      }
    }

    async function loadRepositoryFixture() {
      const activation = activeSpeakerActivation();
      if (!activation || !host.bridgePage || host.bridgePage.state !== "ready") {
        setFixtureStatus("Prepare the speaker bridge before loading the repository fixture.", true);
        return;
      }
      const repositoryLoadButton = document.getElementById(DEV_FIXTURE_REPOSITORY_LOAD_ID);
      if (repositoryLoadButton) repositoryLoadButton.disabled = true;
      setFixtureStatus("Loading the hash-bound repository conversation…");
      const response = await sendRuntimeMessage({
        type: "DEV_ACTION_FIXTURE_GET",
        taskKind: activation.taskKind,
        fixtureId: activation.fixtureId,
        contentSourceMarker: SOURCE_MARKER,
        expectedSha256: activation.expectedSha256,
        runId: host.bridgePage.runId,
      });
      const bytes = decodeFixtureBase64(response?.wavBase64);
      if (
        response?.ok !== true ||
        response.sourceMarker !== SOURCE_MARKER ||
        response.taskKind !== activation.taskKind ||
        response.fixtureId !== activation.fixtureId ||
        response.sha256 !== activation.expectedSha256 ||
        !Number.isSafeInteger(response.bytes) ||
        response.bytes !== bytes?.length ||
        response.bytes < 44 ||
        response.bytes > BRIDGE_MAX_WAV_BYTES
      ) {
        setFixtureStatus(
          `Repository fixture unavailable: ${response?.error || "invalid_bytes"}.`,
          true,
        );
        updateFixtureControls();
        return;
      }
      await loadFixtureBytes(bytes, activation);
    }

    async function playLoadedFixture() {
      if (
        !host.bridgePage ||
        host.bridgePage.mode !== "speaker" ||
        host.bridgePage.fixtureLoaded !== true
      ) {
        setFixtureStatus("Load the test recording before playing it.", true);
        return;
      }
      const playButton = document.getElementById(DEV_FIXTURE_PLAY_ID);
      if (playButton) playButton.disabled = true;
      setFixtureStatus("Starting conversation playback…");
      const response = await requestSpeakerBridge("BRIDGE_SPEAKER_START");
      if (!response?.ok) {
        setFixtureStatus(`Fixture could not start: ${response?.error || "bridge_failed"}.`, true);
        updateFixtureControls();
      }
    }

    // The panel's development section, placed under the task and recording menus.
    function buildDevControls(actionFixture) {
      const devReload = document.createElement("div");
      devReload.id = DEV_RELOAD_CONTROL_ID;
      devReload.hidden = true;
      devReload.style.marginTop = "8px";
      const devReloadInput = document.createElement("input");
      devReloadInput.id = DEV_RELOAD_INPUT_ID;
      devReloadInput.type = "text";
      devReloadInput.disabled = true;
      devReloadInput.maxLength = 71;
      devReloadInput.autocomplete = "off";
      devReloadInput.spellcheck = false;
      devReloadInput.setAttribute("aria-label", "Target extension source marker");
      devReloadInput.placeholder = "sha256:…";
      devReloadInput.style.width = "100%";
      const devReloadButton = document.createElement("button");
      devReloadButton.id = DEV_RELOAD_BUTTON_ID;
      devReloadButton.type = "button";
      devReloadButton.disabled = true;
      devReloadButton.textContent = "Apply development update";
      devReloadButton.style.marginTop = "4px";
      devReloadButton.addEventListener("click", () => void applyVisibleDevReload());
      const devReloadStatus = document.createElement("div");
      devReloadStatus.id = DEV_RELOAD_STATUS_ID;
      devReloadStatus.setAttribute("role", "status");
      devReloadStatus.setAttribute("aria-live", "polite");
      Object.assign(devReloadStatus.style, {
        marginTop: "4px",
        color: "#bdc1c6",
        font: "400 10px/1.3 Roboto, Arial, sans-serif",
      });
      devReload.appendChild(devReloadInput);
      devReload.appendChild(devReloadButton);
      devReload.appendChild(devReloadStatus);

      const devSourceMarker = document.createElement("div");
      devSourceMarker.textContent = `Loaded extension source: ${SOURCE_MARKER}. Automatic development updates are checked while idle.`;
      devSourceMarker.setAttribute("aria-label", `Loaded extension source ${SOURCE_MARKER}`);
      Object.assign(devSourceMarker.style, {
        marginTop: "8px",
        overflowWrap: "anywhere",
        color: "#bdc1c6",
        font: "400 9px/1.25 Roboto, Arial, sans-serif",
      });
      const fixtureMode = document.createElement("select");
      fixtureMode.id = DEV_FIXTURE_MODE_ID;
      fixtureMode.setAttribute("aria-label", "Real Meet fixture role");
      fixtureMode.style.marginTop = "6px";
      for (const [value, label] of [
        ["listener", "Listener (runs UsefulNote)"],
        ["speaker", "Speaker (plays conversation)"],
      ]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        fixtureMode.appendChild(option);
      }
      const fixtureSha = document.createElement("input");
      fixtureSha.id = DEV_FIXTURE_SHA_ID;
      fixtureSha.type = "text";
      fixtureSha.maxLength = 64;
      fixtureSha.autocomplete = "off";
      fixtureSha.spellcheck = false;
      fixtureSha.value = FIXTURE_CONTRACTS[actionFixture.value]?.sha256 || "";
      fixtureSha.setAttribute("aria-label", "Expected WAV SHA-256");
      fixtureSha.style.width = "100%";
      const fixturePrepare = document.createElement("button");
      fixturePrepare.id = DEV_FIXTURE_PREPARE_ID;
      fixturePrepare.type = "button";
      fixturePrepare.textContent = "Prepare this Meet tab";
      fixturePrepare.style.marginTop = "4px";
      fixturePrepare.addEventListener("click", prepareVisibleFixture);
      const fixtureFile = document.createElement("input");
      fixtureFile.id = DEV_FIXTURE_FILE_ID;
      fixtureFile.type = "file";
      fixtureFile.accept = ".wav,audio/wav";
      fixtureFile.setAttribute("aria-label", "Test recording (WAV)");
      fixtureFile.hidden = true;
      fixtureFile.style.marginTop = "6px";
      const fixtureLoad = document.createElement("button");
      fixtureLoad.id = DEV_FIXTURE_LOAD_ID;
      fixtureLoad.type = "button";
      fixtureLoad.textContent = "Load conversation";
      fixtureLoad.hidden = true;
      fixtureLoad.disabled = true;
      fixtureLoad.style.marginTop = "4px";
      fixtureLoad.addEventListener("click", () => void loadSelectedFixture());
      const fixtureRepositoryLoad = document.createElement("button");
      fixtureRepositoryLoad.id = DEV_FIXTURE_REPOSITORY_LOAD_ID;
      fixtureRepositoryLoad.type = "button";
      fixtureRepositoryLoad.textContent = "Load repository conversation";
      fixtureRepositoryLoad.hidden = true;
      fixtureRepositoryLoad.disabled = true;
      fixtureRepositoryLoad.style.margin = "4px 0 0 4px";
      fixtureRepositoryLoad.addEventListener("click", () => void loadRepositoryFixture());
      const fixturePlay = document.createElement("button");
      fixturePlay.id = DEV_FIXTURE_PLAY_ID;
      fixturePlay.type = "button";
      fixturePlay.textContent = "Play conversation in Meet";
      fixturePlay.hidden = true;
      fixturePlay.disabled = true;
      fixturePlay.style.margin = "4px 0 0 4px";
      fixturePlay.addEventListener("click", () => void playLoadedFixture());
      const fixtureStatus = document.createElement("div");
      fixtureStatus.id = DEV_FIXTURE_STATUS_ID;
      fixtureStatus.setAttribute("role", "status");
      fixtureStatus.setAttribute("aria-live", "polite");
      fixtureStatus.textContent =
        "Prepare a listener or speaker tab for an end-to-end Meet fixture.";
      Object.assign(fixtureStatus.style, {
        marginTop: "4px",
        color: "#bdc1c6",
        font: "400 10px/1.3 Roboto, Arial, sans-serif",
      });
      fixtureMode.addEventListener("change", updateFixtureControls);
      fixtureFile.addEventListener("change", updateFixtureControls);
      devReload.appendChild(devSourceMarker);
      devReload.appendChild(fixtureMode);
      devReload.appendChild(fixtureSha);
      devReload.appendChild(fixturePrepare);
      devReload.appendChild(fixtureFile);
      devReload.appendChild(fixtureLoad);
      devReload.appendChild(fixtureRepositoryLoad);
      devReload.appendChild(fixturePlay);
      devReload.appendChild(fixtureStatus);
      return { devReload, devReloadInput, devReloadButton };
    }

    return {
      buildDevControls,
      revealVisibleDevReload,
      handleDevReloadWindowMessage,
      setFixtureStatus,
      storedBridgeFixtureSelection,
      updateFixtureControls,
      prepareVisibleFixture,
      loadRepositoryFixture,
      playLoadedFixture,
    };
  }

  self.UsefulNoteTestPanel = Object.freeze({ create });
})();
