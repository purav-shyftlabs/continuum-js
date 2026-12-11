// The role-effect INFO log of continuum/llm/headroom/compressor.py (`_log_role_effect`), split out
// to keep one concern per module. Logged under the compressor's logger, as in Python.
import { getLogger, LEVELS, pyFixed, pyLen, pyStr } from "@shyftlabs/continuum-core";
import type { HeadroomMessage } from "./client.js";

const logger = getLogger("continuum.llm.headroom.compressor");

interface Encoder {
  encode(text: string): number[];
}
const encoders = new Map<string, Encoder>();
// One rank file per encoding (js-tiktoken/lite), loaded on first use.
const RANKS: Record<string, () => Promise<{ default: unknown }>> = {
  cl100k_base: () => import("js-tiktoken/ranks/cl100k_base"),
  o200k_base: () => import("js-tiktoken/ranks/o200k_base"),
  p50k_base: () => import("js-tiktoken/ranks/p50k_base"),
  p50k_edit: () => import("js-tiktoken/ranks/p50k_edit"),
  r50k_base: () => import("js-tiktoken/ranks/r50k_base"),
  gpt2: () => import("js-tiktoken/ranks/gpt2"),
};

// shortcut: js-tiktoken maps exact model names only (Python tiktoken also matches prefixes); an
// unknown name falls back to cl100k_base, which only skews this log's estimate.
async function encoderFor(model: string | null | undefined): Promise<Encoder> {
  const { Tiktoken, getEncodingNameForModel } = await import("js-tiktoken/lite");
  let name: string;
  try {
    name = getEncodingNameForModel((model || "").split("/").pop() as never);
  } catch {
    name = "cl100k_base";
  }
  let enc = encoders.get(name);
  if (!enc) {
    const load = RANKS[name] ?? RANKS.cl100k_base;
    enc = new Tiktoken((await (load as () => Promise<{ default: never }>)()).default);
    encoders.set(name, enc);
  }
  return enc;
}

const grouped = (n: number): string =>
  String(n)
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    .padStart(9);

function signedPct(after: number, before: number): string {
  if (!before) return "—";
  const s = pyFixed(((after - before) / before) * 100, 1);
  return `${s.startsWith("-") ? s : `+${s}`}%`;
}

/**
 * INFO log of Headroom's effect on the payload, bucketed by role, in tiktoken tokens (chars when
 * tiktoken is unavailable). Skipped when INFO is off or nothing changed. Never rejects.
 *
 * The messages are snapshotted synchronously; tokenizing then runs off the request path, because
 * building a js-tiktoken encoder takes seconds the first time (Python's tiktoken takes ms).
 */
export function _logRoleEffect(
  before: readonly HeadroomMessage[],
  after: readonly HeadroomMessage[],
  model: string | null | undefined,
): Promise<void> {
  if (!logger.isEnabledFor(LEVELS.INFO)) return Promise.resolve();
  let snap: [[string, string | null][], [string, string | null][]];
  try {
    const chars = (msgs: readonly HeadroomMessage[]): number =>
      msgs.reduce((n, m) => n + (m.content == null ? 0 : pyLen(pyStr(m.content))), 0);
    if (chars(before) === chars(after)) {
      logger.info(
        "headroom: no content change (%d msgs, %d chars unchanged)",
        after.length,
        chars(after),
      );
      return Promise.resolve();
    }
    const pairs = (msgs: readonly HeadroomMessage[]): [string, string | null][] =>
      msgs.map((m) => [
        pyStr(Object.hasOwn(m, "role") ? m.role : "?"),
        m.content == null ? null : pyStr(m.content),
      ]);
    snap = [pairs(before), pairs(after)];
  } catch (e) {
    logger.debug("headroom: role-effect logging failed: %s", e);
    return Promise.resolve();
  }
  return roleEffectLines(snap[0], snap[1], model).then(
    (text) => logger.info("%s", text),
    (e: unknown) => logger.debug("headroom: role-effect logging failed: %s", e),
  );
}

async function roleEffectLines(
  before: [string, string | null][],
  after: [string, string | null][],
  model: string | null | undefined,
): Promise<string> {
  let enc: Encoder | null = null;
  try {
    enc = await encoderFor(model);
  } catch {
    enc = null; // tiktoken unavailable: degrade to chars
  }
  const measure = (text: string): number => (enc ? enc.encode(text).length : pyLen(text));
  const unit = enc ? "tokens, tiktoken est." : "chars (tiktoken unavailable)";
  const totals = (msgs: [string, string | null][]): Map<string, [number, number]> => {
    const out = new Map<string, [number, number]>();
    for (const [role, content] of msgs) {
      const entry = out.get(role) ?? [0, 0];
      entry[0] += content === null ? 0 : measure(content);
      entry[1] += 1;
      out.set(role, entry);
    }
    return out;
  };
  const b = totals(before);
  const a = totals(after);
  const sum = (t: Map<string, [number, number]>): number =>
    [...t.values()].reduce((n, v) => n + v[0], 0);
  const lines = [`headroom effect (${unit} by role):`];
  for (const role of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const cb = (b.get(role) ?? [0, 0])[0];
    const [ca, na] = a.get(role) ?? [0, 0];
    lines.push(
      `  ${role.padEnd(10)}: ${grouped(cb)} → ${grouped(ca)}  (${signedPct(ca, cb).padStart(7)})  [${na} msg]`,
    );
  }
  const totB = sum(b);
  const totA = sum(a);
  lines.push(
    `  ${"TOTAL".padEnd(10)}: ${grouped(totB)} → ${grouped(totA)}  (${signedPct(totA, totB).padStart(7)})`,
  );
  return lines.join("\n");
}
