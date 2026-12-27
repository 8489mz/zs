import { afterEach, describe, expect, it } from "vitest";
import { hasRequiredFeature } from "@/app/router/access";
import { DEFAULT_ADMIN_PERMS } from "@/features/settings/components/user-management.shared";
import { useAuthStore } from "@/stores/auth-store";
import type { AppSettings } from "@/types/domain";
import type { AuthUser } from "@/types/auth";
import contractJson from "./server-parity/server-activity-contract.json";
import { ACTIVITY_PINS } from "./server-parity/activity-parity-pins";
import {
  routePaths,
  serverFeatures,
  serverHandlers,
} from "./server-parity/parity.spec-util";
import { ROUTE_SERVER_TABLE } from "./server-parity/route-server-table";

/*
 * The UI's vertical decision against the server's, for every activity on every plan.
 * Server answers come from server-activity-contract.json, pinned by the backend spec
 * vertical-activity-matrix.spec.ts.
 *
 *  1. The UI never opens a vertical screen whose server feature is refused.
 *  2. The UI hides no vertical screen that the activity's own default features grant.
 */

/** Typed here: empty arrays in the JSON would otherwise be inferred as never[]. */
interface ActivityContract {
  verticalFeatures: string[];
  activities: Record<
    string,
    {
      pillar: string;
      defaults: string[];
      results: {
        plans: string[];
        accepts: string[];
        features: string[];
        refused: string[];
      }[];
    }
  >;
}

const contract = contractJson as ActivityContract;

const user = {
  role: "admin",
  permissions: [...DEFAULT_ADMIN_PERMS],
} as unknown as AuthUser;

const MODULE_SWITCHES = [
  "restaurantModuleEnabled",
  "enablePharmacyModule",
  "enableMobileStoreFeatures",
  "manufacturingModuleEnabled",
  "importModuleEnabled",
  "contractingModuleEnabled",
  "maritimeFreightModuleEnabled",
  "vanSalesModuleEnabled",
];

const verticalRoutes = routePaths.flatMap((route) => {
  const handler = serverHandlers.get(ROUTE_SERVER_TABLE[route]);
  return (handler ? serverFeatures(handler) : [])
    .filter((feature) => contract.verticalFeatures.includes(feature))
    .map((feature) => ({ route, feature }));
});

/** Features the session lists for the UI that the server guard refuses on that plan. */
function listedButRefused(): string[] {
  return Object.entries(contract.activities)
    .flatMap(([activity, profile]) =>
      profile.results.flatMap((result) =>
        result.refused.map(
          (code) => `${activity} ${code} ${result.plans.join(",")}`,
        ),
      ),
    )
    .sort();
}

function violations(withSwitches: boolean): {
  openedRefused: string[];
  hiddenDefault: string[];
} {
  const openedRefused = new Set<string>();
  const hiddenDefault = new Set<string>();
  for (const [activity, profile] of Object.entries(contract.activities)) {
    const settings = {
      activityType: activity,
      businessIndustry: activity,
      ...Object.fromEntries(
        withSwitches ? MODULE_SWITCHES.map((key) => [key, true]) : [],
      ),
    } as unknown as AppSettings;
    for (const result of profile.results) {
      useAuthStore.setState({
        tenant: {
          id: "t1",
          activityType: activity,
          pillar: profile.pillar,
          features: result.features,
        } as never,
      });
      for (const { route, feature } of verticalRoutes) {
        const open = hasRequiredFeature(route, user, settings);
        if (open && !result.accepts.includes(feature))
          openedRefused.add(`${activity} ${route}`);
        if (
          !open &&
          !withSwitches &&
          profile.defaults.includes(feature) &&
          result.accepts.includes(feature)
        ) {
          hiddenDefault.add(`${activity} ${route}`);
        }
      }
    }
  }
  return {
    openedRefused: [...openedRefused].sort(),
    hiddenDefault: [...hiddenDefault].sort(),
  };
}

describe("activity matrix: UI vertical decision agrees with the server", () => {
  afterEach(() => useAuthStore.setState({ tenant: null }));

  it("covers every vertical controller that has a screen in appRoutes", () => {
    const covered = new Set(verticalRoutes.map(({ feature }) => feature));
    const uncovered = contract.verticalFeatures.filter(
      (code) => !covered.has(code),
    );
    expect(uncovered).toEqual(ACTIVITY_PINS.verticalsWithoutAppRoute);
  });

  it("lists for the UI only what the server accepts, except the pinned plan gaps", () => {
    expect(listedButRefused()).toEqual(ACTIVITY_PINS.listedButRefused);
  });

  it("opens no refused screen and hides no default one", () => {
    expect(violations(false)).toEqual({
      openedRefused: ACTIVITY_PINS.openedRefused,
      hiddenDefault: ACTIVITY_PINS.hiddenDefault,
    });
  });

  it("opens no refused screen with every module switch on", () => {
    expect(violations(true).openedRefused).toEqual(
      ACTIVITY_PINS.openedRefusedWithSwitches,
    );
  });
});
