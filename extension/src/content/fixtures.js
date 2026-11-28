// The tasks the in-meeting panel offers and the test recordings (fixtures)
// each task can replay, with each recording's expected SHA-256. Also fills the
// panel's recording menu, where "Live meeting" means no recording at all.
(function () {
  "use strict";

  const DEFAULT_ACTION_FIXTURE_SHA256 =
    "6943600e01a5f095d08dc3a46eac38633e75cba43186f0becf77c85b219bcc30";
  const DEFAULT_SUMMARY_FIXTURE_SHA256 =
    "c4e59d3466c2515470a2933e9c7b561a42dc972a9ac1d5ff72e071024c9fc9d8";
  const UN276_SPENDING_FIXTURE_SHA256 =
    "4397be23a31b005f1fa8668d70b770995612c7c366baf04cce3780346b0c81a0";
  const UN276_NATURAL_SPENDING_FIXTURE_SHA256 =
    "db873acdc85d478c41eba2479c53287acaee4fff2b0bd6828670270eecf45bc2";
  const GENERAL_MEETING_FIXTURE_SHA256 =
    "fd1dc2d97f0da75cd48f9d22aea13e52960177d3bffb33f35fa284a8980fea20";

  const GENERAL_MEETING_TASK_KIND = "general_meeting_companion";
  const TASK_KINDS = new Set([
    "action_item",
    "meeting_summary",
    GENERAL_MEETING_TASK_KIND,
    "safe_local_tools",
  ]);
  const FIXTURE_CONTRACTS = Object.freeze({
    "natural-named-action-meeting-v2": Object.freeze({
      taskKind: "action_item",
      label: "Natural named action",
      sha256: DEFAULT_ACTION_FIXTURE_SHA256,
    }),
    "activation-named-resolved-v1": Object.freeze({
      taskKind: "action_item",
      label: "Named resolved",
      sha256: "40340955e268e5de12d47883407412963f51f2a31aa257e11582cacb56dbd78a",
    }),
    "activation-ambient-committed-v1": Object.freeze({
      taskKind: "action_item",
      label: "Ambient committed",
      sha256: "8ea24ff1029eb724e40cbd7becf2a51b4ad10596ea1204a3d5cccda9029a6592",
    }),
    "activation-named-unresolved-v1": Object.freeze({
      taskKind: "action_item",
      label: "Named unresolved",
      sha256: "d4fb88f4e26041efede7688fc7c983875725c7929574c957a146e2d030917460",
    }),
    "activation-non-action-bundle-v1": Object.freeze({
      taskKind: "action_item",
      label: "Non-action bundle",
      sha256: "15e8ab5bfd258579c3cf475a9a7dbcdad9773c56f382dfa45d6b35b03fe6d123",
    }),
    "natural-named-summary-meeting-v1": Object.freeze({
      taskKind: "meeting_summary",
      label: "Meeting summary",
      sha256: DEFAULT_SUMMARY_FIXTURE_SHA256,
    }),
    "un276-spending-model-plan-v1": Object.freeze({
      taskKind: "safe_local_tools",
      label: "Spending diagnostic",
      sha256: UN276_SPENDING_FIXTURE_SHA256,
    }),
    // Selectable candidate. It has not passed the listening check, so the
    // diagnostic plan above stays the default safe-local selection.
    "un276-natural-spending-v1": Object.freeze({
      taskKind: "safe_local_tools",
      label: "Natural spending (candidate)",
      sha256: UN276_NATURAL_SPENDING_FIXTURE_SHA256,
    }),
    "un007-elevenlabs-multiaction-clear-v3-selected": Object.freeze({
      taskKind: GENERAL_MEETING_TASK_KIND,
      label: "Provider-cost sprint",
      sha256: GENERAL_MEETING_FIXTURE_SHA256,
    }),
  });
  const DEFAULT_FIXTURE_IDS = Object.freeze({
    action_item: "natural-named-action-meeting-v2",
    meeting_summary: "natural-named-summary-meeting-v1",
    [GENERAL_MEETING_TASK_KIND]: "un007-elevenlabs-multiaction-clear-v3-selected",
    safe_local_tools: "un276-spending-model-plan-v1",
  });
  // The fixture menu's first choice for tasks that can run in a real meeting:
  // the session then carries no recording and John acts on what the room asks.
  // The meeting companion only works against a recording, so it has no such choice.
  const LIVE_MEETING_OPTION = "live";
  const LIVE_TASK_KINDS = new Set(["action_item", "meeting_summary", "safe_local_tools"]);

  function fixtureContract(fixtureId, taskKind) {
    const contract = FIXTURE_CONTRACTS[fixtureId];
    return contract?.taskKind === taskKind ? contract : null;
  }

  function setFixtureOptions(select, taskKind, preferredFixtureId = null) {
    if (!select || !TASK_KINDS.has(taskKind)) return null;
    const liveAvailable = LIVE_TASK_KINDS.has(taskKind);
    const selected = fixtureContract(preferredFixtureId, taskKind)
      ? preferredFixtureId
      : liveAvailable
        ? LIVE_MEETING_OPTION
        : DEFAULT_FIXTURE_IDS[taskKind];
    select.replaceChildren();
    if (liveAvailable) {
      const live = document.createElement("option");
      live.value = LIVE_MEETING_OPTION;
      live.textContent = "Live meeting";
      select.appendChild(live);
    }
    for (const [fixtureId, contract] of Object.entries(FIXTURE_CONTRACTS)) {
      if (contract.taskKind !== taskKind) continue;
      const option = document.createElement("option");
      option.value = fixtureId;
      option.textContent = contract.label;
      select.appendChild(option);
    }
    select.value = selected;
    return selected;
  }

  self.UsefulNoteFixtures = Object.freeze({
    GENERAL_MEETING_TASK_KIND,
    TASK_KINDS,
    FIXTURE_CONTRACTS,
    LIVE_MEETING_OPTION,
    fixtureContract,
    setFixtureOptions,
  });
})();
