import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";

test("complete frontend flow with real Gemini, moving rider and live ETA", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  const pings: { id: string; lat: number; lng: number; at: number }[] = [];
  const support: any[] = [];
  const statuses: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", async (response) => {
    if (
      response.request().method() !== "POST" ||
      !response.url().endsWith("/location") ||
      !response.ok()
    )
      return;
    try {
      const result = await response.json();
      const id = /\/riders\/([^/]+)\/location/.exec(response.url())?.[1];
      if (id && result.location) pings.push({ id, ...result.location });
    } catch {}
  });
  await page.goto("/");
  await expect(page.locator("#health")).toContainText("Connected");
  await page.locator("#setup-button").click();
  await expect(page.locator("#session-label")).toHaveText("Demo workspace");
  await page.getByRole("button", { name: "New order", exact: true }).click();
  await page.locator("#order-amount").fill("189.50");
  await page.getByRole("button", { name: "Place order", exact: false }).click();
  await expect(page.locator("#order-dialog")).not.toBeVisible();
  await expect(page.locator("#selected-status")).toHaveText("Placed");
  statuses.push("PLACED");
  const orderId = (await page
    .locator("[data-select]")
    .first()
    .getAttribute("data-select"))!;

  async function ask(question: string, expectedStatus: string) {
    const reply = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/support/ask") && r.request().method() === "POST",
      { timeout: 40000 },
    );
    await page.getByRole("button", { name: question, exact: false }).click();
    const response = await reply;
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(
      body.mode,
      `Gemini returned ${body.fallback_reason || body.mode}`,
    ).toBe("ai_tools");
    expect(body.provider).toBe("gemini");
    expect(body.model).toBe("gemini-3.5-flash-lite");
    expect(body.fallback_reason).toBeNull();
    expect(body.order_id).toBe(orderId);
    expect(body.status).toBe(expectedStatus);
    expect(body.tools_used).toContain("get_order_status");
    expect(body.tools_used).toContain("get_delay_reason");
    await expect(page.locator("#support-answer")).toHaveText(body.answer);
    await expect(page.locator("#support-source")).toContainText("Gemini");
    support.push({
      question,
      status: body.status,
      delay_reason: body.delay_reason,
      provider: body.provider,
      model: body.model,
      mode: body.mode,
      fallback_reason: body.fallback_reason,
      tools_used: body.tools_used,
    });
  }
  // These are genuine browser -> backend -> Gemini exchanges. No network routes are mocked.
  await ask("Where is my order?", "PLACED");
  await page.getByRole("button", { name: "Pay order", exact: false }).click();
  await expect(
    page.getByRole("button", { name: "Pay order", exact: false }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Restaurant", exact: true }).click();
  await page.getByRole("button", { name: "Accept order", exact: true }).click();
  await expect(page.locator("#selected-status")).toHaveText("Preparing");
  statuses.push("ACCEPTED");
  await page
    .getByRole("button", { name: "Mark food ready", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("Ready");
  statuses.push("READY");
  await ask("Why is it late?", "READY");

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
  const initialEta = Number(
    (await page.locator("#eta-value").textContent())!.match(/\d+/)![0],
  );
  await expect
    .poll(async () => {
      const active = page
        .locator(".rider-tile")
        .filter({ has: page.locator("[data-rider-move]:not([disabled])") });
      return active.count();
    })
    .toBeGreaterThan(0);
  // Select the rider owning this order, not an unrelated older demo assignment.
  const owner = await page.evaluate(() => {
    const saved = JSON.parse(
      sessionStorage.getItem("tomato.workspace.v1") || "{}",
    );
    return saved.actors?.riders?.map((r: any) => ({
      id: r.id,
      token: r.token,
    }));
  });
  expect(Array.isArray(owner)).toBe(true);
  let assignedId: string | null = null;
  for (const r of owner) {
    const result = await page.request.get(`/api/riders/${r.id}/assignments`, {
      headers: { authorization: `Bearer ${r.token}` },
    });
    const body = await result.json();
    if (body.orders.some((o: any) => o.id === orderId)) {
      assignedId = r.id;
      break;
    }
  }
  expect(assignedId).toBeTruthy();
  const move = page.locator(`[data-rider-move="${assignedId}"]`);
  await expect(move).toBeEnabled();
  await move.click();
  await page
    .getByRole("button", { name: "Confirm pickup", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("On the way");
  statuses.push("PICKED_UP");
  const before = pings.filter((p) => p.id === assignedId).at(-1);
  expect(before).toBeTruthy();
  const movementStarted = Date.now();
  await page.locator("#movement-toggle").check();
  await expect
    .poll(
      () =>
        pings.some(
          (p) =>
            p.id === assignedId &&
            p.at > movementStarted &&
            (Math.abs(p.lat - before!.lat) > 0.00001 ||
              Math.abs(p.lng - before!.lng) > 0.00001),
        ),
      { timeout: 25000 },
    )
    .toBe(true);
  await page.locator("#movement-toggle").uncheck();
  const after = pings.filter((p) => p.id === assignedId).at(-1)!;
  await expect(page.locator("#stream-state")).toContainText("Live tracking");
  await move.click();
  // ETA is calculated on the server and arrives only through the authenticated SSE stream.
  await expect
    .poll(
      async () =>
        Number(
          (await page.locator("#eta-value").textContent())!.match(/\d+/)?.[0],
        ),
      { timeout: 20000 },
    )
    .toBe(1);
  expect(initialEta).toBeGreaterThan(1);
  await page
    .getByRole("button", { name: "Complete delivery", exact: true })
    .click();
  await expect(page.locator("#selected-status")).toHaveText("Delivered");
  statuses.push("DELIVERED");
  await expect(page.locator("#stat-delivered")).toHaveText("1");
  await expect(page.locator("#eta-value")).toHaveText("0 min");
  await page.reload();
  await expect(page.locator("#selected-status")).toHaveText("Delivered");
  await expect(page.locator("#stat-total")).toHaveText("1");
  expect(errors).toEqual([]);
  const report = {
    verified_at: new Date().toISOString(),
    order_id: orderId,
    statuses,
    real_gemini: support,
    tracking: {
      initial_eta_minutes: initialEta,
      at_destination_eta_minutes: 1,
      delivered_eta_minutes: 0,
      rider_position_changed: true,
      gps_events: pings.filter((p) => p.id === assignedId).length,
      latest_position: { lat: after.lat, lng: after.lng },
    },
    reload_preserved_order: true,
    browser_errors: errors,
  };
  await writeFile(
    testInfo.outputPath("live-flow-report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(
    JSON.stringify({
      result: "passed",
      statuses,
      real_gemini_calls: support.length,
      tracking: "position and server ETA updated",
      browser_errors: errors.length,
    }),
  );
});
