// Synthetic data shared by the local design preview and browser tests.
// This module has no database client and makes no network requests.
export function demoSession() {
  return { access_token: "demo.session.token", refresh_token: "demo-refresh-token", token_type: "bearer",
    expires_at: 9999999999, user: { id: "demo-owner", email: "demo@example.com" } };
}

export function createCashbackDemo() {
  const profiles = [{ id: "profile-a", name: "Sample A", is_primary: false }, { id: "profile-b", name: "Sample B", is_primary: false }];
  const cards = [{ id: "card-a", name: "Sample Card A", color: "#b49a48" }, { id: "card-b", name: "Sample Card B", color: "#3979a8" }];
  const transactions = [
    { id: "t1", profile_id: "profile-a", credit_card_id: "card-a", amount: -5000, cashback_amount: 200, is_paid_back: true },
    { id: "t2", profile_id: "profile-a", credit_card_id: "card-b", amount: -7500, cashback_amount: 300, is_paid_back: true },
    { id: "t3", profile_id: "profile-a", credit_card_id: "card-b", amount: -50, cashback_amount: 1.50, is_paid_back: false },
  ].map((t) => ({ ...t, transaction_date: "2026-11-20", merchant: "Demo purchase" }));
  let redemptions = [{ id: "r1", profile_id: "profile-a", amount: "100.00", redeemed_on: "2026-11-25",
    notes: "Sample redemption", request_id: "00000000-0000-4000-8000-000000000001", created_at: "2026-11-25T12:00:00Z" }];
  const cents = (v) => Math.round(Number(v) * 100);
  const sum = (rows, field) => rows.reduce((n, row) => n + cents(row[field]), 0) / 100;

  function summary(id) {
    const rows = transactions.filter((t) => t.profile_id === id);
    const earned = sum(rows.filter((t) => t.is_paid_back), "cashback_amount");
    const history = redemptions.filter((r) => r.profile_id === id).sort((a, b) => b.redeemed_on.localeCompare(a.redeemed_on));
    const redeemed = sum(history, "amount");
    return { profile: profiles.find((p) => p.id === id), transactions: rows,
      total_unpaid: -sum(rows.filter((t) => !t.is_paid_back), "amount"),
      cashback_earned: earned, cashback_redeemed: redeemed, cashback_available: (cents(earned) - cents(redeemed)) / 100,
      cashback_redemptions: history,
      debt_by_card: cards.map((c) => ({ name: c.name, balance: -sum(rows.filter((t) => !t.is_paid_back && t.credit_card_id === c.id), "amount") })).filter((c) => c.balance),
      cashback_by_card: cards.map((c) => ({ name: c.name,
        earned: sum(rows.filter((t) => t.is_paid_back && t.credit_card_id === c.id), "cashback_amount"),
        pending: sum(rows.filter((t) => !t.is_paid_back && t.credit_card_id === c.id), "cashback_amount"),
      })).filter((c) => c.earned || c.pending),
    };
  }

  return {
    async request(method, path, body = {}) {
      if (method === "GET" && path === "/api/profiles") return { json: profiles };
      if (method === "GET" && path === "/api/credit-cards") return { json: cards };
      const match = /^\/api\/profiles\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (!match) return { json: [] };
      const [, id, action, recordId] = match;
      if (!profiles.some((p) => p.id === id)) return { status: 404, json: { detail: "Profile not found" } };
      if (method === "GET" && action === "summary") return { json: summary(id) };
      if (method === "POST" && action === "cashback-redemptions") {
        const existing = redemptions.find((r) => r.request_id === body.request_id);
        if (existing) return { status: 201, json: existing };
        if (!(cents(body.amount) > 0) || cents(body.amount) > cents(summary(id).cashback_available)) {
          return { status: 400, json: { detail: "Amount exceeds available cashback." } };
        }
        const row = { ...body, id: `r${redemptions.length + 2}`, profile_id: id, created_at: new Date().toISOString() };
        redemptions.push(row);
        return { status: 201, json: row };
      }
      if (method === "DELETE" && action === "cashback-redemptions") {
        redemptions = redemptions.filter((r) => !(r.id === recordId && r.profile_id === id));
        return { status: 204 };
      }
      if (method === "POST" && action === "reimburse-all") {
        const rows = transactions.filter((t) => t.profile_id === id && !t.is_paid_back);
        rows.forEach((t) => { t.is_paid_back = true; t.paid_back_date = body.paid_back_date; });
        return { json: { updated_count: rows.length } };
      }
      if (method === "GET" && action === "statement") {
        const s = summary(id);
        return { json: { ...s, profile_name: s.profile.name, generated_on: "2026-11-30", total_owed: s.total_unpaid,
          cards: cards.map((c) => ({ credit_card_id: c.id, card_name: c.name,
            transactions: s.transactions.filter((t) => !t.is_paid_back && t.credit_card_id === c.id),
            owed: s.debt_by_card.find((d) => d.name === c.name)?.balance || 0,
          })).filter((c) => c.transactions.length),
        } };
      }
      return { json: [] };
    },
  };
}
