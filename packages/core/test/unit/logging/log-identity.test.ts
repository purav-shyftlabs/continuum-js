// Ported from tests/unit/test_log_identity.py @ continuum 2.1.0 (fa2f7de)
//
// logId(): identifiers render as stable keyed pseudonyms (`id#<16 hex>`), the context channel is
// pseudonymised at the formatter, and getLogContext() keeps the real values. Ids and secrets are
// generated; the pseudonym is checked against node:crypto HMAC as an independent oracle. The
// ErrorReporter (06), MemoryClient (05) and src-scan tests stay mapped in parity-exceptions.
import { createHmac } from "node:crypto";
import fc from "fast-check";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  _contextForOutput,
  getLogContext,
  getLogger,
  LEVELS,
  LogContext,
  LogRecord,
  logContent,
  logId,
  PromptContentFilter,
  type StreamHandler,
  setupLogging,
} from "../../../src/index.js";
import { overrideSettings } from "../settings/override.js";
import { calls, hasSlice, loggerMethod } from "./src-scan.js";

const secret = fc.stringMatching(/^[0-9a-f]{32,64}$/);
const id = fc
  .tuple(fc.stringMatching(/^[a-z]{3,10}$/), fc.stringMatching(/^[a-z0-9-]{1,10}$/))
  .map(([user, conv]) => `c:${conv}:u:${user}@clinic.example`);
const SECRET = "0123456789abcdef".repeat(4);

const _record = (msg: string, ...args: unknown[]) =>
  new LogRecord({ name: "continuum.probe", level: LEVELS.INFO, msg, args });

function _filtered(record: LogRecord): string {
  expect(new PromptContentFilter().filter(record)).toBe(true);
  return record.getMessage();
}

const hmac16 = (key: string, text: string) =>
  `id#${createHmac("sha256", key).update(text).digest("hex").slice(0, 16)}`;

const keyed = (s = SECRET) => overrideSettings({ logPromptContent: false, sessionIdSecret: s });
const unkeyed = () => overrideSettings({ logPromptContent: false, sessionIdSecret: null });
const revealed = () => overrideSettings({ logPromptContent: true, sessionIdSecret: SECRET });

describe("TestPseudonym", () => {
  it("test_the_identity_does_not_survive", () => {
    keyed();
    fc.assert(
      fc.property(id, (alice) => {
        const rendered = _filtered(_record("session=%s", logId(alice)));
        expect(rendered).not.toContain(alice);
        expect(rendered).not.toContain("clinic.example");
      }),
    );
  });

  it("test_it_is_stable_across_calls", () => {
    fc.assert(
      fc.property(secret, id, (s, alice) => {
        keyed(s);
        const first = _filtered(_record("s=%s", logId(alice)));
        expect(_filtered(_record("s=%s", logId(alice)))).toBe(first);
        expect(first).toBe(`s=${hmac16(s, alice)}`); // HMAC-SHA256 keyed by SESSION_ID_SECRET, 16 hex
      }),
    );
  });

  it("test_two_identities_differ", () => {
    keyed();
    fc.assert(
      fc.property(id, id, (a, b) => {
        fc.pre(a !== b);
        expect(_filtered(_record("s=%s", logId(a)))).not.toBe(_filtered(_record("s=%s", logId(b))));
      }),
    );
  });

  it("test_it_is_marked_so_a_reader_knows_what_it_is", () => {
    keyed();
    fc.assert(
      fc.property(id, (alice) => {
        expect(_filtered(_record("s=%s", logId(alice)))).toMatch(/^s=id#[0-9a-f]{16}$/);
      }),
    );
  });

  it("test_a_different_secret_gives_a_different_pseudonym", () => {
    fc.assert(
      fc.property(secret, secret, id, (s1, s2, alice) => {
        fc.pre(s1 !== s2);
        keyed(s1);
        const mine = _filtered(_record("s=%s", logId(alice)));
        keyed(s2);
        expect(_filtered(_record("s=%s", logId(alice)))).not.toBe(mine);
      }),
    );
  });

  it("test_it_is_revealed_when_the_operator_asks", () => {
    revealed();
    fc.assert(
      fc.property(id, (alice) => {
        expect(_filtered(_record("s=%s", logId(alice)))).toBe(`s=${alice}`);
      }),
    );
  });

  it("test_a_non_string_value_is_handled", () => {
    keyed();
    fc.assert(
      fc.property(fc.integer(), (n) => {
        expect(_filtered(_record("s=%s", logId(n)))).toBe(`s=${hmac16(SECRET, String(n))}`);
      }),
    );
  });

  it("test_none_is_not_pseudonymised", () => {
    keyed();
    expect(_filtered(_record("s=%s", logId(null)))).toBe("s=None");
    expect(_filtered(_record("s=%s", logId(undefined)))).toBe("s=None");
  });
});

describe("TestWithoutASecret", () => {
  it("test_it_withholds_rather_than_hashing_weakly", () => {
    unkeyed();
    fc.assert(
      fc.property(id, (alice) => {
        const rendered = _filtered(_record("s=%s", logId(alice)));
        expect(rendered).not.toContain(alice);
        expect(rendered).not.toContain("id#");
        expect(rendered).toContain(`<${alice.length} chars>`);
      }),
    );
  });

  it("test_it_is_still_revealed_when_asked", () => {
    unkeyed();
    overrideSettings({ logPromptContent: true });
    fc.assert(
      fc.property(id, (alice) => {
        expect(_filtered(_record("s=%s", logId(alice)))).toBe(`s=${alice}`);
      }),
    );
  });
});

describe("TestFailsClosed", () => {
  it("test_str_and_repr_withhold", () => {
    keyed();
    fc.assert(
      fc.property(id, (alice) => {
        expect(String(logId(alice))).not.toContain(alice);
        expect(_record("%r", logId(alice)).getMessage()).not.toContain(alice);
      }),
    );
  });

  it("test_interpolation_without_a_filter_withholds", () => {
    keyed();
    fc.assert(
      fc.property(id, (alice) => {
        expect(_record("s=%s", logId(alice)).getMessage()).not.toContain(alice);
      }),
    );
  });
});

// ── the context channel ─────────────────────────────────────────────────────

const root = getLogger("continuum");
let saved: { handlers: typeof root.handlers; level: number } | null = null;
afterEach(() => {
  if (!saved) return;
  root.handlers.splice(0, root.handlers.length, ...saved.handlers);
  root.setLevel(saved.level);
  saved = null;
});

/** Real setupLogging with the console handler's stream swapped. */
function captured(jsonFormat: boolean): {
  text: () => string;
  lines: () => Record<string, unknown>[];
} {
  saved = { handlers: [...root.handlers], level: root.level };
  setupLogging({ level: "INFO", jsonFormat, enableLangfuseHandler: false });
  const out: string[] = [];
  (root.handlers[0] as StreamHandler).stream = { write: (s) => out.push(s) };
  const text = () => out.join("");
  return {
    text,
    lines: () =>
      text()
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const email = fc.stringMatching(/^[a-z]{3,10}$/).map((u) => `${u}@clinic.example`);
const traceId = fc.stringMatching(/^trace-[a-z0-9]{4,12}$/);
const probe = () => getLogger("continuum.probe").info("anything at all");

describe("TestContextFieldsAreNotStamped", () => {
  it("test_the_user_id_does_not_reach_the_line", () => {
    keyed();
    const log = captured(true);
    fc.assert(
      fc.property(traceId, email, id, (t, user, session) => {
        new LogContext({ traceId: t, userId: user, sessionId: session }).run(probe);
        expect(log.text()).not.toContain(user);
      }),
    );
  });

  it("test_the_session_id_does_not_reach_the_line", () => {
    keyed();
    const log = captured(true);
    fc.assert(
      fc.property(traceId, email, id, (t, user, session) => {
        new LogContext({ traceId: t, userId: user, sessionId: session }).run(probe);
        expect(log.text()).not.toContain(session);
      }),
    );
  });

  it("test_the_fields_are_still_there_as_pseudonyms", () => {
    keyed();
    const log = captured(true);
    fc.assert(
      fc.property(traceId, email, id, (t, user, session) => {
        new LogContext({ traceId: t, userId: user, sessionId: session }).run(probe);
        const line = log.lines().at(-1) as Record<string, string>;
        expect(line.user_id).toBe(hmac16(SECRET, user));
        expect(line.session_id).toBe(hmac16(SECRET, session));
      }),
    );
  });

  it("test_the_trace_id_survives_whole", () => {
    keyed();
    const log = captured(true);
    fc.assert(
      fc.property(traceId, email, (t, user) => {
        new LogContext({ traceId: t, userId: user }).run(probe);
        expect(log.lines().at(-1)?.trace_id).toBe(t);
      }),
    );
  });

  it("test_it_is_revealed_when_the_operator_asks", () => {
    revealed();
    const log = captured(true);
    fc.assert(
      fc.property(traceId, email, (t, user) => {
        new LogContext({ traceId: t, userId: user }).run(probe);
        expect(log.lines().at(-1)?.user_id).toBe(user);
      }),
    );
  });
});

describe("TestTheDevelopmentFormatterToo", () => {
  it("test_the_user_id_does_not_reach_the_line", () => {
    keyed();
    const log = captured(false);
    fc.assert(
      fc.property(traceId, email, (t, user) => {
        new LogContext({ traceId: t, userId: user }).run(probe);
        expect(log.text()).not.toContain(user);
        expect(log.text()).toContain(`user=${hmac16(SECRET, user)}`);
      }),
    );
  });
});

describe("TestOneMechanismForBoth", () => {
  it("test_the_context_and_the_argument_agree", () => {
    keyed();
    fc.assert(
      fc.property(id, (alice) => {
        const fromArgument = _filtered(_record("%s", logId(alice))).trim();
        const fromContext = new LogContext({ sessionId: alice }).run(
          () => _contextForOutput().session_id,
        );
        expect(fromArgument).toBe(fromContext);
      }),
    );
  });
});

describe("TestTheSourceIsUntouched", () => {
  it("test_get_log_context_still_returns_the_real_values", () => {
    keyed();
    fc.assert(
      fc.property(traceId, email, id, (t, user, session) => {
        const context = new LogContext({ traceId: t, userId: user, sessionId: session }).run(
          getLogContext,
        );
        expect(context.user_id).toBe(user);
        expect(context.session_id).toBe(session);
      }),
    );
  });

  it("test_only_the_output_view_is_pseudonymised", () => {
    keyed();
    fc.assert(
      fc.property(email, (user) => {
        new LogContext({ userId: user }).run(() => {
          expect(getLogContext().user_id).toBe(user);
          expect(_contextForOutput().user_id).toMatch(/^id#/);
        });
      }),
    );
  });
});

describe("TestOneIdOnePseudonym", () => {
  it("test_a_mapping_pseudonymises_each_value_not_its_repr", () => {
    keyed();
    fc.assert(
      fc.property(email, (user) => {
        const rendered = String(logId({ user_id: user }));
        expect(rendered).toContain(String(logId(user)));
        expect(rendered).not.toContain(user);
      }),
    );
  });

  it("test_a_mapping_keeps_its_keys", () => {
    keyed();
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^[a-z_]{1,10}$/), fc.option(id, { nil: null })),
        (ids) => {
          const rendered = String(logId(ids));
          for (const [k, v] of Object.entries(ids)) {
            expect(rendered).toContain(`'${k}': ${v === null ? "None" : `'${hmac16(SECRET, v)}'`}`);
          }
        },
      ),
    );
  });

  it("test_a_mapping_is_revealed_whole_when_asked", () => {
    revealed();
    fc.assert(
      fc.property(email, (user) => {
        expect(_filtered(_record("ids=%s", logId({ user_id: user })))).toBe(
          `ids={'user_id': '${user}'}`,
        );
      }),
    );
  });

  it("test_a_mapping_without_a_secret_withholds_each_value", () => {
    unkeyed();
    fc.assert(
      fc.property(email, (user) => {
        const rendered = String(logId({ user_id: user }));
        expect(rendered).not.toContain(user);
        expect(rendered).toContain("user_id");
      }),
    );
  });
});

describe("TestNoPseudonymOfSomethingElse", () => {
  beforeAll(() => void calls(), 60_000); // parses every package's src once; slow on loaded runners
  // Structural: every logId() and logger call in packages/*/src, parsed with the TS compiler.
  const logIdArgs = () =>
    calls().flatMap(({ loc, node }) =>
      ts.isIdentifier(node.expression) && node.expression.text === "logId" && node.arguments[0]
        ? [{ loc, arg: node.arguments[0] }]
        : [],
    );

  it("test_no_slice_is_pseudonymised", () => {
    expect(
      logIdArgs()
        .filter(({ arg }) => hasSlice(arg))
        .map((a) => a.loc),
    ).toEqual([]);
  });

  it("test_no_logger_argument_is_sliced_at_all", () => {
    expect(calls().some(({ node }) => loggerMethod(node))).toBe(true); // the scan sees logger calls
    const offenders = calls().flatMap(({ loc, node }) =>
      loggerMethod(node) && node.arguments.slice(1).some(hasSlice) ? [loc] : [],
    );
    expect(offenders).toEqual([]);
  });

  it("test_no_fallback_literal_is_pseudonymised", () => {
    const offenders = logIdArgs().filter(({ arg }) => ts.isConditionalExpression(arg));
    expect(offenders.map((a) => a.loc)).toEqual([]);
  });
});

describe("TestBothWrappers", () => {
  it("test_content_and_identity_in_one_line", () => {
    keyed();
    fc.assert(
      fc.property(id, fc.stringMatching(/^[A-Z][A-Z ]{4,29}$/), (alice, note) => {
        const rendered = _filtered(_record("session=%s prompt=%s", logId(alice), logContent(note)));
        expect(rendered).not.toContain(alice);
        expect(rendered).not.toContain(note);
        expect(rendered).toContain("id#");
        expect(rendered).toContain(`<${note.length} chars>`);
      }),
    );
  });
});
