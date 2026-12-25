import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  VanOsmMap,
  buildRouteDirectionArrows,
  buildVisibleTiles,
  computeMapViewport,
  latLngToWorldPx,
  projectPointsToViewport,
  worldPxToLatLng,
} from "./VanOsmMap";

// INV-VAN-OSM-MAP / INV-VAN-ADMIN-TABLE-FIT
describe("VanOsmMap (zero-iframe real tile map with numbered route pins)", () => {
  it("projects Web Mercator coordinates accurately round-trip", () => {
    const px = latLngToWorldPx(31.2653, 32.3019, 14);
    const back = worldPxToLatLng(px.x, px.y, 14);
    expect(back.lat).toBeCloseTo(31.2653, 4);
    expect(back.lng).toBeCloseTo(32.3019, 4);
  });

  it("auto-fits viewport to contain all multi-stop points and builds real OSM tiles", () => {
    const pts = [
      { lat: 31.255, lng: 32.285 },
      { lat: 31.262, lng: 32.295 },
      { lat: 31.27, lng: 32.31 },
    ];
    const vp = computeMapViewport(pts, 760, 360);
    expect(vp.zoom).toBeGreaterThanOrEqual(11);
    expect(vp.zoom).toBeLessThanOrEqual(16);

    const projected = projectPointsToViewport(pts, vp, 760, 360);
    for (const p of projected) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(760);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(360);
    }

    const tiles = buildVisibleTiles(vp, 760, 360);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles[0].url).toMatch(
      /^https:\/\/tile\.openstreetmap\.org\/\d+\/\d+\/\d+\.png$/,
    );
    expect(tiles[0].fallbackUrl).toContain("cartocdn.com");

    const arrows = buildRouteDirectionArrows(projected);
    expect(arrows.length).toBeGreaterThan(0);
  });

  it("renders zero iframes, real OSM tile images, SVG route polyline, and interactive numbered pins", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <VanOsmMap
        points={[
          { lat: 31.255, lng: 32.285, label: "محل أول", kind: "visit" },
          { lat: 31.262, lng: 32.295, label: "محل ثاني", kind: "sale" },
          { lat: 31.27, lng: 32.31, label: "محل ثالث", kind: "sale" },
        ]}
        activeIndex={1}
        onSelectPoint={onSelect}
        height={340}
        title="خريطة المسار الحي"
      />,
    );

    // Zero iframe: never blocked by nginx frame-src / ZS_APPLY_NGINX=0.
    expect(container.querySelector("iframe")).toBeNull();

    // Real OpenStreetMap raster tiles via <img> (permitted by img-src https:).
    const tileImgs = Array.from(container.querySelectorAll("img"));
    expect(tileImgs.length).toBeGreaterThan(0);
    expect(tileImgs[0].getAttribute("src")).toContain("https://tile.openstreetmap.org/");
    expect(tileImgs[0].getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");

    // Connecting route polyline across all 3 points.
    const polyline = screen.getByTestId("van-route-polyline");
    expect(polyline.getAttribute("points")?.trim().split(/\s+/)).toHaveLength(3);

    // Numbered pins 1, 2, 3 are all rendered and clickable.
    expect(screen.getByTestId("van-map-pin-1").textContent).toBe("1");
    expect(screen.getByTestId("van-map-pin-2").textContent).toBe("2");
    expect(screen.getByTestId("van-map-pin-3").textContent).toBe("3");

    fireEvent.click(screen.getByTestId("van-map-pin-3"));
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it("route and live maps wire multi-point VanOsmMap and contain no embedded iframes", () => {
    for (const file of [
      "src/features/delivery-reps/components/van-routes-kpi/routes-kpi-visits.tsx",
      "src/features/delivery-reps/components/VanVisitsTrackingAdminTab.tsx",
    ]) {
      const src = readFileSync(join(process.cwd(), file), "utf8");
      expect(src).toContain("VanOsmMap");
      expect(src).toContain("points=");
      expect(src).toContain("onSelectPoint=");
      expect(src).not.toContain("<iframe");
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
