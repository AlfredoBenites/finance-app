import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createCashbackDemo, demoSession } from "../scripts/cashback-demo-data.mjs";

async function setup(page, { delay = false, fail = false, failRefresh = false } = {}) {
  const demo = createCashbackDemo();
  const writes = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.clock.install({ time: new Date("2026-12-01T02:00:00Z") });
  await page.addInitScript((session) => {
    localStorage.setItem("sb-127-auth-token", JSON.stringify(session));
    localStorage.setItem("ui.darkMode", "true");
    window.print = () => {};
  }, demoSession());
  await page.route(/^http:\/\/127\.0\.0\.1:4173\/api\//, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/cashback-redemptions") && req.method() === "POST") {
      writes.push(req.postDataJSON());
      if (delay) await gate;
      if (fail) return route.fulfill({ status: 500, json: { detail: "Could not save redemption" } });
    }
    if (failRefresh && writes.length && path.endsWith("/summary")) {
      return route.fulfill({ status: 500, json: { detail: "Could not refresh" } });
    }
    await route.fulfill(await demo.request(req.method(), path, req.postData() ? req.postDataJSON() : {}));
  });
  await page.goto("/profiles");
  await page.getByRole("cell", { name: "Sample A", exact: true }).click();
  await expect(page.getByText("Cashback available", { exact: true })).toBeVisible();
  return { demo, writes, release };
}

const available = (page) => page.getByText("Cashback available", { exact: true }).locator("..");
const section = (page) => page.getByRole("region", { name: "Cashback redemptions", exact: true });

test("record and undo cashback with matching profile totals and history", async ({ page }, testInfo) => {
  await setup(page);
  await expect(available(page)).toContainText("$400.00");
  await expect(section(page)).toContainText("$500.00");
  await expect(section(page)).toContainText("$100.00");
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("5000");
  await page.getByLabel("Note (optional)").fill("Test redemption");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(available(page)).toContainText("$350.00");
  await expect(section(page)).toContainText("$150.00");
  await expect(section(page).getByText("Test redemption", { exact: true })).toBeVisible();

  if (process.env.CASHBACK_SCREENSHOT_DIR) {
    await mkdir(process.env.CASHBACK_SCREENSHOT_DIR, { recursive: true });
    await page.getByRole("dialog").locator(".scroll-thin").evaluate((el) => { el.scrollTop = 0; });
    await page.screenshot({ path: `${process.env.CASHBACK_SCREENSHOT_DIR}/cashback-${testInfo.project.name}.png`, animations: "disabled" });
  }
  page.once("dialog", (dialog) => dialog.accept());
  await section(page).getByRole("button", { name: "Undo redemption from Nov 30, 2026", exact: true }).click();
  await expect(available(page)).toContainText("$400.00");
  await expect(section(page).getByText("Test redemption", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("cell", { name: "Sample B", exact: true }).click();
  await expect(available(page)).toContainText("$0.00");
  await expect(section(page).getByRole("button", { name: "Record redemption" })).toBeDisabled();
  await expect(section(page)).toContainText("No cashback redeemed yet.");
});

test("cancel and amount validation do not write a redemption", async ({ page }) => {
  const state = await setup(page);
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(state.writes).toHaveLength(0);
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("100000");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(section(page).getByRole("alert")).toContainText("Amount exceeds available cashback.");
  expect(state.writes).toHaveLength(0);
  await page.getByLabel("Amount", { exact: true }).fill("1");
  await page.getByRole("textbox", { name: /^Date redeemed/ }).fill("2026-02-30");
  await page.getByRole("textbox", { name: /^Date redeemed/ }).press("Tab");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(section(page).getByRole("alert")).toContainText("a valid date");
  expect(state.writes).toHaveLength(0);
});

test("a pending save disables duplicate submission and sends exact cents and local date", async ({ page }) => {
  const state = await setup(page, { delay: true });
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({ amount: "0.01", redeemed_on: "2026-11-30", notes: null });
  expect(state.writes[0].request_id).toMatch(/^[0-9a-f-]{36}$/);
  state.release();
  await expect(available(page)).toContainText("$399.99");
});

test("a failed save retains the form and does not alter the displayed balance", async ({ page }) => {
  await setup(page, { fail: true });
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("5000");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(section(page).getByRole("alert")).toHaveText("Could not save redemption");
  await expect(available(page)).toContainText("$400.00");
  await expect(page.getByRole("button", { name: "Save redemption", exact: true })).toBeEnabled();
});

test("saved records with a failed refresh cannot be accidentally resubmitted", async ({ page }) => {
  await setup(page, { failRefresh: true });
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("5000");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect(section(page).getByRole("status")).toHaveText("Cashback redemption recorded.");
  await expect(section(page).getByRole("alert")).toContainText("Reopen this profile");
  await expect(section(page).getByRole("button", { name: "Record redemption" })).toBeDisabled();
});

test("a late save cannot replace another selected profile's summary", async ({ page }) => {
  const state = await setup(page, { delay: true });
  await section(page).getByRole("button", { name: "Record redemption" }).click();
  await page.getByLabel("Amount", { exact: true }).fill("5000");
  await page.getByRole("button", { name: "Save redemption", exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("cell", { name: "Sample B", exact: true }).click();
  await expect(available(page)).toContainText("$0.00");
  state.release();
  await expect(page.getByRole("dialog").getByRole("heading", { level: 2 })).toHaveText("Sample B");
  await expect(available(page)).toContainText("$0.00");
});

for (const lang of ["en", "es"]) {
  test(`PDF uses fresh available cashback and escaped redemption history (${lang})`, async ({ page }, testInfo) => {
    const state = await setup(page);
    const note = '<img src=x onerror="alert(1)">';
    await state.demo.request("POST", "/api/profiles/profile-a/cashback-redemptions", {
      amount: "25.00", redeemed_on: "2026-11-30", notes: note, request_id: "fresh-pdf-request",
    });
    // Deliberately leave the open panel stale: the PDF must fetch fresh data.
    await expect(available(page)).toContainText("$400.00");
    if (lang === "es") await page.getByRole("button", { name: "Español", exact: true }).click();
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByRole("button", { name: "Statement", exact: true }).click(),
    ]);
    await expect(popup.getByText(lang === "es" ? "Cashback disponible" : "Cashback available", { exact: true }).locator("..")).toContainText("$375.00");
    await expect(popup.getByText(lang === "es" ? "Cashback canjeado" : "Cashback redeemed", { exact: true }).locator("..")).toContainText("$125.00");
    await expect(popup.getByText(note, { exact: true })).toBeVisible();
    await expect(popup.locator(".redemptions img")).toHaveCount(0);
    await expect(popup.getByText(lang === "es" ? "Total pendiente" : "Total still owed", { exact: true }).locator("..")).toContainText("$50.00");
    if (process.env.CASHBACK_SCREENSHOT_DIR && testInfo.project.name === "desktop") {
      await popup.screenshot({ path: `${process.env.CASHBACK_SCREENSHOT_DIR}/cashback-statement-${lang}.png`, fullPage: true });
      await popup.pdf({ path: `${process.env.CASHBACK_SCREENSHOT_DIR}/cashback-statement-${lang}.pdf`, format: "A4", printBackground: true });
    }
  });
}
