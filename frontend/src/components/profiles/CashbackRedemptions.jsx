import { useRef, useState } from "react";
import { profilesApi } from "../../api/client";
import { formatDate, todayLocal } from "../../format";
import { Amount, AmountInput, Banner, Button, DateInput, Field, Input } from "../ui";

export default function CashbackRedemptions({ profile, summary, onChanged }) {
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayLocal);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const requestId = useRef(null);
  const inFlight = useRef(false);
  const redemptions = summary.cashback_redemptions || [];
  const available = summary.cashback_available ?? summary.cashback_earned;
  const shown = showAll ? redemptions : redemptions.slice(0, 5);
  const cents = (v) => Math.round(Number(v) * 100);

  function openForm() {
    requestId.current = crypto.randomUUID();
    setAmount("");
    setDate(todayLocal());
    setNotes("");
    setError(null);
    setMessage(null);
    setEditing(true);
  }

  async function change(mutate, success) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await mutate();
      setEditing(false);
      setMessage(success);
      try {
        await onChanged(profile.id);
      } catch {
        setRefreshFailed(true);
        setError("The change was saved, but totals could not refresh. Reopen this profile to load the latest totals.");
      }
    } catch (e) {
      setError(e.message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function save(e) {
    e.preventDefault();
    const parsedDate = new Date(`${date}T00:00:00Z`);
    const validDate = !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === date;
    if (!amount || cents(amount) <= 0 || !validDate) {
      setError("Enter an amount greater than zero and a valid date.");
      return;
    }
    if (cents(amount) > cents(available)) {
      setError("Amount exceeds available cashback.");
      return;
    }
    change(() => profilesApi.redeemCashback(profile.id, {
      amount, redeemed_on: date, notes: notes.trim() || null, request_id: requestId.current,
    }), "Cashback redemption recorded.");
  }

  function undo(redemption) {
    if (!window.confirm(`Undo this cashback redemption for ${profile.name}? The amount will become available again.`)) return;
    change(() => profilesApi.undoCashbackRedemption(profile.id, redemption.id), "Cashback redemption undone.");
  }

  return (
    <section className="border-t border-border pt-5 space-y-3" aria-label="Cashback redemptions">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted">Cashback redemptions</h3>
        {!editing && (
          <Button size="sm" onClick={openForm} disabled={busy || refreshFailed || !(available > 0)}>
            Record redemption
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted">
        <span>Lifetime earned <strong className="text-ink"><Amount value={summary.cashback_earned} /></strong></span>
        <span>Total redeemed <strong className="text-ink"><Amount value={summary.cashback_redeemed || 0} /></strong></span>
      </div>
      {available < 0 && (
        <Banner tone="warn">Recorded redemptions exceed current earnings. Review the history if an expense or cashback attribution changed.</Banner>
      )}
      {editing && (
        <form onSubmit={save} className="space-y-3 rounded-lg border border-border p-3">
          <p className="text-xs text-muted">Record cashback already given to {profile.name}.</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Amount">
              <AmountInput aria-label="Amount" value={amount} onChange={setAmount} disabled={busy} autoFocus required />
            </Field>
            <Field label="Date redeemed">
              <DateInput value={date} onChange={setDate} />
            </Field>
          </div>
          <Field label="Note (optional)">
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
              disabled={busy} placeholder="e.g. Cashback payout" />
          </Field>
          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
            <Button size="sm" variant="green" type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save redemption"}
            </Button>
          </div>
        </form>
      )}
      {error && <div role="alert"><Banner tone="danger">{error}</Banner></div>}
      {message && <p className="text-xs text-green" role="status">{message}</p>}
      {redemptions.length === 0 ? (
        <p className="text-sm text-muted">No cashback redeemed yet.</p>
      ) : (
        <div>
          {shown.map((r) => (
            <div key={r.id} className="flex items-start justify-between gap-3 py-2 border-b border-border last:border-b-0">
              <div className="min-w-0">
                <p className="text-sm text-ink">{formatDate(r.redeemed_on)}</p>
                {r.notes && <p className="text-xs text-muted break-words">{r.notes}</p>}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className="text-sm font-medium text-ink"><Amount value={r.amount} /></span>
                <Button size="sm" variant="ghost" disabled={busy || refreshFailed} onClick={() => undo(r)}
                  aria-label={`Undo redemption from ${formatDate(r.redeemed_on)}`}>Undo</Button>
              </div>
            </div>
          ))}
          {redemptions.length > 5 && (
            <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)} className="mt-2">
              {showAll ? "Show less" : `Show all ${redemptions.length} redemptions`}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
