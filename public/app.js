import { api, track } from "./client.js";
import { DeliveryMap, advance, distanceKm, routePoints } from "./map.js";
const deliveryMap = new DeliveryMap(document.getElementById("delivery-map"));

const $ = (id) => document.getElementById(id);
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const label = (status) =>
  ({
    PLACED: "Placed",
    ACCEPTED: "Preparing",
    READY: "Ready",
    PICKED_UP: "On the way",
    DELIVERED: "Delivered",
    CANCELLED: "Cancelled",
  })[status] || status;
const short = (id) => (id ? `#${id.slice(0, 6).toUpperCase()}` : "—");
const money = (amount) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(amount / 100);
const near = { lat: 12.9716, lng: 77.5946 };
const key = "tomato.workspace.v1";
let saved = {};
try {
  saved = JSON.parse(sessionStorage.getItem(key) || "{}");
} catch {}
const state = {
  actors: saved.actors || { customers: [], restaurants: [], riders: [] },
  role: saved.role || "customer",
  selected: saved.selected || null,
  orders: [],
  offers: {},
  assignments: {},
  positions: saved.positions || {},
  online: new Set(),
  demo: false,
  workspace: saved.workspace || false,
  restaurant: null,
  live: null,
  zoom: 1,
  busy: false,
  refreshing: false,
  ticking: false,
  asking: false,
  stream: null,
  streamKey: null,
  streamState: "idle",
  pending: null,
  disconnected: false,
};
const rolePlural = {
  customer: "customers",
  restaurant: "restaurants",
  rider: "riders",
  admin: "admins",
};
const actors = (role) => state.actors[rolePlural[role]] || [];
const actor = (role) => actors(role)[0];
const selected = () => state.orders.find((o) => o.id === state.selected);
const scope = () =>
  actor("customer") ||
  actor(state.role) ||
  actor("restaurant") ||
  actor("rider") ||
  actor("admin");
const persist = () => {
  try {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        actors: state.actors,
        role: state.role,
        selected: state.selected,
        positions: state.positions,
        workspace: state.workspace,
      }),
    );
  } catch {
    notice(
      "Browser storage is unavailable. Keep this page open to preserve your workspace.",
    );
  }
};
function notice(message, success = false) {
  $("notice").textContent = message;
  $("notice").className = `notice${success ? " success" : ""}`;
  $("notice").hidden = false;
}
function resetSupport() {
  $("support-answer").hidden = true;
  $("support-answer").textContent = "";
  $("support-source").textContent =
    "✧ Gemini support · Your order data stays the source.";
}
function message(error) {
  if (error.name === "TimeoutError")
    return "The request timed out. You can retry safely.";
  if (error.status === 401)
    return "Your session has expired. Connect your account or create a new demo workspace.";
  if (error.code === "PAYMENT_REPLAY")
    return "This payment has already been confirmed. Refresh the order.";
  if (error.code === "OFFER_EXPIRED")
    return "That offer has expired. The next offer will appear automatically.";
  if (error.code === "BATCH_ROUTE_CHANGED")
    return "The rider’s route changed. This offer will be reassigned.";
  if (error.code === "FORBIDDEN")
    return "This account does not have access to that action.";
  return error.message || "Something went wrong. Please try again.";
}
async function action(button, work) {
  if (button?.disabled) return;
  const text = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = "Working…";
  }
  try {
    await work();
  } catch (error) {
    notice(message(error));
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = text;
    }
    render();
  }
}
function pill(status) {
  return `<span class="pill ${escape(status.toLowerCase())}">${escape(label(status))}</span>`;
}
function riderName(id) {
  const index = actors("rider").findIndex((a) => a.id === id);
  return index < 0 ? short(id) : `Rider ${String(index + 1).padStart(2, "0")}`;
}
function liveForOrder() {
  return state.live?.id === state.selected ? state.live : null;
}

async function setup(button) {
  await action(button, async () => {
    if (!state.demo)
      throw new Error(
        "Demo setup is disabled on this server. Connect an existing account instead.",
      );
    const result = await api("/api/eval/actors", {
      body: {
        riders: 3,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      },
    });
    state.actors = result;
    state.workspace = true;
    state.disconnected = false;
    state.selected = null;
    state.orders = [];
    state.live = null;
    state.offers = {};
    state.assignments = {};
    state.positions = {};
    state.online = new Set();
    state.role = "customer";
    resetSupport();
    result.riders.forEach((r, i) => {
      state.positions[r.id] = {
        lat: near.lat + (i - 1) * 0.0015,
        lng: near.lng - 0.005 + i * 0.0015,
      };
      state.online.add(r.id);
    });
    state.restaurant = await api("/api/auth/me", {
      token: result.restaurants[0].token,
    });
    persist();
    await tick();
    await refresh();
    notice(
      "Workspace ready. Place an order, pay it, then switch perspectives to prepare and deliver it.",
      true,
    );
  });
}
function openOrder() {
  if (!actor("customer")) {
    notice(
      "Create a demo workspace or connect a customer account to place an order.",
    );
    if (state.demo && !state.workspace) $("setup-button").focus();
    return;
  }
  $("restaurant-id").value =
    actor("restaurant")?.id || selected()?.restaurant_id || "";
  $("order-error").hidden = true;
  $("order-dialog").showModal();
}
async function refresh() {
  if (state.refreshing || state.disconnected) return;
  const owner = scope();
  if (!owner) {
    render();
    return;
  }
  state.refreshing = true;
  try {
    const result = await api("/api/orders?limit=50", { token: owner.token });
    state.orders = result.orders;
    if (!state.orders.some((o) => o.id === state.selected)) {
      state.selected = state.orders[0]?.id || null;
      state.live = null;
      resetSupport();
    }
    if (selected() && state.restaurant?.id !== selected().restaurant_id)
      state.restaurant = await api(
        `/api/restaurants/${encodeURIComponent(selected().restaurant_id)}`,
        { token: owner.token },
      );
    await Promise.all(
      actors("rider").map(async (r) => {
        const [offers, assignments] = await Promise.all([
          api(`/api/riders/${r.id}/offers`, { token: r.token }),
          api(`/api/riders/${r.id}/assignments`, { token: r.token }),
        ]);
        state.offers[r.id] = offers.offers;
        state.assignments[r.id] = assignments;
      }),
    );
    persist();
    ensureStream();
    render();
  } catch (error) {
    notice(message(error));
  } finally {
    state.refreshing = false;
  }
}
function ensureStream() {
  const customer = actor("customer");
  const o = selected();
  const identity =
    customer && o && o.customer_id === customer.id
      ? `${o.id}:${customer.id}`
      : null;
  if (identity === state.streamKey) return;
  state.stream?.abort();
  state.stream = null;
  state.streamKey = identity;
  state.streamState = "idle";
  state.live = null;
  if (!identity) return;
  const id = o.id;
  state.stream = new AbortController();
  void track(
    id,
    customer.token,
    state.stream.signal,
    (data) => {
      if (state.selected !== id) return;
      state.live = data;
      const current = selected();
      if (current) {
        current.status = data.status;
        current.rider_id = data.rider_id;
      }
      if (data.location && data.rider_id)
        state.positions[data.rider_id] = data.location;
      render();
    },
    (status) => {
      if (state.selected === id) {
        state.streamState = status;
        renderStream();
      }
    },
  );
}
async function tick() {
  if (state.ticking || state.disconnected) return;
  state.ticking = true;
  try {
    await Promise.all(
      actors("rider")
        .filter((r) => state.online.has(r.id))
        .map(async (r) => {
          let pos = state.positions[r.id] || near;
          const target = state.assignments[r.id]?.route?.stops[0];
          if ($("movement-toggle").checked && target) {
            const speed = Number($("simulation-speed").value);
            pos = advance(pos, target, (25 / 3600) * 5 * speed);
          }
          try {
            await api(`/api/riders/${r.id}/location`, {
              token: r.token,
              body: pos,
            });
            state.positions[r.id] = { ...pos, at: Date.now() };
          } catch (error) {
            state.online.delete(r.id);
            notice(message(error));
          }
        }),
    );
    persist();
    renderMap();
    renderRiders();
    renderStats();
  } finally {
    state.ticking = false;
  }
}

function renderStats() {
  const orders = state.orders;
  $("stat-total").textContent = orders.length;
  $("nav-count").textContent = orders.length;
  $("order-count").textContent = orders.length;
  $("stat-active").textContent = orders.filter(
    (o) => o.rider_id && !["DELIVERED", "CANCELLED"].includes(o.status),
  ).length;
  $("stat-delivered").textContent = orders.filter(
    (o) => o.status === "DELIVERED",
  ).length;
  $("stat-riders").textContent = state.online.size;
}
function renderOrders() {
  const rows = state.orders;
  $("orders-empty").hidden = !!rows.length;
  $("order-list").innerHTML = rows
    .map(
      (o) =>
        `<tr class="${state.selected === o.id ? "selected" : ""}"><td><strong>${escape(short(o.id))}</strong><small>${escape(new Date(o.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</small></td><td>${pill(o.status)}</td><td>${money(o.total)}</td><td class="order-rider-name">${escape(o.rider_id ? riderName(o.rider_id) : "Finding a rider")}</td><td><button class="order-link" data-select="${escape(o.id)}" aria-label="Track order ${escape(short(o.id))}">Track ↗</button></td></tr>`,
    )
    .join("");
}
function renderProgress() {
  const o = selected(),
    live = liveForOrder();
  $("selected-label").textContent = o
    ? `${short(o.id)} · ${money(o.total)}`
    : "Select an order to get started";
  $("selected-status").textContent = o ? label(o.status) : "Waiting";
  $("selected-status").className =
    `pill ${o ? o.status.toLowerCase() : "neutral"}`;
  const eta = live?.eta_minutes;
  $("eta-value").replaceChildren(
    document.createTextNode(
      eta === null || eta === undefined ? "— " : `${eta} `,
    ),
  );
  const min = document.createElement("small");
  min.textContent = "min";
  $("eta-value").append(min);
  $("eta-note").textContent =
    o?.status === "DELIVERED"
      ? "Delivered. Thanks for following along."
      : o?.status === "CANCELLED"
        ? "This order was cancelled."
        : live?.delay_reason === "RIDER_OFFLINE"
          ? "The rider’s location is stale. Waiting for a fresh update."
          : eta != null
            ? "Distance estimate, updated with the rider’s location."
            : "An estimate appears after a rider is assigned.";
  const steps = [
    ["PLACED", "Order placed", "created_at"],
    ["ACCEPTED", "In the kitchen", "accepted_at"],
    ["READY", "Ready for pickup", "ready_at"],
    ["PICKED_UP", "On the way", "picked_up_at"],
    ["DELIVERED", "At your doorstep", "delivered_at"],
  ];
  const index = o ? steps.findIndex(([s]) => s === o.status) : -1;
  $("timeline").innerHTML = steps
    .map(
      ([s, title, time], i) =>
        `<li class="${index >= i ? "done" : ""} ${index === i ? "current" : ""}"><span class="step-dot">✓</span><div><strong>${title}</strong><small>${o?.[time] ? escape(new Date(o[time]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : index === i && s === "READY" ? (o.rider_id ? "Rider assigned" : "Searching for a rider") : " "}</small></div></li>`,
    )
    .join("");
  const actions = [];
  const add = (text, act, primary = true) =>
    actions.push(
      `<button class="button ${primary ? "primary" : "subtle"}" data-action="${act}">${text}</button>`,
    );
  if (!o)
    actions.push(
      '<p class="action-note">Start with a new order. Each perspective has its own next step.</p>',
    );
  else if (state.role === "customer") {
    if (
      o.status === "PLACED" &&
      !o.paid &&
      state.demo &&
      actor("customer")?.id === o.customer_id
    )
      add("Pay order · " + money(o.total), "pay");
    else if (o.status === "PLACED")
      actions.push(
        `<p class="action-note">${o.paid ? "Payment confirmed. Switch to Restaurant to accept the order." : "Awaiting a signed payment confirmation."}</p>`,
      );
    else if (o.status === "ACCEPTED")
      actions.push(
        '<p class="action-note">The restaurant is preparing your order.</p>',
      );
    else if (o.status === "READY")
      actions.push(
        `<p class="action-note">${o.rider_id ? "A rider is on the way to the restaurant." : "We’re finding an available rider. Switch to Rider to accept an offer."}</p>`,
      );
    else if (o.status === "PICKED_UP")
      actions.push(
        '<p class="action-note">Your rider has picked up your order. Follow the live location.</p>',
      );
    if (o.status === "PLACED" && actor("customer")?.id === o.customer_id)
      add("Cancel order", "cancel", false);
  } else if (state.role === "restaurant") {
    if (actor("restaurant")?.id !== o.restaurant_id)
      actions.push(
        '<p class="action-note">Connect the restaurant account for this order.</p>',
      );
    else if (o.status === "PLACED" && o.paid)
      add("Accept order", "accept-order");
    else if (o.status === "PLACED")
      actions.push(
        '<p class="action-note">Waiting for the customer’s payment confirmation.</p>',
      );
    else if (o.status === "ACCEPTED") add("Mark food ready", "ready");
    else
      actions.push(
        '<p class="action-note">Food is ready. The rider handles pickup and delivery.</p>',
      );
  } else {
    const rider = actors("rider").find((r) => r.id === o.rider_id);
    if (!o.rider_id)
      actions.push(
        '<p class="action-note">Accept a delivery offer from the Rider fleet section below.</p>',
      );
    else if (!rider)
      actions.push(
        '<p class="action-note">This order is assigned to another rider.</p>',
      );
    else if (o.status === "READY") add("Confirm pickup", "pickup");
    else if (o.status === "PICKED_UP") add("Complete delivery", "deliver");
  }
  $("order-actions").innerHTML = actions.join("");
  const canAsk =
    !!o && actor("customer")?.id === o.customer_id && !state.asking;
  document
    .querySelectorAll("[data-question],#ask-button,#support-question")
    .forEach((b) => (b.disabled = !canAsk));
}
function renderStream() {
  const target = $("stream-state");
  const isLive = state.streamState === "live";
  target.className = `pill ${isLive ? "live" : "neutral"}`;
  target.replaceChildren();
  const dot = document.createElement("i");
  target.append(
    dot,
    document.createTextNode(
      isLive
        ? "Live tracking"
        : state.streamState === "unauthorized"
          ? "Tracking unavailable"
          : state.streamState === "reconnecting"
            ? "Reconnecting"
            : state.streamState === "connecting"
              ? "Connecting"
              : "Select an order",
    ),
  );
}
function renderMap() {
  const o = selected();
  const restaurant = state.restaurant;
  const positions = Object.entries(state.positions).filter(
    ([id]) => state.online.has(id) || id === o?.rider_id,
  );
  const points = [
    restaurant || near,
    ...positions.map(([, p]) => p),
    ...(o ? [o] : []),
  ];
  const loc =
    liveForOrder()?.location ||
    (o?.rider_id ? state.positions[o.rider_id] : null);
  const assignment = o?.rider_id ? state.assignments[o.rider_id] : null;
  const stops =
    assignment?.route?.stops ||
    (o && restaurant && !["DELIVERED", "CANCELLED"].includes(o.status)
      ? [...(o.status !== "PICKED_UP" ? [restaurant] : []), o]
      : []);
  const terminal = o && ["DELIVERED", "CANCELLED"].includes(o.status);
  const route = !terminal && loc && stops.length ? routePoints(loc, stops) : [];
  const markers = positions.map(([id, p]) => ({
    id,
    position: p,
    color: "#47795e",
    label: riderName(id),
    symbol: "➤",
    active: id === o?.rider_id,
    stale: !terminal && (!p.at || Date.now() - p.at >= 60000),
  }));
  if (restaurant)
    markers.unshift({
      id: "restaurant",
      position: restaurant,
      color: "#c57e47",
      label: "Restaurant",
      symbol: "▤",
    });
  if (o)
    markers.unshift({
      id: "destination",
      position: o,
      color: "#8a6aac",
      label: "Drop-off",
      symbol: "⌂",
    });
  deliveryMap.update({
    key: o?.id || restaurant?.id || "empty",
    points,
    markers,
    route,
    zoom: state.zoom,
  });
  const target = assignment?.route?.stops?.[0];
  const pos = o?.rider_id ? state.positions[o.rider_id] : null;
  const arrived = target && pos && distanceKm(pos, target) < 0.015;
  $("journey-state").textContent = !o
    ? "Select an order to follow its journey"
    : o.status === "DELIVERED"
      ? "Delivered · journey complete"
      : o.status === "CANCELLED"
        ? "Journey cancelled"
        : !o.rider_id
          ? "Waiting for rider assignment"
          : liveForOrder()?.delay_reason === "RIDER_OFFLINE"
            ? "GPS offline · showing last known position"
            : arrived
              ? target.type === "pickup"
                ? "At restaurant · confirm pickup to continue"
                : "At destination · confirm delivery"
              : $("movement-toggle").checked && state.online.has(o.rider_id)
                ? o.status === "PICKED_UP"
                  ? "Riding to customer"
                  : "Riding to restaurant"
                : actors("rider").some((r) => r.id === o.rider_id)
                  ? "Simulation paused · enable demo movement"
                  : "Live rider position · waiting for next GPS update";

  $("map-empty").hidden = !!restaurant || positions.length > 0;
  $("map-caption").textContent = o?.rider_id
    ? `${riderName(o.rider_id)} · live updates every five seconds`
    : state.online.size
      ? `${state.online.size} demo riders online · location updates every five seconds`
      : "Live positions will appear when riders are online.";
}
function renderRiders() {
  const list = actors("rider");
  $("fleet-empty").hidden = !!list.length;
  $("rider-list").innerHTML = list
    .map((r, i) => {
      const assigned = state.assignments[r.id]?.orders || [];
      const allOffers = state.offers[r.id] || [];
      // A demo workspace follows its own customer's orders. Rider accounts still see all their real offers.
      const offers = state.workspace
        ? allOffers.filter((f) => state.orders.some((o) => o.id === f.order_id))
        : allOffers;
      const available = Math.max(
        0,
        r.capacity - assigned.length - allOffers.length,
      );
      const online = state.online.has(r.id);
      return `<article class="rider-tile"><div class="rider-tile-head"><div class="rider-avatar">${String(i + 1).padStart(2, "0")}</div><div><span class="rider-name">${escape(riderName(r.id))}</span><small>${escape(short(r.id))}</small></div><span class="pill ${online ? "live" : "neutral"}">${online ? "Online" : "Paused"}</span></div><div class="rider-capacity"><span>${assigned.length} active · ${allOffers.length} offered</span><span>${available}/${r.capacity} slots free</span></div><div class="rider-tile-actions"><button class="button subtle" data-rider-toggle="${escape(r.id)}">${online ? "Pause pings" : "Go online"}</button><button class="button subtle" data-rider-move="${escape(r.id)}" ${!assigned.length || !online ? "disabled" : ""}>Move to next stop ↗</button></div>${offers.map((f) => `<div class="offer"><div><span>Offer ${escape(short(f.order_id))}</span><span>${Math.max(0, Math.ceil((new Date(f.expires_at) - Date.now()) / 1000))}s left</span></div><button class="button primary" data-offer="${escape(f.offer_id)}" data-rider="${escape(r.id)}" ${state.role !== "rider" ? "disabled" : ""}>Accept delivery ↗</button></div>`).join("")}${offers.length && state.role !== "rider" ? '<p class="action-note">Switch to Rider to accept.</p>' : ""}</article>`;
    })
    .join("");
}
function render() {
  renderStats();
  renderOrders();
  renderProgress();
  renderStream();
  renderMap();
  renderRiders();
  document.querySelectorAll("[data-role]").forEach((b) => {
    const active = b.dataset.role === state.role;
    b.classList.toggle("selected", active);
    b.setAttribute("aria-pressed", String(active));
  });
  $("role-description").textContent = {
    customer: "Place an order, follow your delivery and ask for an update.",
    restaurant:
      "Accept paid orders and let riders know when the food is ready.",
    rider:
      "Accept delivery offers, collect the food and complete the delivery.",
  }[state.role];
  $("session-label").textContent = state.workspace
    ? "Demo workspace"
    : scope()
      ? "Account connected"
      : "Not connected";
  for (const id of ["setup-button", "mobile-setup-button"]) {
    $(id).disabled = state.workspace || !state.demo;
    $(id).textContent = state.workspace
      ? "Workspace connected ✓"
      : id === "setup-button"
        ? "Create demo workspace ↗"
        : "Create demo";
  }
  $("disconnect-button").hidden = !scope();
}

$("setup-button").addEventListener("click", (e) => setup(e.currentTarget));
$("mobile-setup-button").addEventListener("click", (e) =>
  setup(e.currentTarget),
);
$("new-order-button").addEventListener("click", openOrder);
$("empty-order-button").addEventListener("click", openOrder);
document
  .querySelectorAll("[data-close]")
  .forEach((b) =>
    b.addEventListener("click", () => $(b.dataset.close).close()),
  );
document.querySelectorAll("[data-role]").forEach((b) =>
  b.addEventListener("click", () => {
    state.role = b.dataset.role;
    persist();
    render();
    void refresh();
  }),
);
document.querySelectorAll("[data-nav]").forEach((a) =>
  a.addEventListener("click", () => {
    document
      .querySelectorAll("[data-nav]")
      .forEach((n) => n.classList.toggle("active", n === a));
  }),
);
$("refresh-button").addEventListener("click", (e) =>
  action(e.currentTarget, refresh),
);
$("order-list").addEventListener("click", (e) => {
  const button = e.target.closest("[data-select]");
  if (!button) return;
  state.selected = button.dataset.select;
  state.live = null;
  state.streamKey = null;
  resetSupport();
  persist();
  ensureStream();
  render();
});
$("order-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const customer = actor("customer");
  if (!customer) return;
  const destination =
    $("destination").value === "north"
      ? { lat: near.lat + 0.014, lng: near.lng + 0.004 }
      : { lat: near.lat + 0.007, lng: near.lng + 0.007 };
  const body = {
    restaurant_id: $("restaurant-id").value.trim(),
    total: Math.round(Number($("order-amount").value) * 100),
    delivery_address: destination,
  };
  const fingerprint = JSON.stringify(body);
  if (state.pending?.fingerprint !== fingerprint)
    state.pending = { fingerprint, key: crypto.randomUUID() };
  const button = $("submit-order");
  button.disabled = true;
  $("order-error").hidden = true;
  try {
    const o = await api("/api/orders", {
      token: customer.token,
      body,
      headers: { "Idempotency-Key": state.pending.key },
    });
    state.selected = o.id;
    state.pending = null;
    state.streamKey = null;
    resetSupport();
    $("order-dialog").close();
    await refresh();
    notice(
      "Order placed. Confirm its demo payment to send it to the kitchen.",
      true,
    );
  } catch (error) {
    $("order-error").textContent = message(error);
    $("order-error").hidden = false;
  } finally {
    button.disabled = false;
  }
});
$("order-actions").addEventListener("click", (e) => {
  const button = e.target.closest("[data-action]");
  if (!button) return;
  void action(button, async () => {
    const o = selected();
    if (!o) return;
    const kind = button.dataset.action;
    if (kind === "pay") {
      await api(`/api/eval/orders/${o.id}/pay`, {
        token: actor("customer")?.token,
        body: {},
      });
      notice(
        "Payment confirmed. Switch to Restaurant to accept the order.",
        true,
      );
    } else {
      const statuses = {
        cancel: "CANCELLED",
        "accept-order": "ACCEPTED",
        ready: "READY",
        pickup: "PICKED_UP",
        deliver: "DELIVERED",
      };
      const identity = ["cancel"].includes(kind)
        ? actor("customer")
        : ["accept-order", "ready"].includes(kind)
          ? actor("restaurant")
          : actors("rider").find((r) => r.id === o.rider_id);
      if (!identity)
        throw new Error("Connect the account that owns this action.");
      await api(`/api/orders/${o.id}/status`, {
        token: identity.token,
        body: { status: statuses[kind] },
      });
      notice(
        kind === "ready"
          ? "Food is ready. Dispatch is finding a rider."
          : kind === "deliver"
            ? "Delivered. Another good journey complete."
            : `Order ${label(statuses[kind]).toLowerCase()}.`,
        true,
      );
    }
    await refresh();
  });
});
$("rider-list").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  void action(button, async () => {
    const id =
      button.dataset.riderToggle ||
      button.dataset.riderMove ||
      button.dataset.rider;
    const r = actors("rider").find((a) => a.id === id);
    if (!r) return;
    if (button.dataset.riderToggle) {
      if (state.online.has(id)) {
        state.online.delete(id);
        notice(
          "Location pings paused. The server marks this rider offline after 60 seconds.",
        );
      } else {
        state.online.add(id);
        await tick();
      }
    } else if (button.dataset.riderMove) {
      const target = state.assignments[id]?.route?.stops[0];
      if (target) {
        const p = { lat: target.lat, lng: target.lng };
        await api(`/api/riders/${id}/location`, { token: r.token, body: p });
        state.positions[id] = { ...p, at: Date.now() };
        notice(
          `Rider moved to the next ${target.type === "pickup" ? "pickup" : "delivery"} stop.`,
          true,
        );
      }
    } else if (button.dataset.offer) {
      await api(`/api/riders/${id}/offers/${button.dataset.offer}/accept`, {
        token: r.token,
        body: {},
      });
      notice(
        "Offer accepted. Confirm pickup when the rider reaches the restaurant.",
        true,
      );
    }
    persist();
    await refresh();
  });
});
async function ask(question) {
  const o = selected(),
    customer = actor("customer");
  if (!o || !customer || state.asking) return;
  state.asking = true;
  const orderId = o.id;
  $("support-answer").hidden = false;
  $("support-answer").textContent = "Checking your order…";
  renderProgress();
  try {
    const result = await api("/api/support/ask", {
      token: customer.token,
      body: { order_id: orderId, question },
    });
    if (state.selected !== orderId) return;
    $("support-answer").textContent = result.answer;
    $("support-source").textContent =
      result.mode === "ai_tools"
        ? `✧ Gemini · ${result.tools_used.length} verified order tools`
        : `Verified order data · AI fallback (${result.fallback_reason || "unavailable"})`;
  } catch (error) {
    if (state.selected === orderId)
      $("support-answer").textContent = message(error);
  } finally {
    state.asking = false;
    renderProgress();
  }
}
document
  .querySelectorAll("[data-question]")
  .forEach((b) => b.addEventListener("click", () => ask(b.dataset.question)));
$("support-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("support-question").value.trim();
  if (q) {
    $("support-question").value = "";
    void ask(q);
  }
});
$("zoom-in").addEventListener("click", () => {
  state.zoom = Math.min(1.8, state.zoom + 0.2);
  renderMap();
});
$("zoom-out").addEventListener("click", () => {
  state.zoom = Math.max(0.6, state.zoom - 0.2);
  renderMap();
});
$("map-fit").addEventListener("click", () => {
  deliveryMap.viewport = null;
  state.zoom = 1;
  renderMap();
});
$("movement-toggle").addEventListener("change", renderMap);
$("login-button").addEventListener("click", () => {
  $("login-error").hidden = true;
  $("login-dialog").showModal();
});
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = $("submit-login");
  button.disabled = true;
  $("login-error").hidden = true;
  try {
    const result = await api("/api/auth/login", {
      body: {
        email: $("login-email").value.trim(),
        password: $("login-password").value,
      },
    });
    const profile = await api("/api/auth/me", { token: result.token });
    const plural = rolePlural[result.role];
    state.stream?.abort();
    resetSupport();
    state.actors = {
      customers: [],
      restaurants: [],
      riders: [],
      [plural]: [{ ...result, ...profile }],
    };
    state.online.clear();
    state.positions = {};
    state.offers = {};
    state.assignments = {};
    state.restaurant = null;
    if (result.role === "rider")
      state.positions[result.id] = { lat: profile.lat, lng: profile.lng };
    state.role = result.role === "admin" ? "customer" : result.role;
    state.disconnected = false;
    state.workspace = false;
    state.selected = null;
    state.streamKey = null;
    if (result.role === "restaurant") state.restaurant = profile;
    $("login-password").value = "";
    $("login-dialog").close();
    persist();
    await refresh();
    notice("Account connected.", true);
  } catch (error) {
    $("login-error").textContent = message(error);
    $("login-error").hidden = false;
  } finally {
    button.disabled = false;
  }
});
$("disconnect-button").addEventListener("click", () => {
  state.stream?.abort();
  state.disconnected = true;
  state.online.clear();
  sessionStorage.removeItem(key);
  location.reload();
});
window.addEventListener("pagehide", () => {
  state.stream?.abort();
});
async function boot() {
  render();
  try {
    const [config] = await Promise.all([api("/api/ui/config"), api("/ready")]);
    state.demo = config.demo_enabled;
    $("health").className = "connection";
    $("health").replaceChildren();
    const dot = document.createElement("i");
    $("health").append(dot, "Connected");
    if (state.workspace) {
      actors("rider").forEach((r) => state.online.add(r.id));
      const restaurant = actor("restaurant");
      if (restaurant)
        state.restaurant = await api("/api/auth/me", {
          token: restaurant.token,
        });
      await tick();
    }
    render();
    await refresh();
  } catch (error) {
    $("health").textContent = "Backend unavailable";
    $("health").className = "connection offline";
    notice(message(error));
  }
}
void boot();
setInterval(() => void refresh(), 3000);
setInterval(() => void tick(), 5000);
