/**
 * Generate the extension's PNG icons (16/32/48/128) from a simple template.
 * Run once (or when the icon design changes): `node scripts/make-icons.mjs`.
 */
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import puppeteer from "puppeteer-core";

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(__dirname, "..", "extension", "icons");
mkdirSync(iconsDir, { recursive: true });

const CHROME = process.env.CHROME_PATH || "/usr/local/bin/google-chrome";
const SIZES = [16, 32, 48, 128];

function html(size) {
  const radius = Math.round(size * 0.22);
  const font = Math.round(size * 0.62);
  return `<!doctype html><html><head><style>
    html,body{margin:0;padding:0}
    .icon{width:${size}px;height:${size}px;border-radius:${radius}px;
      background:linear-gradient(135deg,#1a73e8,#1558b0);
      display:flex;align-items:center;justify-content:center;
      font-family:'Google Sans',Roboto,Arial,sans-serif;font-weight:700;
      color:#fff;font-size:${font}px;line-height:1}
  </style></head><body><div class="icon">U</div></body></html>`;
}

async function run() {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--force-device-scale-factor=1"],
  });
  try {
    for (const size of SIZES) {
      const page = await browser.newPage();
      await page.setViewport({ width: size, height: size });
      await page.setContent(html(size), { waitUntil: "load" });
      const el = await page.$(".icon");
      await el.screenshot({ path: join(iconsDir, `icon-${size}.png`), omitBackground: true });
      await page.close();
    }
    console.log("Icons written to", iconsDir);
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
