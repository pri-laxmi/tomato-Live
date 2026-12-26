import test from "node:test";
import assert from "node:assert/strict";
import { advance, distanceKm, routePoints } from "../public/map.js";

test("simulation follows the displayed corner and respects its distance budget", () => {
  const from = { lat: 12.97, lng: 77.59 };
  const to = { lat: 12.975, lng: 77.596 };
  const route = routePoints(from, [to]);
  assert.equal(route.length, 3);
  const first = advance(from, to, 0.2);
  assert.equal(first.lng, from.lng);
  assert.ok(Math.abs(distanceKm(from, first) - 0.2) < 0.00001);
  const cornerDistance = distanceKm(from, route[1]);
  const turned = advance(from, to, cornerDistance + 0.1);
  assert.equal(turned.lat, to.lat);
  assert.ok(turned.lng > from.lng && turned.lng < to.lng);
  assert.deepEqual(advance(from, to, 100), to);
  assert.deepEqual(advance(to, to, 0.1), to);
});

test("movement stays on the route in every direction and higher speeds cover more distance", () => {
  for (const north of [-1, 1])
    for (const east of [-1, 1]) {
      const from = { lat: 12.97, lng: 77.59 };
      const to = { lat: from.lat + north * 0.01, lng: from.lng + east * 0.01 };
      const slow = advance(from, to, 0.03),
        fast = advance(from, to, 0.3);
      assert.ok(distanceKm(from, fast) > distanceKm(from, slow));
      let point = from;
      for (let i = 0; i < 100; i++) point = advance(point, to, 0.05);
      assert.deepEqual(point, to);
    }
});
