import { Array as Arr } from "effect";
import type { FeedItem } from "@timmo001/effect-upnext";

// The live items a check opens. When a person asked, that's every one set to
// auto-open, whatever the switch says. Otherwise only the new ones open, and
// none at startup or with the switch off.
export const itemsToOpen = (check: {
  readonly asked: boolean;
  readonly startup: boolean;
  readonly enabled: boolean;
  readonly items: ReadonlyArray<FeedItem>;
  readonly fresh: ReadonlyArray<FeedItem>;
}) =>
  Arr.filter(
    check.asked
      ? check.items
      : check.startup || !check.enabled
        ? []
        : check.fresh,
    ({ autoOpen, item }) => autoOpen && item.kind === "live",
  );
