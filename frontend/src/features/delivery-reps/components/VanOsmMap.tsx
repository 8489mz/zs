import React, { useEffect, useMemo, useRef, useState } from "react";

/**
 * INV-VAN-OSM-MAP: supervisor route/live maps render REAL OpenStreetMap
 * raster tiles via <img> (never an <iframe>) + SVG route polyline +
 * numbered clickable station pins.
 *
 * Why zero-iframe:
 * 1. Production nginx CSP already permits `img-src 'self' data: blob: https:`,
 *    whereas `ZS_APPLY_NGINX` defaults to 0 so `frame-src` edits never reach
 *    the live VPS unless explicitly applied — any external <iframe> was
 *    blocked with "This content is blocked".
 * 2. OpenStreetMap's `export/embed.html` iframe only supports a single marker
 *    and cannot render numbered multi-stop pins or a connecting route line.
 */

export const TILE_SIZE = 256;
export const MIN_MAP_ZOOM = 3;
export const MAX_MAP_ZOOM = 18;
export const OSM_TILE_TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const CARTO_FALLBACK_TILE_TEMPLATE =
  "https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png";

export interface VanMapPoint {
  lat: number;
  lng: number;
  label?: string;
  detail?: string;
  timeLabel?: string;
  kind?: "sale" | "visit" | "waypoint";
}

export interface VanMapViewport {
  centerLat: number;
  centerLng: number;
  zoom: number;
}

export interface VanMapTile {
  key: string;
  z: number;
  x: number;
  y: number;
  left: number;
  top: number;
  url: string;
  fallbackUrl: string;
}

function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

function normalizeLng(lng: number): number {
  let v = lng;
  while (v < -180) v += 360;
  while (v > 180) v -= 360;
  return v;
}

/** Web Mercator projection from (lat, lng) to global pixel coordinates at `zoom`. */
export function latLngToWorldPx(
  lat: number,
  lng: number,
  zoom: number,
): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const clamped = clampLat(lat);
  const rad = (clamped * Math.PI) / 180;
  const x = ((normalizeLng(lng) + 180) / 360) * scale;
  const y =
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  return { x, y };
}

/** Inverse Web Mercator projection from global pixel coordinates to (lat, lng). */
export function worldPxToLatLng(
  x: number,
  y: number,
  zoom: number,
): { lat: number; lng: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat: clampLat(lat), lng: normalizeLng(lng) };
}

/** Choose center + highest zoom fitting all points cleanly inside `width x height`. */
export function computeMapViewport(
  points: ReadonlyArray<{ lat: number; lng: number }>,
  width: number,
  height: number,
  padding = 48,
): VanMapViewport {
  const valid = points.filter(
    (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng),
  );
  if (valid.length === 0) {
    return { centerLat: 30.0444, centerLng: 31.2357, zoom: 11 };
  }
  const lats = valid.map((p) => p.lat);
  const lngs = valid.map((p) => p.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;

  if (valid.length === 1 || (maxLat - minLat < 0.00015 && maxLng - minLng < 0.00015)) {
    return { centerLat, centerLng, zoom: 16 };
  }

  const availW = Math.max(80, width - padding * 2);
  const availH = Math.max(80, height - padding * 2);

  for (let z = 17; z >= MIN_MAP_ZOOM; z -= 1) {
    const nw = latLngToWorldPx(maxLat, minLng, z);
    const se = latLngToWorldPx(minLat, maxLng, z);
    const spanX = Math.abs(se.x - nw.x);
    const spanY = Math.abs(se.y - nw.y);
    if (spanX <= availW && spanY <= availH) {
      return { centerLat, centerLng, zoom: z };
    }
  }
  return { centerLat, centerLng, zoom: MIN_MAP_ZOOM };
}

/** Build the raster map tiles covering the viewport rectangle. */
export function buildVisibleTiles(
  viewport: VanMapViewport,
  width: number,
  height: number,
): VanMapTile[] {
  const z = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(viewport.zoom)));
  const maxIndex = Math.pow(2, z);
  const centerPx = latLngToWorldPx(viewport.centerLat, viewport.centerLng, z);
  const topLeftX = centerPx.x - width / 2;
  const topLeftY = centerPx.y - height / 2;

  const startTileX = Math.floor(topLeftX / TILE_SIZE);
  const endTileX = Math.floor((topLeftX + width) / TILE_SIZE);
  const startTileY = Math.max(0, Math.floor(topLeftY / TILE_SIZE));
  const endTileY = Math.min(maxIndex - 1, Math.floor((topLeftY + height) / TILE_SIZE));

  const tiles: VanMapTile[] = [];
  for (let tx = startTileX; tx <= endTileX; tx += 1) {
    const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
    for (let ty = startTileY; ty <= endTileY; ty += 1) {
      const left = Math.round(tx * TILE_SIZE - topLeftX);
      const top = Math.round(ty * TILE_SIZE - topLeftY);
      tiles.push({
        key: `${z}/${tx}/${ty}`,
        z,
        x: wrappedX,
        y: ty,
        left,
        top,
        url: OSM_TILE_TEMPLATE.replace("{z}", String(z))
          .replace("{x}", String(wrappedX))
          .replace("{y}", String(ty)),
        fallbackUrl: CARTO_FALLBACK_TILE_TEMPLATE.replace("{z}", String(z))
          .replace("{x}", String(wrappedX))
          .replace("{y}", String(ty)),
      });
    }
  }
  return tiles;
}

/** Project ordered route coordinates onto local viewport pixel positions. */
export function projectPointsToViewport(
  points: ReadonlyArray<{ lat: number; lng: number }>,
  viewport: VanMapViewport,
  width: number,
  height: number,
): Array<{ x: number; y: number }> {
  const z = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(viewport.zoom)));
  const centerPx = latLngToWorldPx(viewport.centerLat, viewport.centerLng, z);
  const halfW = width / 2;
  const halfH = height / 2;
  return points.map((p) => {
    const world = latLngToWorldPx(p.lat, p.lng, z);
    return {
      x: Math.round((world.x - centerPx.x + halfW) * 10) / 10,
      y: Math.round((world.y - centerPx.y + halfH) * 10) / 10,
    };
  });
}

/** Build SVG midpoint arrows along longer route segments to indicate travel direction. */
export function buildRouteDirectionArrows(
  projected: ReadonlyArray<{ x: number; y: number }>,
): Array<{ cx: number; cy: number; angleDeg: number }> {
  const arrows: Array<{ cx: number; cy: number; angleDeg: number }> = [];
  for (let i = 0; i < projected.length - 1; i += 1) {
    const a = projected[i];
    const b = projected[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 38) continue;
    arrows.push({
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
      angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
    });
  }
  return arrows;
}

export interface VanOsmMapProps {
  lat?: number;
  lng?: number;
  points?: VanMapPoint[];
  activeIndex?: number | null;
  onSelectPoint?: (index: number) => void;
  height?: number;
  title?: string;
}

export const VanOsmMap: React.FC<VanOsmMapProps> = ({
  lat,
  lng,
  points,
  activeIndex = null,
  onSelectPoint,
  height = 340,
  title = "خريطة خط السير",
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 760,
    height,
  });

  const normalizedPoints = useMemo<VanMapPoint[]>(() => {
    if (Array.isArray(points) && points.length > 0) {
      return points
        .map((p) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng) }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    }
    const nLat = Number(lat);
    const nLng = Number(lng);
    if (Number.isFinite(nLat) && Number.isFinite(nLng)) {
      return [{ lat: nLat, lng: nLng }];
    }
    return [];
  }, [points, lat, lng]);

  const pointsSignature = useMemo(
    () =>
      normalizedPoints
        .map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`)
        .join("|"),
    [normalizedPoints],
  );

  const [viewport, setViewport] = useState<VanMapViewport>(() =>
    computeMapViewport(normalizedPoints, 760, height),
  );
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startCenterPx: { x: number; y: number };
    zoom: number;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40) {
        setSize({ width: Math.round(rect.width), height });
      }
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [height]);

  useEffect(() => {
    setViewport(computeMapViewport(normalizedPoints, size.width, size.height));
  }, [pointsSignature, size.width, size.height]);

  // Keep the focused pin in view if the supervisor selects one outside the current pan window.
  useEffect(() => {
    if (
      activeIndex == null ||
      activeIndex < 0 ||
      activeIndex >= normalizedPoints.length
    ) {
      return;
    }
    const target = normalizedPoints[activeIndex];
    setViewport((prev) => {
      const [pt] = projectPointsToViewport([target], prev, size.width, size.height);
      const margin = 36;
      if (
        pt.x >= margin &&
        pt.x <= size.width - margin &&
        pt.y >= margin &&
        pt.y <= size.height - margin
      ) {
        return prev;
      }
      return { ...prev, centerLat: target.lat, centerLng: target.lng };
    });
  }, [activeIndex, normalizedPoints, size.width, size.height]);

  const tiles = useMemo(
    () => buildVisibleTiles(viewport, size.width, size.height),
    [viewport, size.width, size.height],
  );

  const projected = useMemo(
    () => projectPointsToViewport(normalizedPoints, viewport, size.width, size.height),
    [normalizedPoints, viewport, size.width, size.height],
  );

  const polylinePoints = useMemo(
    () => projected.map((p) => `${p.x},${p.y}`).join(" "),
    [projected],
  );

  const arrows = useMemo(() => buildRouteDirectionArrows(projected), [projected]);

  const handleFitAll = () => {
    setViewport(computeMapViewport(normalizedPoints, size.width, size.height));
  };

  const handleZoom = (delta: number) => {
    setViewport((prev) => ({
      ...prev,
      zoom: Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, prev.zoom + delta)),
    }));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, a")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startCenterPx: latLngToWorldPx(
        viewport.centerLat,
        viewport.centerLng,
        viewport.zoom,
      ),
      zoom: viewport.zoom,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const next = worldPxToLatLng(
      drag.startCenterPx.x - dx,
      drag.startCenterPx.y - dy,
      drag.zoom,
    );
    setViewport({ centerLat: next.lat, centerLng: next.lng, zoom: drag.zoom });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      dragRef.current = null;
      setIsDragging(false);
    }
  };

  const controlBtnStyle: React.CSSProperties = {
    height: "28px",
    minWidth: "28px",
    padding: "0 8px",
    borderRadius: "6px",
    border: "1px solid #cbd5e1",
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    color: "#0f172a",
    fontSize: "12px",
    fontWeight: 800,
    cursor: "pointer",
    boxShadow: "0 1px 4px rgba(15, 23, 42, 0.14)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
  };

  return (
    <div
      ref={containerRef}
      role="region"
      aria-label={title}
      data-testid="van-tile-map"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      style={{
        position: "relative",
        width: "100%",
        height,
        borderRadius: "8px",
        overflow: "hidden",
        backgroundColor: "#e2e8f0",
        userSelect: "none",
        touchAction: "none",
        cursor: isDragging ? "grabbing" : "grab",
        direction: "ltr",
      }}
    >
      {/* Layer 1: Real OpenStreetMap raster tiles (no iframe — allowed by img-src https:) */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
        }}
      >
        {tiles.map((tile) => (
          <img
            key={tile.key}
            src={tile.url}
            alt=""
            width={TILE_SIZE}
            height={TILE_SIZE}
            draggable={false}
            referrerPolicy="strict-origin-when-cross-origin"
            onError={(e) => {
              const img = e.currentTarget;
              if (img.dataset.fallbackApplied === "1") return;
              img.dataset.fallbackApplied = "1";
              img.src = tile.fallbackUrl;
            }}
            style={{
              position: "absolute",
              left: tile.left,
              top: tile.top,
              width: TILE_SIZE,
              height: TILE_SIZE,
              display: "block",
            }}
          />
        ))}
      </div>

      {/* Layer 2: Connecting route polyline + directional chevrons */}
      {projected.length >= 2 && (
        <svg
          width={size.width}
          height={size.height}
          viewBox={`0 0 ${size.width} ${size.height}`}
          data-testid="van-route-polyline-svg"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            zIndex: 10,
          }}
        >
          <polyline
            points={polylinePoints}
            fill="none"
            stroke="#ffffff"
            strokeWidth={6}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={0.92}
          />
          <polyline
            data-testid="van-route-polyline"
            points={polylinePoints}
            fill="none"
            stroke="#170e5e"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {arrows.map((arrow, idx) => (
            <polygon
              key={idx}
              points="-5,-4 6,0 -5,4"
              fill="#170e5e"
              stroke="#ffffff"
              strokeWidth={1.2}
              transform={`translate(${arrow.cx}, ${arrow.cy}) rotate(${arrow.angleDeg})`}
            />
          ))}
        </svg>
      )}

      {/* Layer 3: Numbered interactive station pins */}
      <div style={{ position: "absolute", inset: 0, zIndex: 20, pointerEvents: "none" }}>
        {normalizedPoints.map((pt, idx) => {
          const pos = projected[idx];
          if (!pos) return null;
          if (pos.x < -30 || pos.x > size.width + 30 || pos.y < -30 || pos.y > size.height + 30) {
            return null;
          }
          const isActive = activeIndex === idx;
          const isFirst = idx === 0;
          const isLast = idx === normalizedPoints.length - 1;
          const bg = isActive
            ? "#dc2626"
            : isFirst
              ? "#15803d"
              : pt.kind === "sale"
                ? "#170e5e"
                : isLast
                  ? "#170e5e"
                  : "#0284c7";
          const pinSize = isActive ? 30 : 24;
          const tooltipText = [
            `#${idx + 1}`,
            pt.label,
            pt.detail,
            pt.timeLabel,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <button
              key={`${idx}-${pt.lat.toFixed(5)}-${pt.lng.toFixed(5)}`}
              type="button"
              data-testid={`van-map-pin-${idx + 1}`}
              title={tooltipText}
              aria-label={tooltipText}
              onClick={(e) => {
                e.stopPropagation();
                onSelectPoint?.(idx);
              }}
              style={{
                position: "absolute",
                left: pos.x,
                top: pos.y,
                transform: "translate(-50%, -50%)",
                width: pinSize,
                height: pinSize,
                minWidth: pinSize,
                minHeight: pinSize,
                padding: 0,
                borderRadius: "999px",
                border: isActive ? "3px solid #fef08a" : "2px solid #ffffff",
                backgroundColor: bg,
                color: "#ffffff",
                fontSize: isActive ? "12px" : "11px",
                fontWeight: 800,
                lineHeight: 1,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                pointerEvents: "auto",
                boxShadow: isActive
                  ? "0 0 0 3px rgba(220, 38, 38, 0.35), 0 3px 8px rgba(0, 0, 0, 0.35)"
                  : "0 2px 5px rgba(15, 23, 42, 0.35)",
                zIndex: isActive ? 30 : 20 + (idx === 0 || isLast ? 2 : 0),
              }}
            >
              {idx + 1}
            </button>
          );
        })}
      </div>

      {/* Map controls (Zoom +, Zoom -, Fit All) */}
      <div
        dir="rtl"
        style={{
          position: "absolute",
          bottom: "10px",
          right: "10px",
          zIndex: 35,
          display: "flex",
          alignItems: "center",
          gap: "5px",
        }}
      >
        <button
          type="button"
          onClick={() => handleZoom(1)}
          title="تكبير الخريطة"
          aria-label="تكبير الخريطة"
          style={controlBtnStyle}
        >
          +
        </button>
        <button
          type="button"
          onClick={() => handleZoom(-1)}
          title="تصغير الخريطة"
          aria-label="تصغير الخريطة"
          style={controlBtnStyle}
        >
          −
        </button>
        {normalizedPoints.length > 1 && (
          <button
            type="button"
            onClick={handleFitAll}
            title="إظهار كل النقاط على الخريطة"
            style={{ ...controlBtnStyle, fontSize: "11px", fontWeight: 700 }}
          >
            إظهار الكل ({normalizedPoints.length})
          </button>
        )}
      </div>

      {/* OpenStreetMap Attribution */}
      <div
        style={{
          position: "absolute",
          bottom: "8px",
          left: "8px",
          zIndex: 35,
          backgroundColor: "rgba(255, 255, 255, 0.88)",
          color: "#475569",
          fontSize: "10px",
          fontWeight: 600,
          padding: "2px 6px",
          borderRadius: "4px",
          pointerEvents: "auto",
        }}
      >
        ©{" "}
        <a
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noreferrer"
          style={{ color: "#334155", textDecoration: "none" }}
        >
          OpenStreetMap
        </a>
      </div>
    </div>
  );
};
