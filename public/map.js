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
  constructor(container) {
    this.markers = new Map();
    this.frame = null;
    this.viewport = null;
    this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    this.map = L.map(container, {
      zoomControl: false,
      scrollWheelZoom: false,
      attributionControl: false,
    }).setView([12.9716, 77.5946], 14);
    this.map.on("zoomend", () => {
      container.dataset.zoom = String(this.map.getZoom());
    });
    container.dataset.zoom = String(this.map.getZoom());
    L.control
      .scale({ imperial: false, position: "bottomleft" })
      .addTo(this.map);
    this.outline = L.polyline([], {
      color: "white",
      weight: 9,
      opacity: 0.9,
      interactive: false,
    }).addTo(this.map);
    this.route = L.polyline([], {
      color: "#47795e",
      weight: 5,
      opacity: 0.95,
      dashArray: "10 7",
      className: "delivery-route",
      interactive: false,
    }).addTo(this.map);
    this.resize = new ResizeObserver(() =>
      this.map.invalidateSize({ pan: false }),
    );
    this.resize.observe(container);
    this.paintNeighborhood({ lat: 12.9716, lng: 77.5946 });
  }
  paintNeighborhood(center) {
    if (this.neighborhood) this.neighborhood.remove();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 1200 900");
    svg.setAttribute("aria-hidden", "true");
    const xs = Array.from(
      { length: 13 },
      (_, i) => i * 100 + (i > 0 && i < 12 ? Math.sin(i * 2) * 12 : 0),
    );
    const ys = Array.from(
      { length: 13 },
      (_, i) => i * 75 + (i > 0 && i < 12 ? Math.cos(i * 1.7) * 8 : 0),
    );
    let art = '<rect width="1200" height="900" fill="#efeee7"/>';
    for (let row = 0; row < 12; row++)
      for (let col = 0; col < 12; col++) {
        const x = xs[col] + 12,
          y = ys[row] + 12,
          w = xs[col + 1] - xs[col] - 24,
          h = ys[row + 1] - ys[row] - 24;
        if ((row * 7 + col * 3) % 17 === 0) {
          art +=
            '<rect x="' +
            x +
            '" y="' +
            y +
            '" width="' +
            w +
            '" height="' +
            h +
            '" rx="12" fill="#d9e5d2"/>';
          for (let i = 0; i < 3; i++)
            art +=
              '<circle cx="' +
              (x + 15 + i * 16) +
              '" cy="' +
              (y + h / 2 + (i % 2) * 6) +
              '" r="7" fill="#c0d3b5"/>';
        } else {
          const color = (row + col) % 3 === 0 ? "#e0dfd6" : "#e5e3da";
          art +=
            '<rect x="' +
            x +
            '" y="' +
            y +
            '" width="' +
            w * 0.45 +
            '" height="' +
            h +
            '" rx="4" fill="' +
            color +
            '" stroke="#d8d7cd" stroke-width="1"/>';
          art +=
            '<rect x="' +
            (x + w * 0.55) +
            '" y="' +
            y +
            '" width="' +
            w * 0.45 +
            '" height="' +
            h * 0.58 +
            '" rx="4" fill="' +
            color +
            '" stroke="#d8d7cd" stroke-width="1"/>';
          art +=
            '<rect x="' +
            (x + w * 0.55) +
            '" y="' +
            (y + h * 0.7) +
            '" width="' +
            w * 0.45 +
            '" height="' +
            h * 0.3 +
            '" rx="3" fill="#e2dfd5"/>';
        }
      }
    const roads = xs
      .map((x) => "M" + x + " 0V900")
      .concat(ys.map((y) => "M0 " + y + "H1200"))
      .join(" ");
    art +=
      '<path d="' +
      roads +
      '" fill="none" stroke="#d8d6cb" stroke-width="12"/><path d="' +
      roads +
      '" fill="none" stroke="#fffdf6" stroke-width="9"/>';
    art +=
      '<path d="M-20 720Q200 580 360 600T750 360T1230 180" fill="none" stroke="#d5d2c4" stroke-width="26"/><path d="M-20 720Q200 580 360 600T750 360T1230 180" fill="none" stroke="#faf5e5" stroke-width="22"/>';
    art +=
      '<g font-family="system-ui,sans-serif" font-size="10" fill="#9b9b8e" letter-spacing="1"><text x="450" y="415">GARDEN QUARTER</text><text x="670" y="605">MARKET WALK</text><text x="300" y="710">RIVERSIDE</text></g>';
    svg.innerHTML = art;
    this.neighborhood = L.svgOverlay(
      svg,
      [
        [center.lat - 0.012, center.lng - 0.016],
        [center.lat + 0.012, center.lng + 0.016],
      ],
      { interactive: false, opacity: 1 },
    ).addTo(this.map);
    this.neighborhood.bringToBack();
  }
  zoomBy(delta) {
    this.map.setZoom(this.map.getZoom() + delta);
  }
  update({ key, points, markers, route }) {
    if (this.key !== key || !this.viewport) {
      this.key = key;
      this.viewport = true;
      const bounds = L.latLngBounds(
        [...points, ...route].map((p) => [p.lat, p.lng]),
      );
      this.paintNeighborhood(bounds.getCenter());
      this.map.invalidateSize({ pan: false });
      this.map.fitBounds(
        L.latLngBounds([...points, ...route].map((p) => [p.lat, p.lng])),
        {
          padding: [55, 65],
          maxZoom: 16,
          animate: false,
        },
      );
    }
    const coords = route.map((p) => [p.lat, p.lng]);
    this.outline.setLatLngs(coords);
    this.route.setLatLngs(coords);
    const ids = new Set(markers.map((m) => m.id));
    for (const [id, entry] of this.markers)
      if (!ids.has(id)) {
        entry.marker.remove();
        this.markers.delete(id);
      }
    const now = performance.now();
    for (const m of markers) {
      let entry = this.markers.get(m.id);
      if (!entry) {
        const isRider = !["restaurant", "destination"].includes(m.id);
        const icon = L.divIcon({
          className: "delivery-pin " + (isRider ? "rider-pin" : m.id + "-pin"),
          iconSize: [44, 44],
          iconAnchor: [22, 22],
          html:
            '<span class="street-pin-symbol">' +
            m.symbol +
            '</span><span class="street-pin-label"></span>',
        });
        const marker = L.marker([m.position.lat, m.position.lng], {
          icon,
          title: m.label,
          keyboard: true,
          zIndexOffset: isRider ? 1000 : 0,
        }).addTo(this.map);
        const node = marker.getElement();
        node.dataset.markerId = m.id;
        node.querySelector(".street-pin-label").textContent = m.label;
        entry = {
          marker,
          node,
          current: m.position,
          from: m.position,
          target: m.position,
          started: now,
          isRider,
        };
        this.markers.set(m.id, entry);
      }
      if (distanceKm(entry.target, m.position) > 0.000001) {
        entry.from = entry.isRider ? entry.current : m.position;
        entry.target = m.position;
        entry.started = now;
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
      const points = routePoints(entry.from, [entry.target]);
      const length = points
        .slice(1)
        .reduce((sum, p, i) => sum + distanceKm(points[i], p), 0);
      entry.current = advance(entry.from, entry.target, length * fraction);
      entry.marker.setLatLng([entry.current.lat, entry.current.lng]);
      entry.node.dataset.position =
        entry.current.lat.toFixed(7) + "," + entry.current.lng.toFixed(7);
      if (entry.isRider && length > 0.000001) {
        const next = routePoints(entry.current, [entry.target])[1];
        if (next) {
          const angle =
            (Math.atan2(
              -(next.lat - entry.current.lat),
              (next.lng - entry.current.lng) *
                Math.cos((entry.current.lat * Math.PI) / 180),
            ) *
              180) /
            Math.PI;
          entry.node.querySelector(".street-pin-symbol").style.transform =
            "rotate(" + angle + "deg)";
        }
      }
      if (fraction < 1 && length > 0.000001) moving = true;
    }
    this.frame = moving ? requestAnimationFrame((t) => this.draw(t)) : null;
  }
}
