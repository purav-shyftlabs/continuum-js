// TS-only: The live e2e helper must register the "redis" session provider, as Python's built-in one is always
// there: without it the session e2e tests fall back to memory and never touch Redis. No network.
import { listProviders } from "@shyftlabs/continuum-session";
import { expect, it } from "vitest";
import "../e2e/live.js";

it("live e2e setup registers the redis session provider", () => {
  expect(listProviders()).toContain("redis");
});
