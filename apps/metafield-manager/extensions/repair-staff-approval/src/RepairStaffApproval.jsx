import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Approve repair estimate — staff record a customer's verbal yes.
//
// For the customer who got the estimate email and never clicked either button. Staff phone or
// message them, explain the figure, hear a clear yes, then record it here. Submit calls the
// middleware (POST /api/repairs/staff-approve), which re-checks the draft, writes who approved and
// the note to timanti.repair_staff_approval, and tags repair-store-approved + repair-staff-approved.
// From that tag the ordinary flow runs exactly as if the customer had clicked "pay at the store":
// the customer's confirmation email and the store's Mark Complete link.
//
// The checks below only decide what to show. The middleware's approvalState is what enforces them.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";
const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";

// Why staff cannot approve this draft yet, or "" when they can. Mirrors approvalState.
function blockedReason(tags) {
  const has = (t) => tags.includes(t);
  if (has("free-repair") || has("repair-free")) return "This is a free repair — there is no estimate to approve.";
  if (has("repair-paid")) return "The customer has already paid online, so the estimate is already approved.";
  if (has("repair-store-approved")) return has("repair-staff-approved") ? "Already approved by staff for the customer." : "The customer has already approved this estimate.";
  if (!has("repair-estimate-sent")) {
    return has("repair-intake") || has("repair-hq-notified")
      ? "No estimate has been sent to the customer yet. HQ sets the estimate first."
      : "This draft is not a repair.";
  }
  return "";
}

function RepairStaffApproval() {
  const draftId = shopify.data?.selected?.[0]?.id || "";
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState({ name: "", tags: [], total: "", estimate: "", customer: "" });
  const [confirmed, setConfirmed] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const res = await shopify.query(
          `query($id: ID!) { draftOrder(id: $id) {
             name tags
             totalPriceSet { shopMoney { amount } }
             customer { displayName }
             estimate: metafield(namespace: "timanti", key: "repair_estimate_amount") { value }
           } }`, { variables: { id: draftId } });
        const d = res?.data?.draftOrder;
        if (!d) throw new Error("Could not read this draft");
        setInfo({
          name: d.name, tags: d.tags || [],
          total: d.totalPriceSet?.shopMoney?.amount || "",
          estimate: d.estimate?.value || "",
          customer: d.customer?.displayName || "",
        });
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const idToken = await shopify.auth.idToken();
      if (!idToken) throw new Error("this admin session could not be verified");
      const res = await fetch(`${MIDDLEWARE_BASE_URL}/api/repairs/staff-approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ draftId, note: note.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
      setDone(body.draft || info.name);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const heading = `Approve repair estimate${info.name ? ` — ${info.name}` : ""}`;

  if (done) {
    return (
      <s-admin-action heading={heading}>
        <s-banner tone="success" heading="Estimate approved">
          {`${done}: approval recorded for the customer. Their confirmation email and the store's Mark Complete link go out in a moment.`}
        </s-banner>
        <s-button slot="primary-action" variant="primary" onClick={() => shopify.close?.()}>Done</s-button>
      </s-admin-action>
    );
  }

  const blocked = loading ? "" : blockedReason(info.tags);
  const amount = Math.round(parseFloat(info.estimate || info.total) || 0);
  const canSubmit = !blocked && !loading && confirmed && note.trim() && !busy;

  return (
    <s-admin-action heading={heading} loading={loading}>
      <s-stack direction="block" gap="base">
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        {blocked ? (
          <s-banner tone="warning" heading="Nothing to approve">{blocked}</s-banner>
        ) : (
          <>
            <s-text>
              Use this only when the customer has not approved the estimate themselves. Call or message
              them, tell them the estimate{amount ? ` of ₹${amount.toLocaleString("en-IN")}` : ""}, and get a clear yes first.
            </s-text>
            {info.customer ? <s-text color="subdued">Customer: {info.customer}</s-text> : null}
            <s-text-field
              label="How did the customer approve?"
              placeholder="e.g. Phone call 30 Nov, 4:15 pm — agreed to pay at the store"
              value={note}
              onInput={(e) => setNote(val(e))}
            />
            <s-checkbox
              label="I told the customer the estimate and they clearly approved it"
              checked={confirmed}
              onChange={(e) => setConfirmed(Boolean(e?.currentTarget?.checked ?? e?.target?.checked))}
            />
            <s-text color="subdued">The customer gets the usual "repair charges confirmed" email. Payment is collected at the counter.</s-text>
          </>
        )}
      </s-stack>
      <s-button slot="primary-action" variant="primary" onClick={submit} loading={busy} disabled={!canSubmit}>
        Approve for customer
      </s-button>
      <s-button slot="secondary-actions" onClick={() => shopify.close?.()}>Cancel</s-button>
    </s-admin-action>
  );
}

export default async () => {
  render(<RepairStaffApproval />, document.body);
};
