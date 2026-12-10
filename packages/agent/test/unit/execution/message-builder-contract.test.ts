// Ported from tests/unit/agent/test_message_builder_contract.py @ continuum 2.1.0 (fa2f7de)
// IMessageBuilder's declared signature must match MessageBuilder's, and promise the two values the
// runner unpacks ([messages, userMessageIndex]). Python compares inspect.signature; TS asserts the
// types with expectTypeOf (spec 08 §3.2).
import { describe, expectTypeOf, it } from "vitest";
import type { MessageBuilder } from "../../../src/execution/message-builder.js";
import type { IMessageBuilder } from "../../../src/interfaces/handler-interface.js";

type Iface = IMessageBuilder["prepareMessages"];
type Impl = MessageBuilder["prepareMessages"];

describe("TestPrepareMessagesContract", () => {
  it("test_interface_and_implementation_agree", () => {
    expectTypeOf<ReturnType<Impl>>().toEqualTypeOf<ReturnType<Iface>>();
    expectTypeOf<MessageBuilder>().toMatchTypeOf<IMessageBuilder>();
  });

  it("test_interface_declares_a_two_tuple", () => {
    expectTypeOf<Awaited<ReturnType<Iface>>>().toEqualTypeOf<[Record<string, unknown>[], number]>();
  });

  it("test_parameters_still_match", () => {
    expectTypeOf<Parameters<Impl>>().toEqualTypeOf<Parameters<Iface>>();
  });
});
