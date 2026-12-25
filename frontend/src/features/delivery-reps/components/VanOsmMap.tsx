import React from "react";

/**
 * INV-VAN-OSM-MAP: supervisor route/live maps embed OpenStreetMap.
 * The Google embed was blocked by the app CSP (default-src 'self',
 * no frame-src) and rendered "This content is blocked" on device.
 * OSM embed + an explicit frame-src for www.openstreetmap.org in
 * deploy/nginx/security-headers.conf is the working pair; the
 * numbered station list beside the map carries every point, the
 * marker shows the focused/last point.
 */
export function osmEmbedUrl(lat: number, lng: number, span = 0.02): string {
  const bbox = [lng - span, lat - span, lng + span, lat + span]
    .map((n) => n.toFixed(6))
    .join("%2C");
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${lat}%2C${lng}`;
}

export const VanOsmMap: React.FC<{
  lat: number;
  lng: number;
  height?: number;
  title?: string;
}> = ({ lat, lng, height = 320, title = "خريطة خط السير" }) => (
  <iframe
    title={title}
    src={osmEmbedUrl(Number(lat), Number(lng))}
    style={{ width: "100%", height, border: 0, borderRadius: 8 }}
    loading="lazy"
  />
);
