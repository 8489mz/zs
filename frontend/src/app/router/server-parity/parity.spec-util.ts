import { appRoutes } from "@/app/router/registry";
import {
  getRouteFeatureRequirement,
  getRoutePermissionRequirement,
  getRouteServerFeature,
  routeFeatureMap,
  routePermissionMap,
} from "@/app/router/access";
import {
  readServerHandlers,
  type ServerHandler,
} from "./server-handlers.spec-util";
import { ROUTE_SERVER_TABLE } from "./route-server-table";

export const serverHandlers = readServerHandlers();

export const routePaths: string[] = appRoutes.map(
  (route) => String(route.path).replace(/^\//, "") || "/",
);

export function uiFeatures(route: string): string[] {
  const feature = getRouteFeatureRequirement(route);
  return [...new Set([feature, getRouteServerFeature(route)])].filter(
    (code): code is string => Boolean(code),
  );
}

export function uiPermission(route: string): string {
  const required = getRoutePermissionRequirement(route);
  if (!required) return "open";
  if (typeof required === "string") return `any:${required}`;
  if (Array.isArray(required)) return `any:${[...required].sort().join(",")}`;
  return `all:${[...required.all].sort().join(",")}`;
}

export function permissionKeys(target: string): string[] {
  const rule = uiPermission(target);
  return rule === "open" ? [] : rule.slice(4).split(",");
}

export function serverFeatures(handler: ServerHandler): string[] {
  return [handler.feature, handler.extraFeature].filter(
    (code): code is string => Boolean(code),
  );
}

export function serverPermission(handler: ServerHandler): string {
  const { required, requiredAny } = handler;
  if (requiredAny.length && !required.length)
    return `any:${[...requiredAny].sort().join(",")}`;
  if (required.length === 1 && !requiredAny.length) return `any:${required[0]}`;
  if (required.length && !requiredAny.length)
    return `all:${[...required].sort().join(",")}`;
  if (!required.length) return "open";
  return `all:${[...required].sort().join(",")}+any:${[...requiredAny].sort().join(",")}`;
}

/** Every UI/server difference today, keyed by '<route> feature|permission'. */
export function parityDifferences(): Record<string, string> {
  const differences: Record<string, string> = {};
  for (const route of routePaths) {
    const handler = serverHandlers.get(ROUTE_SERVER_TABLE[route]);
    if (!handler) continue;
    const features = [uiFeatures(route), serverFeatures(handler)].map(
      (list) => [...list].sort().join("+") || "none",
    );
    if (features[0] !== features[1])
      differences[`${route} feature`] =
        `ui=${features[0]} server=${features[1]}`;
    const permissions = [uiPermission(route), serverPermission(handler)];
    if (permissions[0] !== permissions[1]) {
      differences[`${route} permission`] =
        `ui=${permissions[0]} server=${permissions[1]}`;
    }
  }
  return differences;
}

const hasEntry = (map: Record<string, unknown>, route: string) =>
  Boolean(map[route] ?? map[`/${route}`]);

/** Routes that rely on a prefix fallback, or on no rule at all. */
export function undecidedRoutes() {
  return {
    feature: routePaths.filter((route) => !hasEntry(routeFeatureMap, route)),
    permission: routePaths.filter(
      (route) => !hasEntry(routePermissionMap, route),
    ),
  };
}
