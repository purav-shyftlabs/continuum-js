// The browser half of the Next smoke: drives the useAgent page (app/chat) in headless Chromium.
// Playwright goes into its own temp folder, not the repo and not the app (whose node_modules the
// server run hides). NEXT_SMOKE_BROWSER=0 skips it, e.g. on CI without a browser download.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The stub's inputs that the browser checks send, and what the stub saw. */
export const SLOW_INPUT = "slow-please";
export const FAIL_INPUT = "fail-please";
export const APPROVE_INPUT = "approve-please";
export const TOOL_INPUT = "lookup-please";
export const HANDOFF_INPUT = "handoff-please";
export const EFFORT_INPUT = "effort-please";
export const NAME_INPUT = "name-please";
export const DIET_INPUT = "diet-please";
export interface StubState {
  /** The slow stream's client went away before the stream ended (the run was stopped). */
  slowAborted: boolean;
}

export const browserEnabled: boolean = process.env.NEXT_SMOKE_BROWSER !== "0";

/** Install playwright (pinned) and Chromium's headless shell; returns the folder it is in. */
export function installPlaywright(): string {
  const dir = mkdtempSync(join(tmpdir(), "continuum-pw-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pw", private: true }));
  const run = (cmd: string, args: string[]) =>
    execFileSync(cmd, args, { cwd: dir, stdio: "inherit" });
  run("npm", ["install", "--no-audit", "--no-fund", "playwright@1.65.2"]);
  run("npx", ["playwright", "install", "--only-shell", "chromium"]);
  return dir;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run the page checks against one server; returns one line per check, `ok ...` or `FAIL ...`. */
export async function browserChecks(
  pwDir: string,
  origin: string,
  stub: StubState,
  edge: boolean,
  /** The page also has the image and approval controls (the Vite smoke's page). */
  extras = false,
  /** Redis and Qdrant are up: check session history and long-term memory too. */
  infra = false,
  /** Appended to the session and user ids, so runs against several servers stay apart. */
  suffix = "",
): Promise<string[]> {
  const { chromium } = createRequire(join(pwDir, "package.json"))("playwright");
  const browser = await chromium.launch();
  const out: string[] = [];
  const check = async (name: string, body: () => Promise<string>) => {
    try {
      out.push(`ok ${name}: ${await body()}`);
    } catch (e) {
      out.push(`FAIL ${name}: ${(e as Error).message.split("\n")[0]}`);
    }
  };
  try {
    const page = await browser.newPage();
    const crashes: string[] = [];
    page.on("pageerror", (e: Error) => crashes.push(e.message));
    const status = (s: string, timeout = 20_000) =>
      page.waitForSelector(`#status[data-status="${s}"]`, { timeout });
    const text = async (sel: string) => (await page.textContent(sel)) ?? "";
    const send = async (input: string) => {
      await page.fill("#input", input);
      await page.click("#send");
    };
    const reply = async () => {
      await status("done");
      const got = await text("#content");
      if (got !== "streamed reply") throw new Error(`content ${JSON.stringify(got)}`);
      return got;
    };
    // networkidle: the client bundle has loaded and hydrated, so clicks reach React.
    await page.goto(`${origin}/chat`, { waitUntil: "networkidle" });

    await check("browser send", async () => {
      await send("hi");
      return reply();
    });

    await check("browser stop", async () => {
      stub.slowAborted = false;
      await send(SLOW_INPUT);
      await page.waitForFunction(
        () => (document.querySelector("#content")?.textContent ?? "") !== "",
      );
      await page.click("#stop");
      await status("idle");
      const atStop = await text("#content");
      await sleep(1500);
      if ((await text("#content")) !== atStop) throw new Error("content changed after stop");
      for (let i = 0; i < 20 && !stub.slowAborted; i++) await sleep(250);
      if (!stub.slowAborted) throw new Error("the server kept streaming from the LLM after stop");
      return `stopped at ${JSON.stringify(atStop.trim())}, upstream LLM stream closed`;
    });

    await check("browser error", async () => {
      await send(FAIL_INPUT);
      // The OpenAI SDK retries a 500 twice with backoff before the run fails.
      await status("error", 60_000);
      const message = await text("#error");
      if (!message) throw new Error("no error shown");
      await send("hi");
      await reply();
      return `showed ${JSON.stringify(message.slice(0, 80))}, then a new send streamed`;
    });

    if (edge)
      await check("browser edge route", async () => {
        await page.goto(`${origin}/chat?api=/api/stream-edge`, { waitUntil: "networkidle" });
        await send("hi");
        return reply();
      });

    if (extras) {
      await check("browser image", async () => {
        await page.click("#image");
        await status("done");
        const got = await text("#content");
        if (got !== "saw image") throw new Error(`content ${JSON.stringify(got)}`);
        return got;
      });
      await check("browser approval", async () => {
        await send(APPROVE_INPUT);
        await status("paused");
        const pending = await text("#pending");
        await page.click("#approve");
        await status("done");
        const got = await text("#content");
        if (got !== "approved done") throw new Error(`content ${JSON.stringify(got)}`);
        return `paused on ${JSON.stringify(pending)}, approved, then ${JSON.stringify(got)}`;
      });
      const expectReply = async (input: string, want: string, extra = "") => {
        await send(input);
        await status("done");
        const got = await text("#content");
        if (got !== want) throw new Error(`content ${JSON.stringify(got)}`);
        return `${JSON.stringify(got)}${extra}`;
      };
      await check("browser tool call", async () => {
        const r = await expectReply(TOOL_INPUT, "lookup done");
        const tools = await text("#tools");
        if (tools !== "ops__lookup") throw new Error(`tool events ${JSON.stringify(tools)}`);
        return `${r}, tool events for ${tools}`;
      });
      await check("browser handoff", async () => {
        const r = await expectReply(HANDOFF_INPUT, "handoff done");
        const handoffs = await text("#handoffs");
        if (handoffs !== "billing") throw new Error(`handoff events ${JSON.stringify(handoffs)}`);
        return `${r}, handoff events for ${handoffs}`;
      });
      await check("browser reasoning effort", () => expectReply(EFFORT_INPUT, "effort low"));
      await check("browser structured output", async () => {
        await page.click("#plan");
        await page.waitForSelector("#plan-final", { timeout: 20_000 });
        const final = await text("#plan-final");
        const partials = Number(await page.getAttribute("#plan-final", "data-partials"));
        if (final !== '{"intent":"buy","steps":["pick","pay"]}') throw new Error(`final ${final}`);
        if (!(partials > 1)) throw new Error(`only ${partials} partial updates`);
        return `${partials} partial updates, then ${final}`;
      });
    }

    if (infra) {
      const open = (query: string) =>
        page.goto(`${origin}/chat?${query}`, { waitUntil: "networkidle" });
      const ask = async (input: string) => {
        await send(input);
        await status("done", 60_000);
        return text("#content");
      };
      await check("browser session history", async () => {
        await open(`session=s-history-${suffix}&user=u-history-${suffix}`);
        await ask("my name is Ada");
        const got = await ask(NAME_INPUT);
        if (got !== "history has Ada") throw new Error(`content ${JSON.stringify(got)}`);
        return `second turn saw the first: ${JSON.stringify(got)}`;
      });
      await check("browser long-term memory", async () => {
        await open(`session=s-mem-1-${suffix}&user=u-mem-${suffix}&agent=memory`);
        await ask("I am vegetarian");
        // A new session for the same user: only mem0 can carry the fact over. Stored after the run.
        await open(`session=s-mem-2-${suffix}&user=u-mem-${suffix}&agent=memory`);
        let got = "";
        for (let i = 0; i < 15 && got !== "memory has vegetarian"; i++) {
          got = await ask(DIET_INPUT);
          if (got !== "memory has vegetarian") await sleep(1000);
        }
        if (got !== "memory has vegetarian") throw new Error(`content ${JSON.stringify(got)}`);
        return `a new session recalled it: ${JSON.stringify(got)}`;
      });
    }

    out.push(
      crashes.length
        ? `FAIL browser page errors: ${crashes.join("; ")}`
        : "ok browser no page errors",
    );
  } finally {
    await browser.close();
  }
  return out;
}
