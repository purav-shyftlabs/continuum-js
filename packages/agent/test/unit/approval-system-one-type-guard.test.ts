// TS-only regression: a non-string auto_approve_tools / no_auto_approve_with_labels pattern makes
// the System One handler raise (Python fnmatch: TypeError), which request_approval turns into a denial.
import { useCleanSystemOneState } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { requestApproval } from "../../src/index.js";
import {
  ident,
  label,
  rawHandler,
  request,
  runAsync,
  use,
  useApprovalContainer,
} from "./approval-system-one-fakes.js";

useCleanSystemOneState();
useApprovalContainer();

const nonString = fc.oneof(
  ident.map((s) => new RegExp(s)),
  fc.integer(),
  fc.object(),
) as unknown as fc.Arbitrary<string>;

describe("System One approval with non-string patterns", () => {
  it("a non-string label pattern denies instead of auto-approving", async () => {
    await runAsync(
      fc.asyncProperty(label, nonString, async (l, pattern) => {
        use(0); // the classifier would auto-approve
        const h = rawHandler({ autoApproveTools: ["*"], noAutoApproveWithLabels: [pattern] });
        const d = await requestApproval(request({ dataLabels: new Set([l]) }), h, 30);
        expect(d.approved).toBe(false);
        expect(d.reason).toMatch(/^TypeError: expected str, bytes or os\.PathLike object, not /);
      }),
    );
  });

  it("a non-string tool pattern denies instead of auto-approving", async () => {
    await runAsync(
      fc.asyncProperty(nonString, async (pattern) => {
        use(0);
        const h = rawHandler({ autoApproveTools: [pattern], noAutoApproveWithLabels: [] });
        const d = await requestApproval(request({ dataLabels: new Set() }), h, 30);
        expect(d.approved).toBe(false);
      }),
    );
  });
});
