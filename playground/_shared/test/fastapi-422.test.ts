// TS-only: fastapiDetail against golden 422 bodies recorded from real FastAPI (fixtures/gen-fastapi-422.py):
// generated bodies for the gateway-local-shop and headroom desk request models.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { fastapiDetail } from "../fastapi-422.ts";

interface Case {
  route: string;
  target: string;
  input: unknown;
  status: number;
  response: { detail?: unknown };
}
const cases = JSON.parse(
  readFileSync(new URL("./fixtures/fastapi-422.json", import.meta.url), "utf8"),
) as Case[];

// The same models as the apps (and the Python pydantic classes the fixture was recorded from).
const schemas: Record<string, z.ZodTypeAny> = {
  "/shop": z.object({ message: z.string(), user_id: z.string(), conversation_id: z.string() }),
  "/desk": z.object({ message: z.string(), stream: z.boolean().default(false) }),
  "/toggle": z.object({ dead: z.boolean() }),
  "/list": z.object({ user_id: z.string() }),
};

describe("fastapiDetail matches FastAPI's 422 body", () => {
  it.each(cases.map((c) => [`${c.route} ${JSON.stringify(c.input)}`, c] as const))("%s", (_, c) => {
    const r = (schemas[c.route] as z.ZodTypeAny).safeParse(c.input);
    expect(r.success).toBe(c.status === 200);
    if (!r.success)
      expect(fastapiDetail(r.error.issues, c.target, c.input)).toEqual(c.response.detail);
  });
});
