import fs from "node:fs";
import { describe, expect, it } from "vitest";

describe("unit_vitest_config", () => {
  it("discovers every actual test path while excluding copied builds and migration work", () => {
    const source = fs.readFileSync(new URL("../vitest.config.ts", import.meta.url), "utf8");
    expect(source).toMatch(/include:\s*\["tests\/\*\*\/\*\.test\.ts"\]/); expect(source).toMatch(/environment:\s*"node"/);
    expect(source).not.toMatch(/setupFiles|globalSetup|mock\(|credential|USERPROFILE/);
    const files = fs.readdirSync(new URL("./", import.meta.url)).filter((name) => name.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0); expect(files).toEqual(expect.arrayContaining(["distribution.test.ts", "public-api.test.ts", "api-documentation.test.ts", "vitest-config.unit.test.ts"]));
  });
});
