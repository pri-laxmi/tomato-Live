// A self-contained schematic, not a street-routing or GPS provider.
export const distanceKm = (a, b) =>
  Math.hypot(
    (a.lat - b.lat) * 111,
    (a.lng - b.lng) * 111 * Math.cos((a.lat * Math.PI) / 180),
  );
export function routePoints(from, stops) {
  const points = [from];
  for (const stop of stops) {
    const previous = points.at(-1);
    const corner = { lat: stop.lat, lng: previous.lng };
    if (distanceKm(previous, corner) > 0.000001) points.push(corner);
    if (distanceKm(points.at(-1), stop) > 0.000001) points.push(stop);
  }
  return points;
}
export function advance(from, target, km) {
  const points = routePoints(from, [target]);
  let position = from;
  for (const next of points.slice(1)) {
    const length = distanceKm(position, next);
    if (length > km) {
      const fraction = km / length;
      return {
        lat: position.lat + (next.lat - position.lat) * fraction,
        lng: position.lng + (next.lng - position.lng) * fraction,
      };
    }
    km -= length;
    position = next;
  }
  return { lat: target.lat, lng: target.lng };
}

export class DeliveryMap {
  constructor(svg) {
    this.svg = svg;
    this.markers = new Map();
    this.viewport = null;
    this.frame = null;
    this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    for (const child of [...svg.children])
      if (
        !["defs"].includes(child.tagName.toLowerCase()) &&
        !["map-route", "map-markers"].includes(child.id)
      )
        child.remove();
    const ns = "http://www.w3.org/2000/svg";
    this.roads = document.createElementNS(ns, "g");
    this.roads.id = "map-roads";
    svg.insertBefore(this.roads, document.getElementById("map-route"));
  }
  update({ key, points, markers, route, zoom }) {
    if (this.key !== key || !this.viewport) {
      this.key = key;
      const lats = points.map((p) => p.lat),
        lngs = points.map((p) => p.lng);
      this.viewport = {
        lat: (Math.min(...lats) + Math.max(...lats)) / 2,
        lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
        latSpan: Math.max(0.014, Math.max(...lats) - Math.min(...lats) + 0.008),
        lngSpan: Math.max(0.025, Math.max(...lngs) - Math.min(...lngs) + 0.012),
      };
    }
    const v = this.viewport;
    this.project = (p) => ({
      x: 400 + ((p.lng - v.lng) / v.lngSpan) * 800 * zoom,
      y: 200 - ((p.lat - v.lat) / v.latSpan) * 400 * zoom,
    });
    const path = (list) =>
      list
        .map((p, i) => {
          const q = this.project(p);
          return `${i ? "L" : "M"}${q.x.toFixed(2)},${q.y.toFixed(2)}`;
        })
        .join(" ");
    const roads = [];
    for (let i = -12; i <= 12; i++) {
      const x = this.project({ lat: v.lat, lng: v.lng + i * 0.002 }).x;
      const y = this.project({ lat: v.lat + i * 0.002, lng: v.lng }).y;
      roads.push(`M${x} 0V400`, `M0 ${y}H800`);
    }
    // Roads through actual stops keep the schematic route geographically consistent.
    for (const p of route) {
      const q = this.project(p);
      roads.push(`M${q.x} 0V400`, `M0 ${q.y}H800`);
    }
    const scaleMetres = Math.round(
      ((v.lngSpan / zoom) * 111000 * Math.cos((v.lat * Math.PI) / 180)) / 8,
    );
    this.roads.innerHTML = `<rect width="800" height="400" fill="#e9eee5"/><path d="${roads.join(" ")}" fill="none" stroke="#d5dccf" stroke-width="15"/><path d="${roads.join(" ")}" fill="none" stroke="#fffdf5" stroke-width="11"/><g fill="#50664b" font-size="11" text-anchor="middle"><text x="766" y="23">N</text><path d="M766 30l-5 14h10Z"/><rect x="598" y="348" width="120" height="26" rx="6" fill="#fffdf5"/><text x="658" y="359">≈ ${scaleMetres} m</text><path d="M608 363v5h100v-5" fill="none" stroke="#50664b"/></g>`;
    const d = path(route);
    document.getElementById("map-route").innerHTML =
      route.length > 1
        ? `<path d="${d}" class="route-outline"/><path d="${d}" class="delivery-route"/>`
        : "";
    const ids = new Set(markers.map((m) => m.id));
    for (const [id, marker] of this.markers)
      if (!ids.has(id)) {
        marker.node.remove();
        this.markers.delete(id);
      }
    const now = performance.now();
    for (const m of markers) {
      let entry = this.markers.get(m.id);
      if (!entry) {
        const node = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "g",
        );
        node.classList.add("delivery-pin");
        node.dataset.markerId = m.id;
        const title = document.createElementNS(node.namespaceURI, "title");
        title.textContent = m.label;
        node.append(title);
        const shape = document.createElementNS(node.namespaceURI, "g");
        shape.innerHTML = `<circle class="pin-halo" r="23" fill="${m.color}" opacity=".16"/><circle r="16" fill="${m.color}" stroke="white" stroke-width="3"/><text y="5" text-anchor="middle" fill="white" font-size="15">${m.symbol}</text><rect x="-48" y="25" width="96" height="21" rx="8" fill="#fffefa"/><text class="map-pin-label" y="39" text-anchor="middle"></text>`;
        shape.querySelector(".map-pin-label").textContent = m.label;
        node.append(shape);
        document.getElementById("map-markers").append(node);
        entry = {
          node,
          current: m.position,
          target: m.position,
          from: m.position,
          started: now,
          isRider: !["restaurant", "destination"].includes(m.id),
          icon: shape.querySelector("text"),
        };
        this.markers.set(m.id, entry);
      }
      if (distanceKm(entry.target, m.position) > 0.000001) {
        entry.from = entry.current;
        entry.target = m.position;
        entry.started = now;
        if (["restaurant", "destination"].includes(m.id)) {
          entry.from = m.position;
          entry.current = m.position;
        }
      }
      entry.node.classList.toggle("assigned-rider", !!m.active);
      entry.node.classList.toggle("stale-rider", !!m.stale);
      entry.node.dataset.lat = String(m.position.lat);
      entry.node.dataset.lng = String(m.position.lng);
    }
    if (!this.frame) this.draw(now);
  }
  draw(now) {
    let moving = false;
    for (const entry of this.markers.values()) {
      const fraction = this.reducedMotion.matches
        ? 1
        : Math.min(1, (now - entry.started) / 4500);
      const route = routePoints(entry.from, [entry.target]);
      const length = route
        .slice(1)
        .reduce((sum, p, i) => sum + distanceKm(route[i], p), 0);
      entry.current = advance(entry.from, entry.target, length * fraction);
      const p = this.project(entry.current);
      if (entry.isRider && length > 0.000001) {
        const next = routePoints(entry.current, [entry.target])[1];
        if (next) {
          const q = this.project(next);
          entry.icon.setAttribute(
            "transform",
            `rotate(${(Math.atan2(q.y - p.y, q.x - p.x) * 180) / Math.PI})`,
          );
        }
      }
      entry.node.setAttribute(
        "transform",
        `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})`,
      );
      if (fraction < 1 && length > 0.000001) moving = true;
    }
    this.frame = moving ? requestAnimationFrame((t) => this.draw(t)) : null;
  }
}
