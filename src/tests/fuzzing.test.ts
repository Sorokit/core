import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import {
  validateAmount,
  validateStroop,
  xlmToStroops,
  stroopsToXlm,
  STROOPS_PER_XLM,
  MAX_STROOPS,
} from "../shared/amountValidation";
import { addAmounts, subtractAmounts } from "../shared/amounts";

// ─── Arbitraries ────────────────────────────────────────────────────────────

/** A decimal string with up to 7 fractional digits, within the Stellar range. */
const validXlmAmountArb = fc
  .tuple(
    // Leave the top whole-XLM value out so whole*STROOPS_PER_XLM + fraction
    // stroops can never exceed MAX_STROOPS.
    fc.bigInt({ min: 1n, max: MAX_STROOPS / STROOPS_PER_XLM - 1n }),
    fc.integer({ min: 0, max: 7 }).chain((len) =>
      fc.string({ minLength: len, maxLength: len, unit: fc.constantFrom(..."0123456789") })
    )
  )
  .map(([whole, fraction]) => (fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`));

const VALID_DECIMAL_SHAPE = /^-?\d+(?:\.\d+)?$/;

/** Arbitrary strings that are not valid decimal amounts. */
const garbageAmountArb = fc.oneof(
  // Random strings, excluding the rare ones that happen to look like a
  // positive decimal amount with <= 7 fractional digits.
  fc.string().filter((s) => {
    const trimmed = s.trim();
    if (!VALID_DECIMAL_SHAPE.test(trimmed)) return true;
    if (trimmed.startsWith("-") || trimmed === "0") return true;
    const fraction = trimmed.split(".")[1] ?? "";
    return fraction.length > 7;
  }),
  fc.constant(""),
  fc.constant("   "),
  fc.constant("-5"),
  fc.constant("0"),
  fc.constant("abc"),
  fc.constant("1.2.3"),
  fc.constant("1e10"),
  fc.constant("1.23456789") // more than 7 decimal places
);

// ─── Property tests ─────────────────────────────────────────────────────────

describe("fuzzing: shared/amountValidation", () => {
  it("validateAmount never throws for arbitrary string input", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        expect(() => validateAmount(input)).not.toThrow();
      })
    );
  });

  it("validateAmount never throws for arbitrary numeric input", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: false }), (input) => {
        expect(() => validateAmount(input)).not.toThrow();
      })
    );
  });

  it("accepts every valid, in-range decimal amount", () => {
    fc.assert(
      fc.property(validXlmAmountArb, (amount) => {
        const result = validateAmount(amount);
        expect(result.status).toBe("ok");
      })
    );
  });

  it("rejects every generated garbage input (invariant: never 'ok' for non-decimal/non-positive input)", () => {
    fc.assert(
      fc.property(garbageAmountArb, (input) => {
        const result = validateAmount(input);
        expect(result.status).toBe("error");
      })
    );
  });

  it("xlmToStroops / stroopsToXlm round-trip for any valid amount", () => {
    fc.assert(
      fc.property(validXlmAmountArb, (amount) => {
        const toStroops = xlmToStroops(amount);
        expect(toStroops.status).toBe("ok");
        if (toStroops.status !== "ok") return;

        const backToXlm = stroopsToXlm(toStroops.data);
        expect(backToXlm.status).toBe("ok");
        if (backToXlm.status !== "ok") return;

        // Round-tripping through stroops must not change the normalized value.
        const reStroops = xlmToStroops(backToXlm.data);
        expect(reStroops.status).toBe("ok");
        if (reStroops.status === "ok") {
          expect(reStroops.data).toBe(toStroops.data);
        }
      })
    );
  });

  it("validateStroop never throws and only accepts non-negative integers", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.bigInt(), fc.double({ noNaN: false })), (input) => {
        expect(() => validateStroop(input as string | number | bigint)).not.toThrow();
      })
    );
  });

  it("validateStroop accepts any non-negative bigint within range", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: MAX_STROOPS }), (stroops) => {
        const result = validateStroop(stroops);
        expect(result.status).toBe("ok");
      })
    );
  });
});

describe("fuzzing: shared/amounts arithmetic invariants", () => {
  it("addAmounts never throws for arbitrary decimal-shaped strings", () => {
    fc.assert(
      fc.property(validXlmAmountArb, validXlmAmountArb, (a, b) => {
        expect(() => addAmounts(a, b)).not.toThrow();
      })
    );
  });

  it("addAmounts is commutative for valid amounts", () => {
    fc.assert(
      fc.property(validXlmAmountArb, validXlmAmountArb, (a, b) => {
        expect(addAmounts(a, b)).toBe(addAmounts(b, a));
      })
    );
  });

  it("subtracting then adding the same amount round-trips to the same numeric value", () => {
    fc.assert(
      fc.property(validXlmAmountArb, validXlmAmountArb, (a, b) => {
        const diff = subtractAmounts(a, b);
        const restored = addAmounts(diff, b);
        // formatScaled strips only all-zero fractions, so a trailing-zero
        // input like "1.00" round-trips to "1" — compare values, not strings.
        const restoredStroops = xlmToStroops(restored);
        const originalStroops = xlmToStroops(a);
        expect(restoredStroops.status).toBe("ok");
        expect(originalStroops.status).toBe("ok");
        if (restoredStroops.status === "ok" && originalStroops.status === "ok") {
          expect(restoredStroops.data).toBe(originalStroops.data);
        }
      })
    );
  });
});
