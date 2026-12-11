// TS-only: validation utils (spec 01 §3.17): lastUserPrompt, scannerFailureReason (text verbatim),
// applyOutputScanners (chained, fail-open) and validateInput's error response. Messages, scanner
// names, error texts and schema fields are generated.
import { defineOutputSchema } from "@shyftlabs/continuum-llm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentConfig,
  applyOutputScanners,
  BaseAgent,
  lastUserPrompt,
  type OutputScanner,
  ResponseStatus,
  RunContext,
  scannerFailureReason,
  validateInput,
} from "../../src/index.js";
import { ident, runs, text } from "./services-fakes.js";

const role = fc.constantFrom("user", "assistant", "system", "tool");
const message = fc.record({ role, content: fc.option(text, { nil: null }) });

describe("lastUserPrompt", () => {
  it("returns the content of the last user message, or an empty string", () => {
    fc.assert(
      fc.property(fc.array(message, { maxLength: 8 }), (messages) => {
        const last = messages.filter((m) => m.role === "user").at(-1);
        expect(lastUserPrompt(messages)).toBe(last?.content ?? "");
      }),
      runs,
    );
  });

  it("treats null and empty input as no prompt", () => {
    expect(lastUserPrompt(null)).toBe("");
    expect(lastUserPrompt([])).toBe("");
  });
});

describe("scannerFailureReason", () => {
  it("names the scanner, the error type and message, and the escape hatch", () => {
    fc.assert(
      fc.property(ident, text, (name, msg) => {
        const scanner = { [name]: (t: string) => [t, true, null] }[name];
        expect(scannerFailureReason(scanner, new TypeError(msg))).toBe(
          `Input scanner ${name} failed (TypeError: ${msg}). The input was blocked rather than passed ` +
            "unscanned. To accept that risk, handle the exception inside your scanner and return (text, True, None).",
        );
      }),
      runs,
    );
  });

  it("calls an anonymous scanner <lambda>, like Python", () => {
    expect(scannerFailureReason(() => null, new Error("x"))).toMatch(
      /^Input scanner <lambda> failed \(Error: x\)/,
    );
  });
});

describe("applyOutputScanners", () => {
  const agentWith = (scanners: OutputScanner[]) =>
    new BaseAgent({
      name: "a",
      instructions: "i",
      config: new AgentConfig({ outputScanners: scanners }),
    });

  it("chains scanners in order and skips (fail-open) the ones that throw", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(ident, fc.constant(null)), { minLength: 1, maxLength: 5 }),
        text,
        (suffixes, content) => {
          const scanners: OutputScanner[] = suffixes.map((s) => (_p, out) => {
            if (s === null) throw new Error("scanner down");
            return [`${out}|${s}`, true, null];
          });
          const expected =
            content +
            suffixes
              .filter((s) => s !== null)
              .map((s) => `|${s}`)
              .join("");
          expect(applyOutputScanners(agentWith(scanners), "prompt", content)).toBe(expected);
        },
      ),
      runs,
    );
  });

  it("passes empty content and scanner-less agents through", () => {
    const upper: OutputScanner = (_p, o) => [o.toUpperCase(), true, null];
    expect(applyOutputScanners(agentWith([upper]), "p", "")).toBe("");
    expect(applyOutputScanners(agentWith([]), "p", "abc")).toBe("abc");
  });
});

describe("validateInput", () => {
  const schema = defineOutputSchema(
    "Order",
    z.object({ order_id: z.string(), qty: z.number().int() }),
  );
  const agent = new BaseAgent({ name: "orders", instructions: "i", inputSchema: schema });

  it("accepts JSON input that matches the schema, as a string or the last message", async () => {
    await fc.assert(
      fc.asyncProperty(ident, fc.integer(), async (id, qty) => {
        const json = JSON.stringify({ order_id: id, qty });
        expect(await validateInput(agent, json, new RunContext({ runId: "r" }))).toBeNull();
        expect(
          await validateInput(
            agent,
            [{ role: "user", content: json }],
            new RunContext({ runId: "r" }),
          ),
        ).toBeNull();
      }),
      runs,
    );
  });

  it("returns an ERROR response listing each failed field as a Python tuple location", async () => {
    await fc.assert(
      fc.asyncProperty(text, fc.stringMatching(/^run-[a-z0-9]{1,6}$/), async (input, runId) => {
        const ctx = new RunContext({ runId, traceId: "t1" });
        const response = await validateInput(agent, input, ctx);
        expect(response).not.toBeNull();
        expect(response?.status).toBe(ResponseStatus.ERROR);
        expect(response?.runId).toBe(runId);
        expect(response?.agentName).toBe("orders");
        expect(response?.traceId).toBe("t1");
        expect(response?.errorType).toBe("ValidationError");
        expect(response?.error).toMatch(
          /^Input validation failed: \d+ validation errors? for Order/,
        );
        const [head, ...lines] = (response?.content ?? "").split("\n");
        expect(head).toBe("I couldn't process your request due to invalid input:");
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toMatch(/^- \(.*\): .+$/);
      }),
      runs,
    );
  });

  it("renders a one-element location with the trailing comma", async () => {
    const response = await validateInput(agent, '{"qty": 1}', new RunContext({ runId: "r" }));
    expect(response?.content).toContain("- ('order_id',): ");
  });
});
