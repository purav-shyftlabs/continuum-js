// Ported from tests/unit/test_exceptions_session.py @ continuum 2.1.0 (fa2f7de)
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { InputBlockedError, OrchestratorError, ValidationError } from "../../src/index.js";

const msg = fc.string({ minLength: 1 });

describe("test_exceptions_session", () => {
  describe("TestInputBlockedError", () => {
    it("test_is_importable", () => {
      expect(InputBlockedError).toBeDefined();
    });

    it("test_is_orchestrator_error", () => {
      expect(new InputBlockedError()).toBeInstanceOf(OrchestratorError);
    });

    it("test_raises_correctly", () => {
      fc.assert(
        fc.property(msg, (m) => {
          expect(() => {
            throw new InputBlockedError(m);
          }).toThrow(InputBlockedError);
        }),
      );
    });

    it("test_default_message", () => {
      const err = new InputBlockedError();
      expect(
        err.message.toLowerCase().includes("blocked") ||
          err.message.toLowerCase().includes("input"),
      ).toBe(true);
    });

    it("test_reason_in_context", () => {
      fc.assert(
        fc.property(msg, msg, (reason, scanner) => {
          const err = new InputBlockedError(null, { reason, scanner });
          expect(err.context.reason).toBe(reason);
          expect(err.context.scanner).toBe(scanner);
        }),
      );
    });

    it("test_error_code", () => {
      expect(new InputBlockedError().errorCode).toBe("INPUT_BLOCKED");
    });

    it("test_custom_message", () => {
      fc.assert(fc.property(msg, (m) => new InputBlockedError(m).message === m));
    });
  });

  describe("TestValidationError", () => {
    it("test_init_accepts_message", () => {
      fc.assert(fc.property(msg, (m) => new ValidationError(m).message === m));
    });

    it("test_field_stored_in_context", () => {
      fc.assert(
        fc.property(
          msg,
          (field) => new ValidationError("missing field", { field }).context.field === field,
        ),
      );
    });

    it("test_value_stored_in_context", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 100 }), (value) => {
          expect(new ValidationError("wrong value", { value }).context.value).toBe(value);
        }),
      );
    });

    it("test_expected_stored_in_context", () => {
      fc.assert(
        fc.property(
          msg,
          (expected) =>
            new ValidationError("type mismatch", { expected }).context.expected === expected,
        ),
      );
    });

    it("test_all_fields_together", () => {
      fc.assert(
        fc.property(msg, fc.integer(), msg, (field, value, expected) => {
          const err = new ValidationError("fail", { field, value, expected });
          expect(err.context.field).toBe(field);
          expect(err.context.value).toBe(String(value)); // str(-1) == "-1"
          expect(err.context.expected).toBe(expected);
        }),
      );
    });

    it("test_no_args", () => {
      expect(new ValidationError().message).toBe(ValidationError.defaultMessage);
    });

    it("test_error_code", () => {
      expect(new ValidationError().errorCode).toBe("VALIDATION_ERROR");
    });

    it("test_is_orchestrator_error", () => {
      expect(new ValidationError()).toBeInstanceOf(OrchestratorError);
    });
  });
});
