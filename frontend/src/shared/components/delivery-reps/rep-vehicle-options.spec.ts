import { describe, expect, it } from "vitest";
import { buildRepVehicleOptions } from "./rep-vehicle-options";

// INV-VAN-REP-VEHICLE-DROPDOWN: rep edit always offers a dropdown of
// registered vehicles — fleet records AND plates already carried by
// reps (Emad trial: 1961/9471 existed only as rep plates, no fleet
// rows, so the dropdown vanished and only free text remained).
describe("buildRepVehicleOptions", () => {
  it("includes fleet vehicles and rep plates, deduped, current plate kept", () => {
    const options = buildRepVehicleOptions(
      [{ plateNumber: "9471", modelName: "Van" }],
      [
        { name: "بيتر مجدي", vehicle_plate: "9471" },
        { name: "محمود", vehicle_plate: "1961" },
        { name: "الزيكو", vehicle_plate: null },
        { name: "مكرر", vehicle_plate: " 1961 " },
      ],
      "5555",
    );
    expect(options.map((o) => o.value)).toEqual(["9471", "1961", "5555"]);
    expect(options[0].label).toContain("9471");
    expect(options[1].label).toContain("محمود");
  });

  it("empty fleet and no rep plates yields no options (manual entry only)", () => {
    expect(buildRepVehicleOptions([], [], "")).toEqual([]);
  });
});
