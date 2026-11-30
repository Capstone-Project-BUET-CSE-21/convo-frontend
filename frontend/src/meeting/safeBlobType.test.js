import { describe, expect, it } from "vitest";
import { DOWNLOAD_ONLY_TYPE, safeBlobType } from "./safeBlobType";

describe("safeBlobType", () => {
  it("makes types a browser could run or render as a page download-only", () => {
    for (const type of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/xml", "application/pdf", "text/plain"]) {
      expect(safeBlobType(type), type).toBe(DOWNLOAD_ONLY_TYPE);
    }
  });

  it("keeps the image and video types the chat previews", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "video/mp4", "video/webm"]) {
      expect(safeBlobType(type), type).toBe(type);
    }
  });

  it("ignores case and parameters", () => {
    expect(safeBlobType("IMAGE/PNG; name=x.png")).toBe("image/png");
    expect(safeBlobType("Text/HTML; charset=utf-8")).toBe(DOWNLOAD_ONLY_TYPE);
  });

  it("makes a missing or malformed type download-only", () => {
    for (const type of [undefined, null, "", 42, {}]) {
      expect(safeBlobType(type), String(type)).toBe(DOWNLOAD_ONLY_TYPE);
    }
  });
});
