import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { osmEmbedUrl } from "./VanOsmMap";

// INV-VAN-OSM-MAP / INV-VAN-ADMIN-TABLE-FIT
describe("VanOsmMap", () => {
  it("builds an OSM embed URL with marker, never Google", () => {
    const url = osmEmbedUrl(31.26, 32.3);
    expect(url).toContain("https://www.openstreetmap.org/export/embed.html");
    expect(url).toContain("marker=31.26%2C32.3");
    expect(url).not.toContain("google");
  });

  it("CSP allows framing OSM only", () => {
    const conf = readFileSync(
      join(process.cwd(), "..", "deploy", "nginx", "security-headers.conf"),
      "utf8",
    );
    expect(conf).toContain("frame-src https://www.openstreetmap.org");
  });

  it("route and live maps use VanOsmMap, no Google embed remains", () => {
    for (const file of [
      "src/features/delivery-reps/components/van-routes-kpi/routes-kpi-visits.tsx",
      "src/features/delivery-reps/components/VanVisitsTrackingAdminTab.tsx",
    ]) {
      const src = readFileSync(join(process.cwd(), file), "utf8");
      expect(src).toContain("VanOsmMap");
      // Outbound Google directions/point links are fine; an
      // embedded Google iframe is what CSP blocks.
      expect(src).not.toContain("google.com/maps/embed");
      expect(src).not.toContain("output=embed");
    }
  });

  it("debt grid cannot overflow a narrow container", () => {
    const src = readFileSync(
      join(
        process.cwd(),
        "src/features/delivery-reps/components/van-routes-kpi/routes-kpi-debt-by-rep.tsx",
      ),
      "utf8",
    );
    expect(src).toContain("minmax(min(260px, 100%), 1fr)");
    expect(src).toContain("minmax(min(220px, 100%), 1fr)");
    expect(src).not.toContain('minWidth: "200px"');
  });
});
