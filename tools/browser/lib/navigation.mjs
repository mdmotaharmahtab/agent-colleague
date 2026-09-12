import { validateNavigationUrl } from "./runtime.mjs";

export async function navigateApprovedPage(page, input) {
  const url = validateNavigationUrl(input);
  try {
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
  } catch {
    throw new Error("Navigation failed for the approved target.");
  }
  await page.bringToFront();
  return url;
}
