// TS-only: setPrincipal/resetPrincipal in an http handler must not leak the principal to the next
// request on the same keep-alive socket (Node 22 without AsyncContextFrame keeps enterWith stores
// on the socket's async resource; Python runs each ASGI request in its own Task).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPrincipal, resetPrincipal, setPrincipal } from "../../src/index.js";

let server: http.Server;
let agent: http.Agent;
let port = 0;

const get = (path: string, viaAgent: http.Agent): Promise<string> =>
  new Promise((resolve, reject) => {
    http
      .get({ port, path, agent: viaAgent }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => {
          body += c.toString();
        });
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const user = url.searchParams.get("user");
    if (user === null) return void res.end(JSON.stringify(getPrincipal()));
    const token = setPrincipal(user);
    try {
      await sleep(1);
      res.end(JSON.stringify(getPrincipal()));
    } finally {
      resetPrincipal(token);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
});

afterAll(async () => {
  agent.destroy();
  await new Promise((r) => server.close(r));
});

describe("principal keep-alive", () => {
  it("reset principal does not reach the next request on the same socket", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 20 }), async (user) => {
        const inRequest = await get(`/?user=${encodeURIComponent(user)}`, agent);
        expect(JSON.parse(inRequest)).toBe(user);
        expect(JSON.parse(await get("/", agent))).toBeNull();
      }),
      { numRuns: 15 },
    );
  });
});
