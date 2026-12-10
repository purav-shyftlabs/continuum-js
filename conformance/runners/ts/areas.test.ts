// Every fixture area has a runner here, so no area's cases go unvalidated.
import { readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { areas, CONFORMANCE_DIR } from "./cases.js";

it("each fixtures/<area> has runners/ts/<area>.test.ts", () => {
  const runners = readdirSync(`${CONFORMANCE_DIR}runners/ts`);
  expect(areas().filter((a) => !runners.includes(`${a}.test.ts`))).toEqual([]);
});
