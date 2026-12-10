/** A `fetch` that routes every request to `handler` (httpx.MockTransport). */
export function mockFetch(handler: (req: Request) => Response | Promise<Response>): typeof fetch {
  return async (input, init) => handler(new Request(input, init));
}
