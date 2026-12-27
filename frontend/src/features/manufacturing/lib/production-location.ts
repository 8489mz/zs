import { settingsApi } from '@/shared/api/settings.api';

export const DEFAULT_PRODUCTION_LOCATION_KEY = 'manufacturing.default_production_location';

export type LocationOption = { id: string; name: string };

export async function loadProductionLocations(): Promise<LocationOption[]> {
  const locations = await settingsApi.locations();
  return locations.map((location) => ({ id: String(location.id), name: location.name }));
}

/** The stored default, or null when unset or no longer among the locations. */
export async function loadDefaultProductionLocation(locations: LocationOption[]): Promise<LocationOption | null> {
  const settings = (await settingsApi.settings()) as unknown as Record<string, unknown>;
  const savedId = String(settings?.[DEFAULT_PRODUCTION_LOCATION_KEY] ?? '');
  return locations.find((location) => location.id === savedId) ?? null;
}

export async function saveDefaultProductionLocation(locationId: string): Promise<void> {
  await settingsApi.update({ [DEFAULT_PRODUCTION_LOCATION_KEY]: locationId });
}
