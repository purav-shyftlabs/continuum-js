import fc from "fast-check";
import { expect, it } from "vitest";
import { fakeMcpServer } from "../../src/fakes/fake-mcp-server.js";

it("lists its tools, logs each call and answers through the script", async () => {
  const tool = fc
    .stringMatching(/^[a-z_]{1,10}$/)
    .map((name) => ({ name, inputSchema: { type: "object" as const } }));
  // Bounded: unbounded nested jsonValue args made single runs slow enough to time out on Bun under
  // full load, and argument size adds nothing to what is checked (pass-through and logging).
  const args = fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 5 });
  const calls = fc.array(fc.tuple(fc.string(), fc.option(args, { nil: null })), { maxLength: 8 });
  await fc.assert(
    fc.asyncProperty(fc.array(tool), calls, async (tools, script) => {
      const server = fakeMcpServer({
        name: "calc",
        tools,
        call: (name, args) => ({
          content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
        }),
      });
      expect(server.connected).toBe(false);
      await server.connect();
      expect(server.connected).toBe(true);
      expect(await server.listTools()).toEqual(tools);
      for (const [name, args] of script) {
        const res = await server.callTool(name, args);
        expect(res.content[0]!.text).toBe(`${name}:${JSON.stringify(args ?? {})}`);
      }
      expect(server.callLog).toEqual(script.map(([t, a]) => ({ tool: t, args: a ?? {} })));
      await server.cleanup();
      expect(server.connected).toBe(false);
    }),
  );
});
