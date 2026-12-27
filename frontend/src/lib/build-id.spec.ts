/*
 * Build id lives in index.html as <meta name="app-build-id">, injected at
 * build time, never in a JS bundle: inlining the commit SHA renamed 361
 * asset files per deploy (entry hash cascade) and bloated retain-assets.
 * The meta describes the page that was loaded, so an old open page keeps
 * its old id after a new deploy (banner comparison, error reports).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appBuildId, readBuildId } from "./build-id";

function docWithMeta(content: string | null): Document {
  const doc = document.implementation.createHTMLDocument("t");
  if (content !== null) {
    const meta = doc.createElement("meta");
    meta.setAttribute("name", "app-build-id");
    meta.setAttribute("content", content);
    doc.head.appendChild(meta);
  }
  return doc;
}

describe("build-id meta reader", () => {
  it("reads the id from the loaded document meta", () => {
    expect(readBuildId(docWithMeta("abc1234"))).toBe("abc1234");
    expect(appBuildId(docWithMeta("abc1234"))).toBe("abc1234");
  });

  it("an old open page keeps its old id after a new deploy", () => {
    const oldPage = docWithMeta("build-a");
    const newPage = docWithMeta("build-b");
    expect(readBuildId(oldPage)).toBe("build-a");
    expect(readBuildId(newPage)).toBe("build-b");
    expect(readBuildId(oldPage)).toBe("build-a");
  });

  it("missing or empty meta falls back safely (Electron/dev)", () => {
    expect(readBuildId(docWithMeta(null))).toBeNull();
    expect(readBuildId(docWithMeta("  "))).toBeNull();
    expect(appBuildId(docWithMeta(null))).toBe("dev");
  });

  it("all four sites use the one reader and no JS define remains", () => {
    const root = path.join(__dirname, "..", "..");
    const sites = [
      "src/main.tsx",
      "src/app/pwa-update-banner.tsx",
      "src/lib/frontend-error-report.ts",
      "src/features/delivery-reps/pages/VanSalesMobilePage.tsx",
    ];
    for (const site of sites) {
      const content = fs.readFileSync(path.join(root, site), "utf8");
      expect(content, site).toContain("build-id");
      expect(content, site).not.toContain("__APP_BUILD_ID__");
    }
    // Vite loads vite.config.js before the .ts twin: both must carry the
    // meta plugin and neither may inline the id into a bundle again.
    for (const name of ["vite.config.ts", "vite.config.js"]) {
      const config = fs.readFileSync(path.join(root, name), "utf8");
      expect(config, name).toContain("name: 'app-build-id'");
      expect(config, name).toContain("getBuildTag(");
      expect(config, name).not.toContain("__APP_BUILD_ID__");
    }
    const env = fs.readFileSync(path.join(root, "src/vite-env.d.ts"), "utf8");
    expect(env).not.toContain("__APP_BUILD_ID__");
  });
});
