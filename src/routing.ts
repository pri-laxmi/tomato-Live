import { distance, type Point } from "./geo.js";
export interface RouteOrder extends Point {
  id: string;
  status: string;
  pickup_lat: number;
  pickup_lng: number;
}
export interface Stop extends Point {
  order_id: string;
  type: "pickup" | "delivery";
}
export interface Plan {
  stops: Stop[];
  distance_km: number;
  arrival_km: Record<string, number>;
}
export function planRoute(start: Point, orders: RouteOrder[]): Plan {
  let best: Plan = { stops: [], distance_km: Infinity, arrival_km: {} };
  const search = (
    at: Point,
    remaining: RouteOrder[],
    picked: Set<string>,
    stops: Stop[],
    km: number,
    arrival: Record<string, number>,
  ) => {
    if (!remaining.length) {
      if (km < best.distance_km)
        best = { stops, distance_km: km, arrival_km: arrival };
      return;
    }
    for (const o of remaining) {
      const isPicked = o.status === "PICKED_UP" || picked.has(o.id);
      const next: Stop = {
        order_id: o.id,
        type: isPicked ? "delivery" : "pickup",
        lat: isPicked ? o.lat : o.pickup_lat,
        lng: isPicked ? o.lng : o.pickup_lng,
      };
      const traveled = km + distance(at, next);
      const newPicked = new Set(picked);
      newPicked.add(o.id);
      search(
        next,
        isPicked ? remaining.filter((x) => x.id !== o.id) : remaining,
        newPicked,
        [...stops, next],
        traveled,
        isPicked ? { ...arrival, [o.id]: traveled } : arrival,
      );
    }
  };
  if (orders.length > 2)
    throw new Error("Route batching supports at most two orders");
  search(start, orders, new Set(), [], 0, {});
  return best;
}
export function batchCompatible(
  start: Point,
  existing: RouteOrder[],
  candidate: RouteOrder,
) {
  if (!existing.length) return true;
  if (existing.length >= 2 || existing.some((o) => o.status === "PICKED_UP"))
    return false;
  if (
    existing.some(
      (o) =>
        distance(
          { lat: o.pickup_lat, lng: o.pickup_lng },
          { lat: candidate.pickup_lat, lng: candidate.pickup_lng },
        ) > 0.5,
    )
  )
    return false;
  const combined = planRoute(start, [...existing, candidate]);
  return [...existing, candidate].every(
    (o) =>
      combined.arrival_km[o.id] <= planRoute(start, [o]).arrival_km[o.id] + 2,
  );
}
