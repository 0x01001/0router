import { describe, it, expect } from "vitest";
import { containsLargeMediaDataUri } from "../../../src/lib/security/restrictedIngress/payloadValidator.js";

// Chars whose toLowerCase() changes UTF-16 length (İ -> "i̇") or that are case-sensitive
// non-ASCII (ẞ -> ß, ﬁ unchanged) must not shift indices used by the scanner.
const B64 = "A".repeat(600);

describe("containsLargeMediaDataUri – length-changing Unicode prefixes", () => {
  for (const n of [1, 3, 50, 255, 600, 5000]) {
    it(`detects base64 data URI after ${n}× İ`, () => {
      expect(containsLargeMediaDataUri("İ".repeat(n) + " data:image/png;base64," + B64)).toBe(true);
    });
    it(`detects raw svg data URI after ${n}× İ`, () => {
      const svg = `<svg>${"<path d='M0 0'/>".repeat(30)}</svg>`;
      expect(containsLargeMediaDataUri("İ".repeat(n) + " data:image/svg+xml," + svg)).toBe(true);
    });
  }

  it("detects with İ mixed into the payload prefix and header case", () => {
    expect(containsLargeMediaDataUri("İİ x İ DATA:IMAGE/PNG;BASE64," + B64)).toBe(true);
    expect(containsLargeMediaDataUri("ẞ".repeat(400) + "ﬁ".repeat(400) + " data:image/png;base64," + B64)).toBe(true);
    expect(containsLargeMediaDataUri("İẞﬁ".repeat(300) + " data:application/pdf;base64," + B64)).toBe(true);
  });

  it("does not false-positive on prose / small payloads with İ", () => {
    expect(containsLargeMediaDataUri("İ".repeat(600) + " data:image/png;base64," + "A".repeat(100))).toBe(false);
    expect(containsLargeMediaDataUri("İ".repeat(600) + " mentioning data:image/png in prose " + "word ".repeat(100))).toBe(false);
    expect(containsLargeMediaDataUri("İ".repeat(600) + " data:image/png;base64, " + "word ".repeat(100))).toBe(false);
  });

  it("keeps pre-existing ASCII behaviour", () => {
    expect(containsLargeMediaDataUri("data:image/png;base64," + B64)).toBe(true);
    expect(containsLargeMediaDataUri(`Small icon data:image/png;base64,${"A".repeat(100)}`)).toBe(false);
    expect(containsLargeMediaDataUri(`data:image/png prose;base64,${"A".repeat(400)}`)).toBe(false);
    expect(containsLargeMediaDataUri(`data: see data:image/png;base64,${"A".repeat(400)}`)).toBe(true);
  });
});
