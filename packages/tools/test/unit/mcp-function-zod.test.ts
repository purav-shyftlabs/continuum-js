// TS-only: a zod schema carries more than Python's type hints. `.describe()` text reaches the
// model's schema and the zod checks (bounds, formats) are enforced before the tool body runs.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type CallToolResult, functionTool, MCPServerFunction } from "../../src/index.js";

const payload = (r: CallToolResult): { error: string; error_type: string } =>
  JSON.parse(r.content[0]?.text as string);

const cartTool = (body = vi.fn(() => "ok")) => ({
  body,
  server: new MCPServerFunction("shop", [
    functionTool(body, {
      name: "add_to_cart",
      schema: z.object({
        product_id: z.string().describe("The product id"),
        quantity: z.number().int().min(1).max(99),
        note: z.string().max(5).optional(),
      }),
    }),
  ]),
});

describe("functionTool zod schemas", () => {
  it("passes .describe() text through, also behind optional/nullable wrappers", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        const t = functionTool(() => null, {
          name: "t",
          schema: z.object({
            x: z.string().describe(a),
            y: z.number().describe(b).nullable().optional(),
          }),
        });
        expect(t.inputSchema.properties).toEqual({
          x: { type: "string", description: a },
          y: { type: "number", description: b },
        });
      }),
    );
  });

  it("leaves schemas without descriptions unchanged", () => {
    const t = functionTool(() => null, {
      name: "t",
      schema: z.object({ x: z.number().int().min(1) }),
    });
    expect(t.inputSchema).toEqual({
      type: "object",
      properties: { x: { type: "integer" } },
      required: ["x"],
    });
  });

  it("rejects out-of-bounds values without calling the body", async () => {
    const { body, server } = cartTool();
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 100 })),
        async (quantity) => {
          const r = await server.callTool("add_to_cart", { product_id: "p1", quantity });
          expect(r.isError).toBe(true);
          expect(payload(r).error_type).toBe("ToolArgumentError");
          expect(payload(r).error).toContain("quantity");
        },
      ),
    );
    expect(body).not.toHaveBeenCalled();
  });

  it("calls the body with the raw arguments for valid values and null optionals", async () => {
    const { body, server } = cartTool();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 99 }), async (quantity) => {
        const args = { product_id: "p1", quantity, note: null };
        const r = await server.callTool("add_to_cart", args);
        expect(r.isError).toBe(false);
        expect(body).toHaveBeenLastCalledWith(args);
      }),
    );
  });
});
