import { describe, expect, test } from "vitest";
import { codeAt, fromBase32, matchingStep, newBase32 } from "../src/admin/totp.ts";

// The test secret and codes published in RFC 6238 (appendix B), cut to six digits.
const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("authenticator codes", () => {
  test("reads base32 the way authenticator apps do", () => {
    expect(fromBase32(secret).toString()).toBe("12345678901234567890");
  });

  test.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("matches the standard's own code at %i seconds", (seconds, code) => {
    expect(codeAt(secret, Math.floor(seconds / 30))).toBe(code);
  });

  test("accepts the code just before and just after, for clocks that disagree, and nothing further", () => {
    const now = new Date(1_234_567_890_000);
    const step = Math.floor(now.getTime() / 30_000);

    expect([-2, -1, 0, 1, 2].map((by) => matchingStep(secret, codeAt(secret, step + by), now))).toEqual([
      undefined,
      step - 1,
      step,
      step + 1,
      undefined,
    ]);
  });

  test.each(["", "28708", "2870822", "abcdef", "١٢٣٤٥٦"])("refuses %j without failing", (code) => {
    expect(matchingStep(secret, code, new Date(59_000))).toBeUndefined();
  });

  test("makes a new secret each time, 160 bits in base32", () => {
    const [one, two] = [newBase32(32), newBase32(32)];

    expect(one).toMatch(/^[A-Z2-7]{32}$/);
    expect(one).not.toBe(two);
  });
});
