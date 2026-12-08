import { describe, expect, it } from "vitest";
import { parseRoute } from "./router";

describe("parseRoute", () => {
  it("recognises canvas routes by id shape and sends everything else home", () => {
    expect(parseRoute("/c/cv_3f9k2a7q")).toEqual({ name: "canvas", id: "cv_3f9k2a7q" });
    expect(parseRoute("/c/cv_3f9k2a7q/")).toEqual({ name: "canvas", id: "cv_3f9k2a7q" });
    expect(parseRoute("/c/not-an-id")).toEqual({ name: "home" });
    expect(parseRoute("/")).toEqual({ name: "home" });
  });
});

describe("share links", () => {
  it("open as a share route only with a full-length token", () => {
    const token = "A".repeat(40) + "-_9";
    expect(parseRoute(`/s/${token}`)).toEqual({ name: "share", token });
    expect(parseRoute("/s/short")).toEqual({ name: "home" });
    expect(parseRoute(`/s/${token}/extra`)).toEqual({ name: "home" });
  });
});
