import { test, expect } from "@playwright/test";

async function setup(page, { failUpdate = false, failRefresh = false, delaySummary = false, delayUpdate = false } = {}) {
  const profiles = [
    { id: "mom", name: "Mom", is_primary: false },
    { id: "other", name: "Other", is_primary: true },
  ];
  const transactions = [
    { id: "purchase", is_paid_back: false },
    { id: "refund", is_paid_back: false, amount: 10 },
    { id: "old", is_paid_back: true, paid_back_date: "2026-01-15" },
  ];
  const requests = [];
  let releaseSummary;
  let releaseUpdate;
  const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  let summaryStarted = false;

  await page.clock.install({ time: new Date("2026-11-28T02:00:00Z") });
  await page.addInitScript(() => {
    localStorage.setItem("sb-127-auth-token", JSON.stringify({
      access_token: "test.session.token",
      refresh_token: "test-refresh-token",
      expires_at: 9999999999,
      token_type: "bearer",
      user: { id: "user-a", email: "a@example.com" },
    }));
  });
  await page.route(/^http:\/\/127\.0\.0\.1:4173\/api\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/profiles") return route.fulfill({ json: profiles });
    if (path.endsWith("/reimburse-all")) {
      requests.push({ path, method: route.request().method(), data: route.request().postDataJSON() });
      if (delayUpdate) await updateGate;
      if (failUpdate) return route.fulfill({ status: 500, json: { detail: "Could not record reimbursement" } });
      for (const t of transactions) if (!t.is_paid_back) {
        t.is_paid_back = true;
        t.paid_back_date = requests.at(-1).data.paid_back_date;
      }
      return route.fulfill({ json: { updated_count: 2 } });
    }
    if (path.endsWith("/summary")) {
      const profile = profiles.find((p) => path.includes(`/${p.id}/`));
      const rows = profile.id === "mom" ? structuredClone(transactions) : [];
      if (delaySummary && profile.id === "mom") {
        summaryStarted = true;
        await summaryGate;
      }
      if (failRefresh && requests.length) return route.fulfill({ status: 500, json: { detail: "Could not refresh summary" } });
      return route.fulfill({ json: {
        profile, transactions: rows, total_unpaid: rows.some((t) => !t.is_paid_back) ? 90 : 0,
        cashback_earned: 0, debt_by_card: [], cashback_by_card: [],
      } });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto("/profiles");
  await page.getByRole("cell", { name: "Mom", exact: true }).click();
  return { requests, releaseSummary, releaseUpdate, summaryStarted: () => summaryStarted };
}

test("shows the count in the requested position and cancellation makes no update", async ({ page }) => {
  const state = await setup(page);
  const panel = page.getByRole("dialog");
  const button = panel.getByRole("button", { name: "Mark all as reimbursed", exact: true });
  await expect(panel.getByText("2 unpaid transactions", { exact: true })).toBeVisible();
  await button.scrollIntoViewIfNeeded();
  const language = await panel.getByText("Statement language", { exact: true }).boundingBox();
  const action = await button.boundingBox();
  const bottom = await panel.getByRole("button", { name: "Statement", exact: true }).boundingBox();
  expect(action.y).toBeGreaterThan(language.y);
  expect(action.y).toBeLessThan(bottom.y);
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("2 unpaid transactions for Mom");
    await dialog.dismiss();
  });
  await button.click();
  expect(state.requests).toHaveLength(0);
  await expect(button).toBeEnabled();
});

test("confirmation posts the selected profile and local date, blocks duplicate clicks, and refreshes", async ({ page }) => {
  const state = await setup(page, { delayUpdate: true });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Mark all as reimbursed", exact: true }).click();
  const pending = page.getByRole("button", { name: "Marking as reimbursed…", exact: true });
  await expect(pending).toBeDisabled();
  expect(state.requests).toEqual([{
    path: "/api/profiles/mom/reimburse-all", method: "POST", data: { paid_back_date: "2026-11-27" },
  }]);
  state.releaseUpdate();
  await expect(page.getByRole("status")).toHaveText("Marked 2 transactions as reimbursed.");
  await expect(page.getByText("0 unpaid transactions", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all as reimbursed", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("cell", { name: "Other Me" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { level: 2 })).toHaveText("Other (me)");
  await expect(page.getByText("0 unpaid transactions", { exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("a failed update shows an error and allows retry without changing the count", async ({ page }) => {
  const state = await setup(page, { failUpdate: true });
  page.once("dialog", (dialog) => dialog.accept());
  const button = page.getByRole("button", { name: "Mark all as reimbursed", exact: true });
  await button.click();
  await expect(page.getByRole("alert")).toHaveText("Could not record reimbursement");
  await expect(page.getByText("2 unpaid transactions", { exact: true })).toBeVisible();
  await expect(button).toBeEnabled();
  expect(state.requests).toHaveLength(1);
});

test("a failed refresh preserves success and disables the stale count", async ({ page }) => {
  await setup(page, { failRefresh: true });
  page.once("dialog", (dialog) => dialog.accept());
  const button = page.getByRole("button", { name: "Mark all as reimbursed", exact: true });
  await button.click();
  await expect(page.getByRole("status")).toHaveText("Marked 2 transactions as reimbursed.");
  await expect(page.getByRole("alert")).toHaveText("Could not refresh summary");
  await expect(button).toBeDisabled();
  await expect(page.getByText("2 unpaid transactions", { exact: true })).toHaveCount(0);
});

test("a late summary cannot replace the selected profile's count", async ({ page }) => {
  const state = await setup(page, { delaySummary: true });
  await expect.poll(state.summaryStarted).toBe(true);
  await expect(page.getByRole("button", { name: "Mark all as reimbursed", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("cell", { name: "Other Me" }).click();
  await expect(page.getByText("0 unpaid transactions", { exact: true })).toBeVisible();
  state.releaseSummary();
  await expect(page.getByRole("dialog").getByRole("heading", { level: 2 })).toHaveText("Other (me)");
  await expect(page.getByText("0 unpaid transactions", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark all as reimbursed", exact: true })).toBeDisabled();
});
