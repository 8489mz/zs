import { describe, expect, it } from "vitest";
import { navigationItems } from "@/app/router/registry";
import { DEFAULT_ADMIN_PERMS } from "@/features/settings/components/user-management.shared";
import {
  parityDifferences,
  permissionKeys,
  routePaths,
  serverHandlers,
  uiFeatures,
  uiPermission,
  undecidedRoutes,
} from "./server-parity/parity.spec-util";
import { ROUTE_SERVER_TABLE } from "./server-parity/route-server-table";
import {
  NAVIGATION_KEY_PINS,
  NO_FEATURE_ENTRY,
  NO_PERMISSION_ENTRY,
  PARITY_PINS,
  UNGRANTABLE_PERMISSION_ROUTES,
} from "./server-parity/route-parity-pins";

/*
 * UI routes follow the server. For every route in appRoutes the feature and
 * permission the router asks for are compared with what the backend handler
 * behind the screen declares. A difference is allowed only as an exact,
 * reasoned pin; a pin that no longer matches fails, so the lists only shrink.
 */
describe("UI route and server gate parity", () => {
  it("names a server handler, or why there is none, for every route", () => {
    expect([...routePaths].sort()).toEqual(
      Object.keys(ROUTE_SERVER_TABLE).sort(),
    );
    const unknown = Object.values(ROUTE_SERVER_TABLE).filter(
      (target) => !target.startsWith("none: ") && !serverHandlers.has(target),
    );
    expect(unknown).toEqual([]);
  });

  it("matches the server feature and permission, except for pinned reasons", () => {
    const pinned = Object.fromEntries(
      Object.entries(PARITY_PINS).map(([key, [values]]) => [key, values]),
    );
    expect(parityDifferences()).toEqual(pinned);
    expect(Object.values(PARITY_PINS).filter(([, reason]) => !reason)).toEqual(
      [],
    );
  });

  it("has an explicit feature and permission entry for every route", () => {
    const undecided = undecidedRoutes();
    expect(undecided.feature.sort()).toEqual(
      Object.keys(NO_FEATURE_ENTRY).sort(),
    );
    expect(undecided.permission.sort()).toEqual(
      Object.keys(NO_PERMISSION_ENTRY).sort(),
    );
  });

  it("never shows a navigation link wider than the screen it opens", () => {
    const wider = navigationItems
      .filter((item) => !item.platformOnly)
      .filter((item) => {
        const link = permissionKeys(item.key);
        const screen = permissionKeys(item.to);
        const featureGap = uiFeatures(item.to).some(
          (code) => !uiFeatures(item.key).includes(code),
        );
        const permissionGap =
          screen.length > 0 &&
          (link.length === 0 || link.some((key) => !screen.includes(key)));
        return permissionGap || (featureGap && uiFeatures(item.key).length > 0);
      })
      .map((item) => item.key);
    expect(wider.sort()).toEqual(Object.keys(NAVIGATION_KEY_PINS).sort());
  });

  it("asks only for permissions a user can actually be granted", () => {
    const catalog = new Set<string>(DEFAULT_ADMIN_PERMS);
    const ungrantable = routePaths.filter((route) => {
      const rule = uiPermission(route);
      return (
        rule !== "open" &&
        !rule
          .slice(4)
          .split(",")
          .some((key) => catalog.has(key))
      );
    });
    expect(ungrantable.sort()).toEqual(
      [...UNGRANTABLE_PERMISSION_ROUTES].sort(),
    );
  });
});
