// The agent's cursor: in a tab someone can see, it glides from where it last
// was to what the agent clicks, and the click lands when it gets there, so a
// screen recording shows the agent at work. In a tab nobody sees it goes
// straight there and nothing waits for it.

/// <reference lib="dom" />
declare const chrome: any;

import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { freePort } from "../helpers";

const root = path.resolve(fileURLToPath(import.meta.url), "../../..");
const fixtures = path.join(root, "test/e2e/fixtures");

let site: http.Server;
let base: string;
let context: BrowserContext;
let worker: Worker;
let agent: Client;
let userTab = 0;
let agentTab = 0;
let page: Page;

type Point = { x: number; y: number };
type CursorState = { pos: Point | null; shown: boolean; last: { from: Point; to: Point; ms: number; arrivesAt: number } | null };
type OverlayState = { cursor: CursorState; label: boolean; glow: boolean };

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await agent.callTool({ name, arguments: args })) as { content: { text?: string }[]; isError?: boolean };
  return { ...result, text: result.content.map((c) => c.text ?? "").join("\n") };
}

async function waitFor<T>(probe: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const overlay = () =>
  worker.evaluate(async (tabId) => {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: () => (globalThis as any).__bmcp?.overlayState() ?? null });
    return frame?.result ?? null;
  }, agentTab) as Promise<OverlayState | null>;

const cursor = async () => (await overlay())?.cursor ?? null;

const setLook = (key: string, value: boolean) => worker.evaluate(({ key, value }) => (globalThis as any).bmcp.setLook(key, value), { key, value });

const show = (tabId: number) => worker.evaluate((id) => chrome.tabs.update(id, { active: true }), tabId);

/** The centre of an element of the agent's page, in its viewport. */
const centerOf = (selector: string) =>
  page.evaluate((selector) => {
    const box = document.querySelector(selector)!.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }, selector);

const near = (a: Point | null | undefined, b: Point) => !!a && Math.abs(a.x - b.x) < 1.5 && Math.abs(a.y - b.y) < 1.5;

function ref(snapshot: string, pattern: RegExp) {
  const line = snapshot.split("\n").find((l) => pattern.test(l));
  const found = line && /\[ref=([^\]]+)\]/.exec(line);
  if (!found) throw new Error(`No element matching ${pattern} in:\n${snapshot}`);
  return found[1];
}

/** Records when the page got each click, by the page's clock. */
const recordClicks = () =>
  page.evaluate(() => {
    (window as any).clicks = [];
    addEventListener("click", () => (window as any).clicks.push(Date.now()), true);
  });

beforeAll(async () => {
  site = http.createServer(async (req, res) => {
    try {
      const body = await readFile(path.join(fixtures, path.basename(new URL(req.url!, "http://x").pathname)));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const port = await freePort();

  const extensionPath = path.join(root, "extension");
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: !process.env.HEADED,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const first = context.pages()[0] ?? (await context.newPage());
  await first.goto(`${base}/page2.html?user`);
  await worker.evaluate((port) => (globalThis as any).bmcp.setPort(port), port);

  agent = new Client({ name: "alpha", version: "0" });
  await agent.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "dist/index.js"), "--port", String(port), "--session-name", "alpha"],
      stderr: process.env.DEBUG ? "inherit" : "ignore",
    }),
  );
  await waitFor(async () => (await worker.evaluate(() => (globalThis as any).bmcp.status())).serverConnected);
  userTab = (await worker.evaluate(() => chrome.tabs.query({ active: true })))[0].id;

  expect((await call("browser_tab_new", { url: `${base}/actions.html` })).isError).toBeFalsy();
  agentTab = await worker.evaluate(async () => (await chrome.tabs.query({ url: "*://*/actions.html" }))[0].id);
  page = await waitFor(async () => context.pages().find((p) => p.url().endsWith("/actions.html")));
}, 60_000);

afterAll(async () => {
  await agent?.close().catch(() => {});
  await context?.close();
  await new Promise((resolve) => site?.close(resolve));
});

describe("the agent's cursor", () => {
  it("glides to what the agent clicks, and the click lands when it gets there", async () => {
    // The user watches the agent's tab.
    await show(agentTab);
    await recordClicks();
    const snap = (await call("browser_snapshot")).text;
    const clicked = await call("browser_click", { element: "Settings", ref: ref(snap, /button "Settings"/) });
    expect(clicked.isError, clicked.text).toBeFalsy();
    expect(await page.textContent("#status")).toBe("Settings opened");

    const state = (await cursor())!;
    const target = await centerOf("button[aria-label=Settings]");
    expect(state.shown).toBe(true);
    expect(near(state.pos, target), JSON.stringify(state)).toBe(true);
    // It came in from the agent's label, bottom right, and took its time to.
    const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    expect(near(state.last!.from, { x: width - 48, y: height - 56 })).toBe(true);
    expect(state.last!.ms).toBeGreaterThan(80);
    expect(state.last!.ms).toBeLessThanOrEqual(260);
    const [clickedAt] = await page.evaluate(() => (window as any).clicks as number[]);
    expect(clickedAt).toBeGreaterThanOrEqual(state.last!.arrivesAt - 5);
  });

  it("goes on from where it was, and is no part of what the agent reads", async () => {
    const before = (await cursor())!.pos!;
    const snap = (await call("browser_snapshot")).text;
    expect(snap).not.toContain("alpha");
    expect((await call("browser_click", { element: "Search", ref: ref(snap, /button "Search"/) })).isError).toBeFalsy();
    expect(await page.textContent("#status")).toBe("Search opened");
    const state = (await cursor())!;
    expect(near(state.last!.from, before)).toBe(true);
    expect(near(state.pos, await centerOf("button:has(img[alt=Search])"))).toBe(true);
  });

  it("points at what the agent changes without a click: a select, a field typed into", async () => {
    const snap = (await call("browser_snapshot")).text;
    expect((await call("browser_select_option", { element: "Size", ref: ref(snap, /combobox "Size"/), values: ["Large"] })).isError).toBeFalsy();
    expect(near((await cursor())!.pos, await centerOf("#size"))).toBe(true);
    expect((await call("browser_type", { element: "Full name", ref: ref(snap, /textbox "Full name"/), text: "Ada" })).isError).toBeFalsy();
    expect(near((await cursor())!.pos, await centerOf("#name"))).toBe(true);
    expect((await call("browser_hover", { element: "Delete", ref: ref(snap, /button "Delete"/) })).isError).toBeFalsy();
    expect(near((await cursor())!.pos, await centerOf("button"))).toBe(true);
  });

  it("stays where it was when the page changes, and sets off from there", async () => {
    const before = (await cursor())!.pos!;
    expect((await call("browser_navigate", { url: `${base}/actions.html?again` })).isError).toBeFalsy();
    page = await waitFor(async () => context.pages().find((p) => p.url().endsWith("?again")));
    const snap = (await call("browser_snapshot")).text;
    const shown = await waitFor(async () => {
      const state = await cursor();
      return state?.shown && state;
    });
    expect(near(shown.pos, before)).toBe(true);
    expect((await call("browser_click", { element: "Settings", ref: ref(snap, /button "Settings"/) })).isError).toBeFalsy();
    expect(near((await cursor())!.last!.from, before)).toBe(true);
  });

  it("in a tab nobody sees, it goes straight there and the click waits for nothing", async () => {
    await show(userTab);
    const snap = (await call("browser_snapshot")).text;
    expect((await call("browser_click", { element: "Search", ref: ref(snap, /button "Search"/) })).isError).toBeFalsy();
    expect(await page.textContent("#status")).toBe("Search opened");
    const state = (await cursor())!;
    expect(state.last!.ms).toBe(0);
    expect(near(state.pos, await centerOf("button:has(img[alt=Search])"))).toBe(true);
  });

  it("can be turned off in the popup, and so can the label and the glowing edge", async () => {
    await show(agentTab);
    let snap = (await call("browser_snapshot")).text;
    expect(await overlay()).toMatchObject({ cursor: { shown: true }, label: true, glow: true });

    // Pages already open follow at once.
    await setLook("cursor", false);
    await waitFor(async () => (await cursor())?.shown === false);
    const before = (await cursor())!.last;
    expect((await call("browser_click", { element: "Settings", ref: ref(snap, /button "Settings"/) })).isError).toBeFalsy();
    expect(await page.textContent("#status")).toBe("Settings opened");
    expect(await cursor()).toMatchObject({ shown: false, last: before });

    await setLook("label", false);
    await setLook("glow", false);
    snap = (await call("browser_snapshot")).text;
    expect(await overlay()).toMatchObject({ label: false, glow: false });

    for (const key of ["cursor", "label", "glow"]) await setLook(key, true);
    expect((await call("browser_click", { element: "Search", ref: ref(snap, /button "Search"/) })).isError).toBeFalsy();
    expect(await overlay()).toMatchObject({ cursor: { shown: true }, label: true, glow: true });
    expect(near((await cursor())!.pos, await centerOf("button:has(img[alt=Search])"))).toBe(true);
  });

  it("goes away when the agent hands the tab over", async () => {
    await show(agentTab);
    expect((await call("browser_tab_handoff", { note: "your turn" })).isError).toBeFalsy();
    expect((await cursor())!.shown).toBe(false);
  });
});
