import { useEffect, useState } from "react";
import { FEED_CATEGORIES } from "./feedCategories";
import { CHIP_RE, MAX_CHIPS } from "./feedChips";

/** The Home tag bar picked for this viewer, or null while it loads. */
export function useFeedChips(userId: string | null | undefined): readonly string[] | null {
  const [chips, setChips] = useState<readonly string[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setChips(null);
    fetch("/api/feed-chips", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { chips?: unknown } | null) => {
        if (cancelled) return;
        const list = Array.isArray(body?.chips)
          ? body.chips.filter((c): c is string => typeof c === "string" && CHIP_RE.test(c)).slice(0, MAX_CHIPS)
          : [];
        setChips(list.length > 0 ? list : FEED_CATEGORIES);
      })
      .catch(() => {
        if (!cancelled) setChips(FEED_CATEGORIES);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return chips;
}
