/**
 * KDS-TV — Course pacing (Hold & Fire)
 *
 * Works out which course a ticket belongs to and whether it should wait for an
 * earlier one of the same table. The course comes from the dishes' menu
 * categories; a station named on the ticket (COURSE_ORDER) wins if there is one.
 *
 * It is only advice to the cook: a held ticket can still be started or bumped.
 */

import type { CompletedKot, HoldStatus, KDSKot, KDSKotItem } from "../types";
import { getCourseNumber, getItemStationId } from "../types";
import { isFullyCancelled } from "./cancelled";

const STARTER_CATEGORIES = [
  "cat-starters", "4cd3a8d0-c68b-4072-afa3-063df179504d",
  "cat-bruschetta", "3f7f530a-d03b-4ec7-82a8-b92ab9dea728",
  "cat-salads", "833f4bfb-902e-4837-aa97-9b4814496fcf",
];
const DESSERT_CATEGORIES = ["cat-desserts", "fc524c1b-f441-46de-a2ac-d184ae06b16e"];
/** Go out whenever they are ready: never wait and never hold food back */
const UNPACED_CATEGORIES = [
  "cat-refreshments", "17cb63b9-dbf5-4fcf-9f2b-8dfc1664d604",
  "383a8545-3442-4c5e-b977-7af87e9a1d65", // Add-ons
];

const STARTER_NAME = /\b(starter|bruschetta|garlic bread|crostini|fries|salad|soup)/i;
const DESSERT_NAME = /\b(dessert|tiramisu|pan+a cotta|brownie|ice cream|gelato)/i;

/** 1 = starters, 2 = mains, 3 = desserts, 0 = not paced (drinks, add-ons) */
export function getItemCourse(item: KDSKotItem): number {
  const cat = item.categoryId;
  if (cat) {
    if (STARTER_CATEGORIES.includes(cat)) return 1;
    if (DESSERT_CATEGORIES.includes(cat)) return 3;
    if (UNPACED_CATEGORIES.includes(cat)) return 0;
  }
  if (DESSERT_NAME.test(item.name)) return 3;
  if (STARTER_NAME.test(item.name)) return 1;
  // Whatever else the pantry makes is a drink
  return getItemStationId(item) === "beverages-pantry" ? 0 : 2;
}

/** A mixed ticket counts as its earliest course, so it is never held for itself. */
export function getKotCourse(kot: KDSKot): number {
  const byStation = getCourseNumber(kot.station);
  if (byStation > 0) return byStation;
  const courses = kot.items.filter((i) => !i.cancelled).map(getItemCourse).filter((c) => c > 0);
  return courses.length > 0 ? Math.min(...courses) : 0;
}

const isDone = (k: KDSKot) => k.status === "READY" || k.status === "SERVED";
const time = (iso: string) => new Date(iso).getTime();

/**
 * HOLD: not started yet, and an earlier course fired before (or with) it is
 * still cooking. A starter added later never holds a main that came first.
 * FIRE: it was waiting, and the earlier courses are now done.
 * Dine-in only: takeaway and delivery leave in one go.
 */
export function computeHoldStatusMap(kots: KDSKot[], completed: CompletedKot[] = []): Map<string, HoldStatus> {
  const result = new Map<string, HoldStatus>();
  const onBoard = new Set(kots.map((k) => k.kotId));
  const byOrder = new Map<string, KDSKot[]>();
  for (const kot of kots) {
    if (isFullyCancelled(kot)) continue;
    byOrder.set(kot.orderId, [...(byOrder.get(kot.orderId) ?? []), kot]);
  }

  for (const [orderId, group] of byOrder) {
    // A station's part can be in history while the ticket is still cooking
    const finished = completed.filter((k) => k.orderId === orderId && !onBoard.has(k.kotId));

    for (const kot of group) {
      if (kot.status !== "PENDING") continue;
      if (kot.orderMode && kot.orderMode !== "DINE_IN") continue;
      const course = getKotCourse(kot);
      if (course === 0) continue;

      const isEarlier = (other: KDSKot) => {
        const c = getKotCourse(other);
        return other.kotId !== kot.kotId && c > 0 && c < course && time(other.createdAt) <= time(kot.createdAt);
      };

      const earlier = group.filter(isEarlier);
      if (earlier.some((k) => !isDone(k))) {
        result.set(kot.kotId, "HOLD");
      } else if (
        earlier.length > 0 ||
        finished.some((k) => isEarlier(k) && time(k.completedAt) > time(kot.createdAt))
      ) {
        result.set(kot.kotId, "FIRE");
      }
    }
  }
  return result;
}
