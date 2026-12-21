import { describe, expect, it } from "vitest";
import { devToolsEnabled } from "./gate";

describe("the development-only tools' gate (the /dev pages and the data toggle)", () => {
  it("is shut in a production deployment, which never sets ENABLE_DEV_ROUTES", () => {
    expect(devToolsEnabled({ NODE_ENV: "production" })).toBe(false);
    expect(devToolsEnabled({ NODE_ENV: "production", ENABLE_DEV_ROUTES: "" })).toBe(false);
    expect(devToolsEnabled({ NODE_ENV: "production", ENABLE_DEV_ROUTES: "0" })).toBe(false);
    expect(devToolsEnabled({ NODE_ENV: "production", ENABLE_DEV_ROUTES: "true" })).toBe(false);
    expect(devToolsEnabled({ NODE_ENV: "test" })).toBe(false);
  });

  it("is open under next dev, and in a production build only with ENABLE_DEV_ROUTES=1 (the end-to-end run)", () => {
    expect(devToolsEnabled({ NODE_ENV: "development" })).toBe(true);
    expect(devToolsEnabled({ NODE_ENV: "production", ENABLE_DEV_ROUTES: "1" })).toBe(true);
  });
});
