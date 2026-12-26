/**
 * Options for the rep vehicle dropdown: fleet-registered vehicles
 * plus plates already carried by reps (a plate typed on a rep is a
 * registered vehicle in practice even with no fleet row), deduped,
 * with the rep's current plate always present so it stays selected.
 */
export function buildRepVehicleOptions(
  fleetVehicles: Array<{ plateNumber: string; modelName?: string }>,
  reps: Array<{ name: string; vehicle_plate?: string | null }>,
  currentPlate: string,
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  const add = (plate: string, label: string) => {
    const value = plate.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    options.push({ value, label });
  };
  for (const vehicle of fleetVehicles) {
    add(
      vehicle.plateNumber,
      `${vehicle.plateNumber}${vehicle.modelName ? ` (${vehicle.modelName})` : ""}`,
    );
  }
  for (const rep of reps) {
    if (rep.vehicle_plate)
      add(rep.vehicle_plate, `${rep.vehicle_plate.trim()} — ${rep.name}`);
  }
  if (currentPlate) add(currentPlate, currentPlate.trim());
  return options;
}
