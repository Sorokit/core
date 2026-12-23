import { describe, expect, it } from "vitest";
import { calculateVotingPowerFromStroops } from "./governance";

describe("calculateVotingPowerFromStroops", () => {
  it("sums held and delegated stroops without precision loss", () => {
    expect(calculateVotingPowerFromStroops("9007199254740993", 7n)).toBe(9007199254741000n);
  });
  it("rejects invalid or negative amounts", () => {
    expect(() => calculateVotingPowerFromStroops(-1)).toThrow("cannot be negative");
    expect(() => calculateVotingPowerFromStroops("1.2")).toThrow("non-negative integer");
  });
});
