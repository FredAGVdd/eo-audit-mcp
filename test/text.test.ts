import { describe, expect, it } from "vitest";
import { mdCell } from "../src/text.js";

describe("mdCell", () => {
  it("escapes a pipe", () => {
    expect(mdCell("a|b")).toBe("a\\|b");
  });

  it("escapes a backslash before a pipe, so that the pipe stays escaped", () => {
    expect(mdCell("a\\|b")).toBe("a\\\\\\|b");
  });

  it("replaces line breaks with one space", () => {
    expect(mdCell("a\r\n\nb")).toBe("a b");
  });
});
