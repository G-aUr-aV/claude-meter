#!/usr/bin/env node
// Renders pages to PNG or WebP, and checks installability, with headless Chrome over the DevTools protocol.
// Needs Node 22+ (global WebSocket) and Google Chrome, or CHROME_PATH. No npm packages; uses a throwaway profile.
// Usage: node render.mjs jobs.json. Job fields are described in the installable-web-app skill.
// Relative paths in "out", in a "url" without a scheme, and inside "html" resolve against the jobs file's folder.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

if (!process.argv[2]) throw new Error("Usage: node render.mjs jobs.json");
const jobsFile = path.resolve(process.argv[2]);
const jobs = JSON.parse(await fs.readFile(jobsFile, "utf8"));
const base = path.dirname(jobsFile);
const chromePath = process.env.CHROME_PATH ??
  (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const toUrl = (value) => (/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : pathToFileURL(path.resolve(base, value)).href);

const profile = await fs.mkdtemp(path.join(os.tmpdir(), "render-"));
const port = 9300 + Math.floor(Math.random() * 600);
const chrome = spawn(chromePath, [
  "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--hide-scrollbars", "--disable-extensions", "--allow-file-access-from-files", "about:blank",
], { stdio: "ignore" });
const crashed = new Promise((_, reject) =>
  chrome.once("error", (error) => reject(new Error(`Cannot start Chrome at ${chromePath}: ${error.message}. Set CHROME_PATH.`))));

let socket;
let problems = 0;
try {
  let info;
  for (let attempt = 0; attempt < 75 && !info; attempt++) {
    info = await Promise.race([crashed, fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null)]);
    if (!info) await delay(200);
  }
  if (!info) throw new Error("Chrome did not open its debugging port.");
  socket = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });

  let next = 0;
  const pending = new Map();
  const listeners = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (waiter) message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
    } else {
      listeners.get(message.method)?.splice(0).forEach((resolve) => resolve(message.params));
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const once = (method, ms) => Promise.race([
    new Promise((resolve) => listeners.set(method, [...(listeners.get(method) ?? []), resolve])),
    delay(ms).then(() => null),
  ]);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) =>
    (await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const load = async (url, wait) => {
    const loaded = once("Page.loadEventFired", 15000);
    await page("Page.navigate", { url });
    await loaded;
    await evaluate("document.fonts.ready.then(() => true)");
    await delay(wait);
  };
  await page("Page.enable");
  await page("Network.enable");

  for (const [index, job] of jobs.entries()) {
    if (job.check) {
      const url = toUrl(job.check);
      await page("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await load(url, job.wait ?? 1500);
      const manifest = await page("Page.getAppManifest", {});
      const { installabilityErrors } = await page("Page.getInstallabilityErrors");
      const worker = await evaluate(`navigator.serviceWorker ? Promise.race([
        navigator.serviceWorker.ready.then((r) => r.active?.scriptURL ?? null),
        new Promise((r) => setTimeout(() => r(null), 5000)),
      ]) : null`);
      const found = [
        ...(manifest.url ? [] : ["No manifest linked."]),
        ...manifest.errors.map((e) => `Manifest${e.critical ? " (critical)" : ""}: ${e.message}`),
        ...installabilityErrors.map((e) => `Not installable: ${e.errorId} ${e.errorArguments.map((a) => `${a.name}=${a.value}`).join(" ")}`.trim()),
      ];
      console.log(`Check ${url}`);
      console.log(`  Manifest: ${manifest.url || "none"}`);
      console.log(`  Service worker: ${worker ?? "none active"}`);
      if (job.offline) {
        if (!worker) found.push("Offline: no active service worker, so no offline page.");
        else {
          const conditions = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
          await page("Network.emulateNetworkConditions", { ...conditions, offline: true });
          await load(url, 800);
          console.log(`  Offline page title: ${await evaluate("document.title")}`);
          await page("Network.emulateNetworkConditions", { ...conditions, offline: false });
        }
      }
      for (const problem of found) console.log(`  ${problem}`);
      problems += found.length;
      continue;
    }

    const { width, height, scale = 1, mobile = false, transparent = false, cookie, localStorage, wait = 1200 } = job;
    await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
    await page("Emulation.setDefaultBackgroundColorOverride", transparent ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {});
    let url;
    if (job.html) {
      const file = path.join(profile, `page-${index}.html`);
      await fs.writeFile(file, `<!doctype html><meta charset="utf-8"><base href="${pathToFileURL(base).href}/">${job.html}`);
      url = pathToFileURL(file).href;
    } else url = toUrl(job.url);
    if (cookie) {
      const [name, ...value] = cookie.split("=");
      await page("Network.setCookie", { name, value: value.join("="), url });
    }
    if (localStorage) {
      // Storage belongs to the origin, so open it once, set the values, then load again.
      await load(url, 0);
      await evaluate(`Object.entries(${JSON.stringify(localStorage)})
        .forEach(([k, v]) => window.localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v)))`);
    }
    await load(url, wait);
    const out = path.resolve(base, job.out);
    const format = out.endsWith(".webp") ? "webp" : "png";
    const shot = await page("Page.captureScreenshot", { format, ...(format === "webp" ? { quality: job.quality ?? 88 } : {}) });
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, Buffer.from(shot.data, "base64"));
    console.log(`Wrote ${path.relative(process.cwd(), out)}`);
  }
} finally {
  socket?.close();
  chrome.kill();
  await delay(300);
  await fs.rm(profile, { recursive: true, force: true });
}
process.exitCode = problems ? 1 : 0;
