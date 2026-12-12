import { useEffect, useState } from "react";

/**
 * Whether the screen is wide enough for a record to sit beside the answer. Narrower, the
 * record opens under the sentence that cited it. A browser without `matchMedia` is narrow.
 */
export function useWideScreen(query = "(min-width: 900px)"): boolean {
  const [wide, setWide] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const preference = window.matchMedia?.(query);
    if (!preference) return undefined;
    const update = () => setWide(preference.matches);
    update();
    preference.addEventListener?.("change", update);
    return () => preference.removeEventListener?.("change", update);
  }, [query]);
  return wide;
}
