import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // Regression tests must not depend on or repeatedly download public map tiles.
  await page.route("https://tile.openstreetmap.org/**", (route) =>
    route.abort(),
  );
});

test("demo order moves through payment, preparation, dispatch and delivery", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Provider protocol and real Gemini calls are verified separately. Do not spend AI quota in browser regression tests.
  await page.route("**/api/support/ask", async (route) =>
    route.fulfill({
      json: {
        answer: "Your order is READY. We are finding an available rider.",
        mode: "ai_tools",
        tools_used: ["get_order_status", "get_delay_reason"],
      },
    }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Your delivery, in motion." }),
  ).toBeVisible();
  await expect(page.locator("#health")).toContainText("Connected");
  await expect(page.locator(".leaflet-container")).toBeVisible();
  await expect(page.locator(".leaflet-control-attribution")).toContainText(
    "OpenStreetMap",
  );
  const zoom = Number(
    await page.locator("#delivery-map").getAttribute("data-zoom"),
  );
  await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(page.locator("#delivery-map")).toHaveAttribute(
    "data-zoom",
    String(zoom + 1),
  );
  await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  await expect(page.locator("#delivery-map")).toHaveAttribute(
    "data-zoom",
    String(zoom),
  );
  await page.locator("#setup-button").click();
  await expect(page.locator("#session-label")).toHaveText("Demo workspace");
  await expect(page.locator(".rider-tile")).toHaveCount(3);
  await page.getByRole("button", { name: "New order", exact: true }).click();
  await expect(page.locator("#order-dialog")).toBeVisible();
  await page.getByRole("button", { name: "Place order", exact: false }).click();
  await expect(page.locator("#order-dialog")).not.toBeVisible();
  await expect(page.locator("#order-list tr")).toHaveCount(1);
  await page.getByRole("button", { name: "Pay order", exact: false }).click();
  await expect(
    page.getByRole("button", { name: "Pay order", exact: false }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Restaurant", exact: true }).click();
  await page.getByRole("button", { name: "Accept order", exact: true }).click();
  await expect(page.locator("#selected-status")).toHaveText("Preparing");
  await page
    .getByRole("button", { name: "Mark food ready", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("Ready");
  await page
    .getByRole("button", { name: "Where is my order?", exact: false })
    .click();
  await expect(page.locator("#support-answer")).toContainText(
    "Your order is READY",
  );
  await page.getByRole("button", { name: "Rider", exact: true }).click();
  await page
    .getByRole("button", { name: "Accept delivery", exact: false })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Confirm pickup", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#stream-state")).toContainText("Live tracking");
  await expect(page.locator("#eta-value")).toHaveText(/\d/);
  // Verify actual simulated GPS changes and a persistent, smoothly moving SVG marker.
  await expect(page.locator("#movement-toggle")).toBeChecked();
  await page.locator("#simulation-speed").selectOption("1");
  const marker = page.locator(".assigned-rider");
  await expect(marker).toHaveCount(1);
  const initialPosition = await marker.getAttribute("data-lat");
  const initialTransform = await marker.getAttribute("data-position");
  const originalMarker = await marker.elementHandle();
  await expect
    .poll(() => marker.getAttribute("data-lat"), { timeout: 12000 })
    .not.toBe(initialPosition);
  await expect
    .poll(() => marker.getAttribute("data-position"))
    .not.toBe(initialTransform);
  expect(await originalMarker!.evaluate((node) => node.isConnected)).toBe(true);
  const movingTransform = await marker.getAttribute("data-position");
  await page.waitForTimeout(250);
  expect(await marker.getAttribute("data-position")).not.toBe(movingTransform);
  await expect(page.locator(".delivery-route")).toHaveCount(1);
  await expect(page.locator(".delivery-route")).toHaveAttribute("d", /L/);
  await page.locator("#movement-toggle").uncheck();
  // Pause keeps the last coordinates rather than resetting the rider to its start.
  const pausedPosition = await marker.getAttribute("data-lat");
  await page.waitForTimeout(5500);
  await expect(marker).toHaveAttribute("data-lat", pausedPosition!);
  await expect(page.locator("#journey-state")).toContainText("paused");
  await expect(
    page
      .locator(".rider-capacity")
      .filter({ hasText: /[12] active/ })
      .first(),
  ).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({
    path: "test-results/frontend-desktop.png",
    fullPage: true,
  });
  await page.locator("[data-rider-move]:not([disabled])").first().click();
  await page
    .getByRole("button", { name: "Confirm pickup", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("On the way");
  const afterPickup = await marker.getAttribute("data-lat");
  await page.locator("#simulation-speed").selectOption("10");
  await page.locator("#movement-toggle").check();
  await expect
    .poll(() => marker.getAttribute("data-lat"), { timeout: 12000 })
    .not.toBe(afterPickup);
  await page.locator("#movement-toggle").uncheck();
  await page.getByRole("button", { name: "Fit delivery route" }).click();
  await page.locator("[data-rider-move]:not([disabled])").first().click();
  await expect(page.locator("#journey-state")).toContainText(
    "confirm delivery",
  );
  await page
    .getByRole("button", { name: "Complete delivery", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("Delivered");
  await expect(page.locator("#stat-delivered")).toHaveText("1");
  await page.reload();
  await expect(page.locator("#selected-status")).toHaveText("Delivered");
  await expect(page.locator("#stat-total")).toHaveText("1");
  expect(errors).toEqual([]);
});

test("mobile layout fits the screen and exposes setup and login controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator("#mobile-setup-button")).toBeVisible();
  await expect(page.locator("#health")).toContainText("Connected");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.locator("#login-button").click();
  await expect(page.locator("#login-dialog")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).last().click();
  await page.screenshot({
    path: "test-results/frontend-mobile.png",
    fullPage: true,
  });
});

test("existing customer login shows only its own orders and never persists the password", async ({
  page,
  request,
}) => {
  const unique = crypto.randomUUID();
  const password = "test-only-password-12345";
  const customer = await (
    await request.post("/api/auth/register", {
      data: {
        email: `customer-${unique}@example.com`,
        password,
        role: "customer",
      },
    })
  ).json();
  const restaurant = await (
    await request.post("/api/auth/register", {
      data: {
        email: `restaurant-${unique}@example.com`,
        password,
        role: "restaurant",
      },
    })
  ).json();
  await page.goto("/");
  await page.locator("#login-button").click();
  await page.locator("#login-email").fill(`customer-${unique}@example.com`);
  await page.locator("#login-password").fill(password);
  await page
    .getByRole("button", { name: "Connect account ↗", exact: true })
    .click();
  await expect(page.locator("#login-dialog")).not.toBeVisible();
  await expect(page.locator("#session-label")).toHaveText("Account connected");
  await page.getByRole("button", { name: "New order", exact: true }).click();
  await page.locator("#restaurant-id").fill(restaurant.id);
  await page.locator("#order-amount").fill("125.50");
  await page.getByRole("button", { name: "Place order", exact: false }).click();
  await expect(page.locator("#order-list tr")).toHaveCount(1);
  await expect(page.locator("#order-list")).toContainText("₹125.50");
  const stored = await page.evaluate(() =>
    sessionStorage.getItem("tomato.workspace.v1"),
  );
  expect(stored).not.toContain(password);
  expect(stored).toContain(customer.id);
});

test("disabled demo setup and API failures are explained without a broken page", async ({
  page,
}) => {
  await page.route("**/api/ui/config", (route) =>
    route.fulfill({ json: { demo_enabled: false, currency: "INR" } }),
  );
  await page.goto("/");
  await expect(page.locator("#setup-button")).toBeDisabled();
  await page.getByRole("button", { name: "New order", exact: true }).click();
  await expect(page.locator("#notice")).toContainText(
    "connect a customer account",
  );
});
