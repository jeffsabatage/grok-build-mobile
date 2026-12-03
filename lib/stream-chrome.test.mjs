import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

const PUBLIC = path.resolve(import.meta.dirname, "../public");

function findChrome() {
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    try {
      execFileSync("which", [bin], { stdio: "ignore" });
      return bin;
    } catch { /* try the next name */ }
  }
  return "";
}

function startStatic() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    const file = path.join(PUBLIC, rel === "/" ? "index.html" : rel);
    if (!file.startsWith(PUBLIC)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const body = await readFile(file);
      const ext = path.extname(file);
      const type = ext === ".css" ? "text/css" : ext === ".js" ? "text/javascript" : ext === ".webmanifest" ? "application/manifest+json" : "text/html";
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("missing");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function waitForJson(port) {
  const deadline = Date.now() + 10000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch (err) {
      last = err.message;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Chrome DevTools did not open: " + last);
}

function launchChrome(bin, port, userDir) {
  return spawn(bin, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDir}`,
    "about:blank",
  ], { stdio: "ignore" });
}

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const events = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("DevTools socket failed")));
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method) {
      for (const fn of events.get(msg.method) || []) fn(msg.params || {});
    }
  });
  function send(method, params = {}, timeoutMs = 8000) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(method + ": " + JSON.stringify(msg.error)));
        else resolve(msg.result || {});
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  function once(method) {
    return new Promise((resolve) => {
      const list = events.get(method) || [];
      const fn = (params) => {
        events.set(method, (events.get(method) || []).filter((f) => f !== fn));
        resolve(params);
      };
      list.push(fn);
      events.set(method, list);
    });
  }
  return { ready, send, once, close: () => ws.close() };
}

async function openPage(baseUrl) {
  const list = await fetch(baseUrl + "/json/list").then((r) => r.json());
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("Chrome opened no page");
  const cdp = connectCdp(page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  return cdp;
}

async function evalPage(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
    throw new Error(detail);
  }
  return result.result?.value;
}

const chrome = findChrome();

test("thread chrome, safe area, and usage card", { timeout: 60000, skip: chrome ? false : "Chrome is not installed" }, async () => {
  const server = await startStatic();
  const httpPort = server.address().port;
  const debugPort = 9400 + Math.floor(Math.random() * 500);
  const userDir = await mkdtemp(path.join(tmpdir(), "grok-chrome-"));
  const proc = launchChrome(chrome, debugPort, userDir);
  let cdp;
  try {
    await waitForJson(debugPort);
    cdp = await openPage(`http://127.0.0.1:${debugPort}`);
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/` });
    await loaded;
    await evalPage(cdp, `new Promise((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        const sub = document.getElementById("subTitle")?.textContent || "";
        const booted = sub === "Disconnected" || sub.startsWith("Pairing") || sub.startsWith("Connect failed") || sub.startsWith("Reconnecting") || sub.includes("sessions");
        if (booted) { clearInterval(timer); resolve(sub); }
        else if (Date.now() - start > 8000) { clearInterval(timer); reject(new Error("boot did not finish: " + sub)); }
      }, 40);
    })`);

    const find = await evalPage(cdp, `(async () => {
      showView("thread");
      const app = document.getElementById("app");
      const bar = document.getElementById("findBar");
      const thread = document.getElementById("thread");
      app.classList.remove("stream-focus");
      bar.classList.remove("hidden");
      state.items = [
        { kind: "user", text: "alpha needle one", at: 1 },
        { kind: "agent", text: "middle", at: 2 },
        { kind: "user", text: "needle two", at: 3 },
      ];
      state.items.push(...Array.from({ length: 10 }, (_, n) => ({ kind: "agent", text: "filler " + n, at: 10 + n })));
      thread.innerHTML = state.items.map((it, i) => '<div data-i="' + i + '" style="height:900px;min-height:900px;flex:0 0 900px">' + it.text + "</div>").join("");
      document.getElementById("findQ").value = "needle";
      state.findIdx = 0;
      state.stickBottom = false;
      state._ignoreScroll = false;
      state._chromeQuietUntil = 0;
      state._chromeAcc = 0;
      state._chromeDir = 0;
      thread.scrollTop = 0;
      state._chromeY = 0;
      state._chromeClient = thread.clientHeight;
      document.getElementById("findNext").focus();
      const before = thread.scrollTop;
      jumpFind(1);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scrolled = thread.scrollTop;
      const findBarVisible = !bar.classList.contains("hidden")
        && getComputedStyle(bar).display !== "none"
        && bar.getClientRects().length > 0;
      const headerVisible = getComputedStyle(document.querySelector("#app > .top")).display !== "none";
      const composerVisible = getComputedStyle(document.getElementById("threadBottom")).display !== "none";
      const streamFocusDuringFind = app.classList.contains("stream-focus");
      hideFind();
      app.classList.remove("stream-focus");
      state.stickBottom = false;
      thread.scrollTop = 0;
      state._chromeY = 0;
      state._chromeClient = thread.clientHeight;
      state._chromeAcc = 0;
      state._chromeDir = 0;
      state._ignoreScroll = false;
      state._chromeQuietUntil = 0;
      thread.scrollTop = 240;
      onThreadScroll();
      return {
        before,
        scrolled,
        scrollHeight: thread.scrollHeight,
        clientHeight: thread.clientHeight,
        active: document.activeElement && document.activeElement.id,
        streamFocusDuringFind,
        findBarVisible,
        headerVisible,
        composerVisible,
        hidesAgainWhenFindClosed: app.classList.contains("stream-focus"),
        controlScroll: thread.scrollTop,
      };
    })()`);

    const failures = [];
    const check = (ok, label, detail) => { if (!ok) failures.push(label + " " + JSON.stringify(detail)); };
    check(find.scrolled > 40, "next match should scroll the thread", find);
    check(find.findBarVisible === true, "find bar stays visible during an active search", find);
    check(find.headerVisible === true, "header stays visible during an active search", find);
    check(find.composerVisible === true, "composer stays visible during an active search", find);
    check(find.hidesAgainWhenFindClosed === true, "closing find still allows hide-on-scroll", find);

    const safe = await evalPage(cdp, `(() => {
      showView("thread");
      const app = document.getElementById("app");
      app.classList.add("stream-focus");
      const rules = [];
      for (const sheet of document.styleSheets) {
        let cssRules;
        try { cssRules = sheet.cssRules; } catch { continue; }
        for (const rule of cssRules) {
          if (!rule.style || !(rule.selectorText || "").includes("stream-focus")) continue;
          rules.push({
            sel: rule.selectorText,
            top: rule.style.getPropertyValue("padding-top"),
            bottom: rule.style.getPropertyValue("padding-bottom"),
            display: rule.style.getPropertyValue("display"),
          });
        }
      }
      const view = document.getElementById("threadView");
      const thread = document.getElementById("thread");
      return {
        rules,
        viewDisplay: getComputedStyle(view).display,
        threadDisplay: getComputedStyle(thread).display,
        viewPadTop: getComputedStyle(view).paddingTop,
        viewPadBottom: getComputedStyle(view).paddingBottom,
        threadPadTop: getComputedStyle(thread).paddingTop,
        threadPadBottom: getComputedStyle(thread).paddingBottom,
      };
    })()`);
    const keepsInsets = safe.rules.some((rule) => (
      rule.display !== "none"
      && rule.top.includes("safe-area-inset-top")
      && rule.bottom.includes("safe-area-inset-bottom")
    ));
    check(safe.viewDisplay === "flex", "thread view stays on screen in stream focus", safe);
    check(safe.threadDisplay === "flex", "thread stays on screen in stream focus", safe);
    check(keepsInsets === true, "stream focus keeps top and bottom safe-area insets", safe);

    const usage = await evalPage(cdp, `(() => {
      const view = document.getElementById("rosterView");
      const card = document.getElementById("usageCard");
      showView("roster");
      card.classList.remove("hidden", "away");
      card.innerHTML = '<div style="height:140px">Weekly usage</div>';
      placeUsageCard();
      const first = view.style.paddingBottom;
      showView("thread");
      card.innerHTML = '<div style="height:220px">Weekly usage taller</div>';
      placeUsageCard();
      const whileHidden = view.style.paddingBottom;
      showView("roster");
      const back = view.style.paddingBottom;
      const h = card.offsetHeight;
      const match = /calc\\((\\d+)px \\+ var\\(--safe\\)\\)/.exec(back);
      card.classList.add("hidden");
      placeUsageCard();
      return {
        first,
        whileHidden,
        back,
        h,
        pad: match ? Number(match[1]) : 0,
        cleared: view.style.paddingBottom,
      };
    })()`);
    check(/^calc\(\d+px \+ var\(--safe\)\)$/.test(usage.first), "visible usage card sets roster padding", usage);
    check(usage.whileHidden === usage.first, "hidden roster does not clear usage padding", usage);
    check(usage.pad >= usage.h, "returning home clears the fixed usage card", usage);
    check(usage.cleared === "", "hiding the usage card clears the extra padding", usage);
    assert.deepEqual(failures, []);
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (proc.exitCode != null || proc.signalCode) return resolve();
      proc.once("exit", () => resolve());
      proc.kill("SIGKILL");
      setTimeout(resolve, 1500);
    });
    server.close();
    for (let i = 0; i < 5; i++) {
      try {
        await rm(userDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});
