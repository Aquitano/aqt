const lastKnown = new Map<string, string | null>();
const unsaved = new Set<string>();

/** Reads localStorage. When the browser blocks it, this tab's last value applies. */
export const readStored = (key: string): string | null => {
  if (!unsaved.has(key)) {
    try {
      lastKnown.set(key, localStorage.getItem(key));
    } catch {
      // The last known value still applies.
    }
  }
  return lastKnown.get(key) ?? null;
};

/** An empty value removes the key. */
export const writeStored = (key: string, value: string): void => {
  lastKnown.set(key, value);
  try {
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    unsaved.delete(key);
  } catch {
    unsaved.add(key);
  }
};
