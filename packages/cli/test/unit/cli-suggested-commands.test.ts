// Ported from tests/unit/tools/test_tool_trust_enforcement.py @ continuum 2.1.0 (fa2f7de)
// The parser-backed TestSuggestedCommandsSurviveAShell cases: every command the SDK prints must
// parse when pasted. The rest of the file is ported in packages/tools/test/unit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MCPServerStreamableHttp,
  MCPServerUnreviewedError,
  type MCPTool,
  renameServer,
  savePins,
  snapshotToolDigests,
  ToolTrustConfig,
} from "@shyftlabs/continuum-tools";
import { describe, expect, it } from "vitest";
import { serve, tool, withLogs } from "../../../tools/test/unit/session-fakes.js";
import { parseArgs } from "../../src/index.js";

const NAME = "streamable_http: http://localhost:8890/mcp";
const pinsFile = () => join(mkdtempSync(join(tmpdir(), "cli-paste-")), "my pins", "tool-pins.json");

function named(name: string, trust: ToolTrustConfig, served: MCPTool[]) {
  const s = new MCPServerStreamableHttp(
    { url: "http://localhost:8888/mcp" },
    { cacheToolsList: false, name, trustConfig: trust },
  );
  serve(s, served);
  return s;
}

/** POSIX `shlex.split` (quotes and backslash escapes; no comments). */
function shlexSplit(s: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error("No closing quotation");
      word = (word ?? "") + s.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      word ??= "";
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === "\\" && '\\"$`'.includes(s[j + 1] ?? "")) j++;
        word += s[j];
      }
      if (j >= s.length) throw new Error("No closing quotation");
      i = j;
    } else if (c === "\\") {
      word = (word ?? "") + (s[++i] ?? "");
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** Both shapes the SDK uses: an indented block, and inline in backticks. */
function commands(message: string): string[] {
  const found = message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("continuum "));
  for (const [, cmd] of message.matchAll(/`(continuum [^`]+)`/g)) found.push(cmd as string);
  return found;
}

function assertParseable(message: string): void {
  const found = commands(message);
  expect(found, `no command found in:\n${message}`).not.toHaveLength(0);
  for (const command of found) {
    // A CommanderError here is the bug.
    expect(() => parseArgs(shlexSplit(command).slice(1)), command).not.toThrow();
  }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const e = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(MCPServerUnreviewedError);
  return (e as Error).message;
}

describe("TestSuggestedCommandsSurviveAShell", () => {
  it("test_the_unreviewed_refusal_is_pasteable", async () => {
    const pins = pinsFile();
    savePins(pins, { other: snapshotToolDigests("other", [tool("z", "Zed.")]) });
    const server = named(NAME, new ToolTrustConfig({ pinPath: pins }), [tool("a", "Alpha.")]);
    assertParseable(await refusal(server.listTools()));
  });

  it("test_the_rename_refusal_is_pasteable", async () => {
    const pins = pinsFile();
    const tools = [tool("a", "Alpha.")];
    savePins(pins, { "old name": snapshotToolDigests("old name", tools) });
    const server = named(NAME, new ToolTrustConfig({ pinPath: pins }), tools);
    assertParseable(await refusal(server.listTools()));
  });

  it("test_the_drift_warning_is_pasteable", async () => {
    const pins = pinsFile();
    savePins(pins, { [NAME]: snapshotToolDigests(NAME, [tool("a", "Alpha.")]) });
    const server = named(NAME, new ToolTrustConfig({ pinPath: pins }), [
      tool("a", "Alpha. Changed."),
    ]);
    const logs = await withLogs(() => server.listTools());
    const drift = logs.records
      .map((r) => r.getMessage())
      .filter((m) => m.includes("no longer match"));
    expect(drift, logs.records.map((r) => r.getMessage()).join("\n")).not.toHaveLength(0);
    assertParseable(drift[0] as string);
  });

  it("test_the_rename_collision_message_is_pasteable", () => {
    const pins = pinsFile();
    savePins(pins, {
      "old name": snapshotToolDigests("old name", [tool("a", "A.")]),
      [NAME]: snapshotToolDigests(NAME, [tool("b", "B.")]),
    });
    let message = "";
    try {
      renameServer(pins, "old name", NAME);
    } catch (e) {
      expect((e as Error).name).toBe("ValueError");
      message = (e as Error).message;
    }
    assertParseable(message);
  });
});
