import { existsSync, statSync } from "node:fs";
import fc from "fast-check";
import { afterAll, describe, expect } from "vitest";
import { test } from "../../src/fixtures.js";
import { getContainer } from "../../src/pending.js";

const seeds = fc.sample(fc.integer(), 25);
const ids = new Set<string>();
const dirs: string[] = [];

describe("fixtures", () => {
  test.for(seeds)("testId/sessionId/userId shape (%i)", (_, { testId, sessionId, userId }) => {
    expect(testId).toMatch(/^test-[0-9a-f]{12}$/);
    expect(sessionId).toBe(`sess-${testId}`);
    expect(userId).toBe(`user-${testId}`);
    ids.add(testId);
  });

  test.for(seeds)("tmpDir is a fresh directory (%i)", (_, { tmpDir }) => {
    expect(statSync(tmpDir).isDirectory()).toBe(true);
    expect(dirs).not.toContain(tmpDir);
    dirs.push(tmpDir);
  });

  test.for(seeds)("container is freshly reset (%i)", (seed, { container }) => {
    expect(container).toEqual({});
    expect(getContainer()).toBe(container);
    container.mark = seed;
  });

  afterAll(() => {
    expect(ids.size).toBe(seeds.length);
    for (const d of dirs) expect(existsSync(d)).toBe(false);
  });
});
