// Ported from tests/unit/test_issue03_tools_infra.py @ continuum 2.1.0 (fa2f7de)
// TestContextVariableTypeValidation (04-WP4). TestToolContextStateThreadSafety is in
// issue03-tools-infra.test.ts; TestLifecycleExceptionHandling is in packages/runtime.
import { describe, expect, it } from "vitest";
import { ToolExecutor } from "../../src/index.js";

const valid = ToolExecutor.validateInjectionType;

describe("TestContextVariableTypeValidation", () => {
  it("test_validate_injection_type_string", () => {
    expect(valid("hello", "string")).toBe(true);
    expect(valid(123, "string")).toBe(false);
  });

  it("test_validate_injection_type_integer", () => {
    expect(valid(42, "integer")).toBe(true);
    expect(valid(3.14, "integer")).toBe(false);
  });

  it("test_validate_injection_type_number", () => {
    expect(valid(42, "number")).toBe(true);
    expect(valid(3.14, "number")).toBe(true);
    expect(valid("42", "number")).toBe(false);
  });

  it("test_validate_injection_type_boolean", () => {
    expect(valid(true, "boolean")).toBe(true);
    expect(valid(1, "boolean")).toBe(false);
  });

  it("test_validate_injection_type_array", () => {
    expect(valid([1, 2], "array")).toBe(true);
    expect(valid("not a list", "array")).toBe(false);
  });

  it("test_validate_injection_type_object", () => {
    expect(valid({ a: 1 }, "object")).toBe(true);
    expect(valid([1], "object")).toBe(false);
  });

  it("test_validate_injection_type_unknown_allows", () => {
    // Unknown types should be allowed (don't block exotic schemas)
    expect(valid("anything", "customType")).toBe(true);
  });
});
