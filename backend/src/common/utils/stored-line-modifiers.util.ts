/**
 * Stored line modifiers (sale_items.modifiers, held_sale_items.modifiers)
 * come in two shapes: a list, or an envelope { mods, offer | held, ... };
 * either may arrive as a JSON string. Every reader of the column goes
 * through here so an envelope is never mistaken for "no modifiers".
 */

/** The decoded stored value; null when a string is not valid JSON. */
export function decodeStoredModifiers(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (!value.trim()) return [];
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The modifiers list of either shape; null when the value holds none that can be read. */
export function storedModifierList<T = Record<string, any>>(value: unknown): T[] | null {
  const decoded = decodeStoredModifiers(value);
  if (Array.isArray(decoded)) return decoded as T[];
  const mods = decoded && typeof decoded === 'object' ? (decoded as { mods?: unknown }).mods : null;
  return Array.isArray(mods) ? (mods as T[]) : null;
}
