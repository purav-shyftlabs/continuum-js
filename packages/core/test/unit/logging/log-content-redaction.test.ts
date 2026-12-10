// Ported from tests/unit/test_log_content_redaction.py @ continuum 2.1.0 (fa2f7de)
//
// PromptContentFilter's contract: an argument wrapped in logContent() is withheld, nothing else is.
// Content is generated. The message-builder paths (TestTheRealLeak, TestTheToolListPrints) port with
// 01-WP4; of TestTheDocsMatchTheCode only the src scan is here (doc claims: *-docs.test.ts).
import fc from "fast-check";
import ts from "typescript";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  Formatter,
  getLogger,
  LEVELS,
  LogRecord,
  logContent,
  PromptContentFilter,
  SETTINGS_FIELDS,
  type StreamHandler,
  setupLogging,
} from "../../../src/index.js";
import { overrideSettings } from "../settings/override.js";
import { calls, loggerMethod } from "./src-scan.js";

const phi = fc.stringMatching(/^[A-Z0-9-]{6,40}$/).map((s) => `PATIENT-${s}`);
const label = fc.stringMatching(/^[a-z][a-z0-9_-]{0,15}$/);

/** A record as `logger.info(msg, ...args)` would produce it. */
const _record = (msg: string, ...args: unknown[]) =>
  new LogRecord({ name: "continuum.probe", level: LEVELS.INFO, msg, args });
const _recordExc = (msg: string, excInfo: unknown, ...args: unknown[]) =>
  new LogRecord({ name: "continuum.probe", level: LEVELS.INFO, msg, args, excInfo });

/** Run the filter and return what a formatter would render. */
function _filtered(record: LogRecord): string {
  expect(new PromptContentFilter().filter(record)).toBe(true); // the line must still be emitted
  return record.getMessage();
}

const contentLoggingOff = () => overrideSettings({ logPromptContent: false });
const contentLoggingOn = () => overrideSettings({ logPromptContent: true });

describe("TestTheShippedDefault", () => {
  it("test_content_logging_is_off_by_default", () => {
    // The field default, not the live object: a developer .env must not decide this test.
    expect(SETTINGS_FIELDS.log_prompt_content[1]).toBe(false);
  });
});

describe("TestDeclaredContentIsWithheld", () => {
  beforeEach(contentLoggingOff);

  it("test_it_does_not_survive_in_any_form", () => {
    fc.assert(
      fc.property(phi, label, (p, agent) => {
        const rendered = _filtered(
          _record("===== FINAL PROMPT [%s] =====\n%s", agent, logContent(p.repeat(3))),
        );
        expect(rendered).not.toContain(p);
        expect(rendered).not.toContain("PATIENT"); // a prefix of the record is still the record
      }),
    );
  });

  it("test_the_developer_s_structure_survives", () => {
    fc.assert(
      fc.property(phi, label, (p, agent) => {
        const rendered = _filtered(
          _record("===== FINAL PROMPT [%s] =====\n%s", agent, logContent(p.repeat(3))),
        );
        expect(rendered).toContain("FINAL PROMPT");
        expect(rendered).toContain(agent);
      }),
    );
  });

  it("test_it_says_how_much_was_withheld", () => {
    fc.assert(
      fc.property(fc.string(), (blob) => {
        expect(_filtered(_record("prompt: %s", logContent(blob)))).toContain(
          `<${[...blob].length} chars>`,
        );
      }),
    );
  });

  it("test_the_record_still_renders", () => {
    fc.assert(
      fc.property(phi, phi, (a, b) => {
        expect(_filtered(_record("a=%s b=%s", logContent(a), logContent(b)))).not.toContain("%s");
      }),
    );
  });
});

describe("TestUndeclaredArgumentsAreUntouched", () => {
  beforeEach(contentLoggingOff);

  it("test_a_short_label_is_untouched", () => {
    fc.assert(
      fc.property(label, (m) => {
        expect(_filtered(_record("Gateway selected model: %s", m))).toBe(
          `Gateway selected model: ${m}`,
        );
      }),
    );
  });

  it("test_non_string_arguments_are_untouched", () => {
    fc.assert(
      fc.property(label, fc.integer(), (agent, n) => {
        expect(_filtered(_record("agent=%s message_count=%d", agent, n))).toBe(
          `agent=${agent} message_count=${n}`,
        );
      }),
    );
  });

  it("test_a_long_label_survives_whole", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z/._ -]{65,120}$/), (command) => {
        expect(_filtered(_record("Review with `%s`.", command))).toBe(
          `Review with \`${command}\`.`,
        );
      }),
    );
  });

  it("test_an_undeclared_value_leaks", () => {
    fc.assert(
      fc.property(phi, (p) => {
        expect(_filtered(_record("memory: %s", p))).toContain(p);
      }),
    );
  });

  it("test_mapping_style_args_are_left_alone", () => {
    fc.assert(
      fc.property(label, (v) => {
        expect(_filtered(_record("v=%(v)s", { v }))).toBe(`v=${v}`);
      }),
    );
  });
});

describe("TestAPreformattedMessageIsNotProtected", () => {
  beforeEach(contentLoggingOff);

  it("test_an_f_string_site_still_leaks", () => {
    fc.assert(
      fc.property(phi, (p) => {
        // If this now fails, someone added message-level redaction.
        expect(_filtered(_record(`TOOL RESULT: charge_card -> ${p}`))).toContain(p);
      }),
    );
  });

  it("test_a_thorough_operator_message_survives_intact", () => {
    fc.assert(
      fc.property(label, label, (srv, tool) => {
        const line =
          `MCP server '${srv}': ['${tool}'] were dropped -- they are not in the approved catalogue. ` +
          `Review with \`continuum mcp diff ${srv} --pins /etc/continuum/tool-trust/pins.json\` and pin what you accept.`;
        expect(_filtered(_record(line))).toBe(line);
      }),
    );
  });

  it("test_the_same_content_is_protected_once_it_is_declared", () => {
    fc.assert(
      fc.property(phi, label, (p, tool) => {
        const rendered = _filtered(_record("TOOL RESULT: %s -> %s", tool, logContent(p)));
        expect(rendered).not.toContain(p);
        expect(rendered).toContain(tool);
      }),
    );
  });
});

describe("TestDeclaredContent", () => {
  it("test_short_content_is_withheld_when_declared", () => {
    contentLoggingOff();
    fc.assert(
      fc.property(phi, (p) => {
        expect(_filtered(_record("memory: %s", logContent(p)))).not.toContain(p);
      }),
    );
  });

  it("test_it_still_says_how_much_was_withheld", () => {
    contentLoggingOff();
    fc.assert(
      fc.property(phi, (p) => {
        expect(_filtered(_record("memory: %s", logContent(p)))).toContain(`<${p.length} chars>`);
      }),
    );
  });

  it("test_it_is_revealed_when_the_operator_asks", () => {
    contentLoggingOn();
    fc.assert(
      fc.property(phi, (p) => {
        expect(_filtered(_record("memory: %s", logContent(p)))).toBe(`memory: ${p}`);
      }),
    );
  });

  it("test_it_fails_closed_with_no_filter_at_all", () => {
    contentLoggingOn(); // the switch is the filter's job: without the filter nothing reveals
    fc.assert(
      fc.property(phi, (p) => {
        expect(String(logContent(p))).not.toContain(p);
        expect(`${logContent(p)}`).not.toContain(p);
        expect(_record("memory: %s", logContent(p)).getMessage()).not.toContain(p);
        expect(_record("memory: %r", logContent(p)).getMessage()).not.toContain(p);
      }),
    );
  });

  it("test_a_non_string_value_is_handled", () => {
    contentLoggingOff();
    fc.assert(
      fc.property(fc.stringMatching(/^4[0-9]{15}$/), (card) => {
        expect(_filtered(_record("args: %s", logContent({ card })))).not.toContain(card);
      }),
    );
  });
});

describe("TestTheSwitch", () => {
  beforeEach(contentLoggingOn);

  it("test_content_passes_through_when_it_is_on", () => {
    fc.assert(
      fc.property(phi, (p) => {
        const blob = p.repeat(3);
        expect(_filtered(_record("prompt: %s", blob))).toBe(`prompt: ${blob}`);
      }),
    );
  });

  it("test_an_argument_is_whole_when_it_is_on", () => {
    fc.assert(
      fc.property(phi, label, (p, tool) => {
        expect(_filtered(_record("TOOL RESULT: %s -> %s", tool, p))).toBe(
          `TOOL RESULT: ${tool} -> ${p}`,
        );
      }),
    );
  });
});

describe("TestTracebacksSurvive", () => {
  it("test_exc_info_is_not_touched", () => {
    contentLoggingOff();
    fc.assert(
      fc.property(label, label, (msg, agent) => {
        const err = new Error(`target agent timed out ${msg}`);
        const record = _recordExc("Failed to execute target agent: %s", err, agent);
        new PromptContentFilter().filter(record);
        expect(record.excInfo).toBe(err);
        const traceback = new Formatter().formatException(record.excInfo);
        expect(traceback).toContain(err.message);
        expect(traceback).toMatch(/\n\s+at /); // the frames: where the failure happened
      }),
    );
  });
});

// ── the filter has to actually be attached ──────────────────────────────────

const root = getLogger("continuum");
let saved: { handlers: typeof root.handlers; level: number };
const save = () => {
  saved = { handlers: [...root.handlers], level: root.level };
};
afterEach(() => {
  if (!saved) return;
  root.handlers.splice(0, root.handlers.length, ...saved.handlers);
  root.setLevel(saved.level);
});

/** Real setupLogging wiring, with the console handler's stream swapped. */
function capturedLog(): () => string {
  save();
  setupLogging({ level: "INFO", jsonFormat: false, enableLangfuseHandler: false });
  const out: string[] = [];
  (root.handlers[0] as StreamHandler).stream = { write: (s) => out.push(s) };
  return () => out.join("");
}

describe("TestTheFilterIsWired", () => {
  it("test_every_handler_carries_it", () => {
    save();
    setupLogging({ level: "INFO", jsonFormat: false, enableLangfuseHandler: true });
    expect(root.handlers.length).toBeGreaterThan(0);
    for (const h of root.handlers) {
      expect(
        h.filters.some((f) => f instanceof PromptContentFilter),
        h.constructor.name,
      ).toBe(true);
    }
  });

  it("test_a_child_logger_reaches_the_filter", () => {
    contentLoggingOn();
    const log = capturedLog();
    fc.assert(
      fc.property(phi, (p) => {
        getLogger("continuum.agent.execution.message_builder").info("prompt: %s", logContent(p));
        expect(log()).toContain(p);
      }),
    );
  });
});

describe("TestTheDocsMatchTheCode", () => {
  beforeAll(() => void calls(), 60_000); // parses every package's src once; slow on loaded runners
  it("test_no_f_string_logging_call_remains_in_src", () => {
    // The G004 rule, checked against the code: a template literal as the message has already
    // interpolated its values, so no filter can withhold them.
    const offenders = calls().flatMap(({ loc, node }) =>
      loggerMethod(node) && node.arguments[0] && ts.isTemplateExpression(node.arguments[0])
        ? [loc]
        : [],
    );
    expect(offenders).toEqual([]);
  });
});
