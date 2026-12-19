import { describe, expect, it } from "vitest";
import { compareNatural, formatCount, formatNumber } from ".";

describe("format", () => {
  it("sorts names naturally, ignoring case", () => {
    expect(["Note 10", "note 2", "Note 1"].sort(compareNatural)).toEqual(["Note 1", "note 2", "Note 10"]);
  });

  it("groups numbers the English way", () => {
    expect(formatNumber(1234567)).toBe("1,234,567");
  });

  it("pairs a count with its noun", () => {
    expect(formatCount(0, "note")).toBe("0 notes");
    expect(formatCount(1, "note")).toBe("1 note");
    expect(formatCount(1000, "image")).toBe("1,000 images");
    expect(formatCount(2, "old note couldn't be converted", "old notes couldn't be converted")).toBe("2 old notes couldn't be converted");
  });
});
