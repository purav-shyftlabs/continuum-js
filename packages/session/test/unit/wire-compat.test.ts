// TS-only: the types round-trip part of spec 05 section 5.3 wire-compat. Python-written Redis values
// (conformance/fixtures/session) read and re-emit byte for byte; TS-written values read back to the
// same bytes. Live cross-runtime Redis runs with 05-WP8.
import { PyDateTime, pyJsonDumps } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Session, SessionMessage, SessionMetadata } from "../../src/index.js";
import { isError, loadCases } from "./fixtures.js";

type Dict = Record<string, unknown>;

const iso = fc
  .record({
    ms: fc.integer({ min: 0, max: 7_000_000_000_000 }),
    micro: fc.integer({ min: 0, max: 999 }),
    tz: fc.constantFrom("+00:00", "Z", "", "+05:30", "-08:00"),
  })
  .map(({ ms, micro, tz }) => {
    const d = PyDateTime.fromDate(new Date(ms));
    const base = new PyDateTime(
      d.year,
      d.month,
      d.day,
      d.hour,
      d.minute,
      d.second,
      d.microsecond + micro,
      null,
    );
    return base.isoformat() + tz;
  });
const str = fc.oneof(fc.string(), fc.string({ unit: "binary" }));
const key = fc
  .string({ minLength: 1, maxLength: 8 })
  .filter((k) => !/^\d+$/.test(k) && k !== "__proto__");
const custom = fc.dictionary(key, fc.oneof(str, fc.integer(), fc.boolean(), fc.constant(null)), {
  maxKeys: 4,
});
const metadataDict = fc.record({
  session_id: str,
  user_id: fc.option(str),
  agent_id: fc.option(str),
  conversation_id: fc.option(str),
  created_at: iso,
  last_accessed_at: iso,
  message_count: fc.nat(),
  custom,
});
const fn = fc.record({ name: str, arguments: str });
const message = fc.record(
  {
    role: fc.constantFrom("system", "user", "assistant", "tool", "function"),
    content: fc.option(str),
    name: str,
    tool_calls: fc.array(fc.record({ id: str, type: fc.constant("function"), function: fn }), {
      maxLength: 3,
    }),
    tool_call_id: str,
    function_call: fn,
  },
  { requiredKeys: ["role"] },
);
const messageDict = fc.record({ message, timestamp: iso, metadata: custom });

/** Python json.dumps(...) then json.loads in the other runtime. */
const wire = (d: Dict): Dict => JSON.parse(pyJsonDumps(d)) as Dict;

describe("Python-written values", () => {
  it.each(loadCases<Dict>("metadata"))("metadata $id", (c) => {
    expect(pyJsonDumps(SessionMetadata.fromDict(c.input).toDict())).toBe(c.expected);
  });

  it.each(loadCases<Dict>("messages"))("message $id", (c) => {
    const read = () => pyJsonDumps(SessionMessage.fromDict(c.input).toDict());
    if (isError(c.expected)) expect(read).toThrow(c.expected.message);
    else expect(read()).toBe(c.expected);
  });
});

describe("round trip", () => {
  it("metadata: toDict is in Python key order and survives the wire unchanged", () => {
    fc.assert(
      fc.property(metadataDict, (d) => {
        const once = SessionMetadata.fromDict(d).toDict();
        expect(Object.keys(once)).toEqual([
          "session_id",
          "user_id",
          "agent_id",
          "conversation_id",
          "created_at",
          "last_accessed_at",
          "message_count",
          "custom",
        ]);
        const json = pyJsonDumps(once);
        expect(json).toMatch(/^[ -~]*$/); // ensure_ascii
        expect(pyJsonDumps(SessionMetadata.fromDict(wire(once)).toDict())).toBe(json);
      }),
    );
  });

  it("message: only non-null message keys are written, and it survives the wire unchanged", () => {
    fc.assert(
      fc.property(messageDict, (d) => {
        const once = SessionMessage.fromDict(d).toDict();
        const m = once.message as Dict;
        expect(Object.values(m)).not.toContain(null);
        expect(Object.keys(once)).toEqual(["message", "timestamp", "metadata"]);
        expect(pyJsonDumps(SessionMessage.fromDict(wire(once)).toDict())).toBe(pyJsonDumps(once));
      }),
    );
  });

  it("timestamps: Z becomes +00:00, a naive value stays naive, a zero fraction is omitted", () => {
    fc.assert(
      fc.property(iso, (t) => {
        const out = SessionMessage.fromDict({ message: { role: "user" }, timestamp: t }).toDict()
          .timestamp as string;
        expect(out).toBe(t.endsWith("Z") ? `${t.slice(0, -1)}+00:00` : t);
        expect(out).not.toMatch(/\.0{6}/);
      }),
    );
  });

  it("a non-string timestamp raises Python's ValueError", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer(), fc.constant(null), fc.constant(undefined), fc.boolean()),
        (ts) => {
          expect(() =>
            SessionMessage.fromDict({ message: { role: "user" }, timestamp: ts }),
          ).toThrow(
            expect.objectContaining({
              name: "ValueError",
              message: expect.stringMatching(
                /^SessionMessage is missing a valid 'timestamp' field: got /,
              ),
            }),
          );
        },
      ),
    );
  });

  it("missing or mistyped metadata keys throw (corrupt metadata)", () => {
    fc.assert(
      fc.property(
        metadataDict,
        fc.constantFrom("session_id", "created_at", "last_accessed_at"),
        (d, k) => {
          const broken: Dict = { ...d };
          delete broken[k];
          expect(() => SessionMetadata.fromDict(broken)).toThrow();
          expect(() => SessionMetadata.fromDict({ ...d, message_count: "x" })).toThrow();
        },
      ),
    );
  });

  it("Session.toDict nests metadata and message dicts", () => {
    fc.assert(
      fc.property(metadataDict, fc.array(message, { maxLength: 4 }), (meta, messages) => {
        const s = Session.fromDict({ session_id: meta.session_id, metadata: meta, messages });
        const d = Session.fromDict(wire(s.toDict())).toDict();
        expect(pyJsonDumps(d)).toBe(pyJsonDumps(s.toDict()));
        expect((d.messages as unknown[]).length).toBe(messages.length);
      }),
    );
  });
});
