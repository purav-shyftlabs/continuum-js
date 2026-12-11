// Ported from tests/unit/test_connectors_wiring.py @ continuum 2.1.0 (fa2f7de)
//
// TestContainerExposesConnectors needs the runtime container; the other classes are ported in
// packages/connectors/test/unit/connectors-wiring.test.ts.
import { BaseConnector } from "@shyftlabs/continuum-connectors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getContainer, resetContainer } from "../../src/index.js";

describe("TestContainerExposesConnectors", () => {
  beforeEach(() => resetContainer());
  afterEach(() => resetContainer());

  it("test_container_connectors_returns_the_three", () => {
    const conns = getContainer().connectors;
    for (const name of ["redis", "vector_store", "temporal"]) expect(conns).toHaveProperty(name);
    expect(Object.values(conns).every((c) => c instanceof BaseConnector)).toBe(true);
  });
});
