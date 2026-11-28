// Finding Meet's own visible buttons and reading their labels, for the code
// that clicks them: lobby admission and the scripted demo.
(function () {
  "use strict";

  function demoVisible(el) {
    return Boolean(
      el &&
      el.nodeType === 1 &&
      !el.hidden &&
      !el.hasAttribute("hidden") &&
      el.getAttribute("aria-hidden") !== "true" &&
      !el.disabled,
    );
  }

  function demoButtons() {
    return [...document.querySelectorAll('button, [role="button"]')].filter(demoVisible);
  }

  function demoButtonText(el) {
    // Meet renders icon ligatures ("add_to_queue") inside the button text.
    return (el.innerText || el.textContent || "")
      .replace(/\b[a-z]+(?:_[a-z]+)+\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function findDemoAriaButton(pattern) {
    return demoButtons().find((el) => pattern.test(el.getAttribute("aria-label") || "")) || null;
  }

  self.UsefulNoteMeetButtons = Object.freeze({
    demoVisible,
    demoButtons,
    demoButtonText,
    findDemoAriaButton,
  });
})();
