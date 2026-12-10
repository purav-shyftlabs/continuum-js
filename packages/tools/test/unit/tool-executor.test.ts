// Ported from tests/unit/tools/test_tool_executor.py @ continuum 2.1.0 (fa2f7de)
import { describe, expect, it } from "vitest";
import { ToolContextConfig, ToolContextVariable, ToolExecutor } from "../../src/index.js";
import { fakeServer } from "./mcp-util-fakes.js";

const resolve = ToolExecutor.resolveJsonPath;

describe("TestResolveJsonPath", () => {
  it("test_flat_key", () => expect(resolve({ a: 1 }, "a")).toBe(1));
  it("test_nested_two_levels", () =>
    expect(resolve({ result: { session_id: "abc" } }, "result.session_id")).toBe("abc"));
  it("test_nested_three_levels", () => expect(resolve({ a: { b: { c: 42 } } }, "a.b.c")).toBe(42));
  it("test_missing_top_level_key_returns_none", () => expect(resolve({ a: 1 }, "b")).toBeNull());
  it("test_missing_nested_key_returns_none", () => expect(resolve({ a: {} }, "a.b")).toBeNull());
  it("test_non_dict_node_returns_none", () => expect(resolve({ a: "string" }, "a.b")).toBeNull());
  it("test_none_value_at_key_returns_none", () => expect(resolve({ a: null }, "a")).toBeNull());
  it("test_empty_dict", () => expect(resolve({}, "a")).toBeNull());
});

const server = (config: ToolContextConfig) =>
  fakeServer("test-server", [], { contextConfig: config });
const jsonPathConfig = (path: string, autoCaptureCommon: boolean, extra = {}) =>
  new ToolContextConfig({
    variables: [new ToolContextVariable({ name: "session_id", jsonPath: path, ...extra })],
    autoCaptureCommon,
  });

describe("TestCaptureContextVariablesJsonPath", () => {
  it("test_captures_nested_value_via_json_path", () => {
    const executor = new ToolExecutor();
    executor.captureContextVariables(
      server(jsonPathConfig("result.session_id", false)),
      "create_session",
      '{"result": {"session_id": "abc-123"}}',
    );
    expect(executor.contextState.get("test-server", "session_id")).toBe("abc-123");
  });

  it("test_json_path_missing_in_response_captures_nothing", () => {
    const executor = new ToolExecutor();
    executor.captureContextVariables(
      server(jsonPathConfig("result.session_id", false)),
      "create_session",
      '{"result": {}}',
    );
    expect(executor.contextState.get("test-server", "session_id")).toBeNull();
  });

  it("test_flat_capture_still_works_without_json_path", () => {
    const executor = new ToolExecutor();
    executor.captureContextVariables(
      server(new ToolContextConfig({ autoCaptureCommon: true })),
      "any_tool",
      '{"session_id": "flat-value"}',
    );
    expect(executor.contextState.get("test-server", "session_id")).toBe("flat-value");
  });

  it("test_json_path_variable_not_double_captured_by_flat_scan", () => {
    const executor = new ToolExecutor();
    executor.captureContextVariables(
      server(jsonPathConfig("data.session_id", true)),
      "any_tool",
      '{"session_id": "top_level", "data": {"session_id": "nested"}}',
    );
    expect(executor.contextState.get("test-server", "session_id")).toBe("nested");
  });

  it("test_json_path_and_flat_variables_coexist", () => {
    const config = new ToolContextConfig({
      variables: [
        new ToolContextVariable({ name: "token", jsonPath: "auth.token", sensitive: true }),
      ],
      autoCaptureCommon: true,
    });
    const executor = new ToolExecutor();
    executor.captureContextVariables(
      server(config),
      "login",
      '{"session_id": "sess-1", "auth": {"token": "tok-abc"}}',
    );
    expect(executor.contextState.get("test-server", "session_id")).toBe("sess-1");
    expect(executor.contextState.get("test-server", "token")).toBe("tok-abc");
  });
});
