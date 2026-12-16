/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { useState } from "preact/hooks";

// Staff approval of a repair estimate, at the top of the Jewellery Workspace.
//
// For the customer who got the estimate and never clicked approve: staff call or message them, hear a
// clear yes, and record it here. POST /api/repairs/staff-approve (src/modules/after-sales/
// staff_approval.js) re-checks the draft, records who approved and the note, and starts the same flow
// as the customer's own "pay at the store" click.
//
// One shared file, imported by all four copies of MetafieldManager.jsx. Shows nothing at all unless
// the draft is a paid repair still waiting for approval, and stays a single button until pressed.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";
const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";

// "hidden" | "waiting" (no estimate sent yet) | "ready" | "staff-approved".
// Display only; approvalState in the middleware is what enforces the rules.
export function staffApprovalView(tags) {
  const set = new Set((tags ?? []).map((t) => String(t).trim().toLowerCase()));
  const has = (t) => set.has(t);
  if (has("free-repair") || has("repair-free") || has("repair-paid") || has("repair-complete")) return "hidden";
  if (has("repair-store-approved")) return has("repair-staff-approved") ? "staff-approved" : "hidden";
  if (has("repair-estimate-sent")) return "ready";
  return has("repair-intake") ? "waiting" : "hidden";
}

export default function StaffRepairApproval({ draftId, tags, onApproved }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const idToken = await globalThis.shopify.auth.idToken();
      if (!idToken) throw new Error("this admin session could not be verified");
      const res = await fetch(`${MIDDLEWARE_BASE_URL}/api/repairs/staff-approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ draftId, note: note.trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
      setDone(true);
      onApproved?.();
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  const view = staffApprovalView(tags);
  if (done || view === "staff-approved") {
    return <s-banner tone="success" heading="Repair estimate approved by staff for the customer" />;
  }
  if (view === "hidden") return null;

  return (
    <s-section heading="Repair estimate approval">
      <s-stack direction="block" gap="base">
        {view === "waiting" ? (
          <s-text tone="subdued">Available once the estimate has been sent to the customer.</s-text>
        ) : null}
        {!open ? (
          <s-button variant="primary" disabled={view !== "ready"} onClick={() => setOpen(true)}>
            Approve repair for customer
          </s-button>
        ) : (
          <>
            <s-text>Call or message the customer, tell them the estimate, and get a clear yes first.</s-text>
            <s-text-field
              label="How did the customer approve?"
              placeholder="e.g. Phone call, 4:15 pm - will pay at the store"
              value={note}
              onInput={(e) => setNote(val(e))}
            />
            <s-checkbox
              label="I told the customer the estimate and they clearly approved it"
              checked={confirmed}
              // onInput: s-checkbox fires change only once it loses focus.
              onInput={(e) => setConfirmed(Boolean(e?.currentTarget?.checked ?? e?.target?.checked))}
            />
            <s-text tone="subdued">The customer is emailed that the charges are confirmed. Payment is collected at the store.</s-text>
            {error ? <s-banner tone="critical">{error}</s-banner> : null}
            <s-stack direction="inline" gap="base">
              <s-button variant="primary" onClick={submit} loading={busy} disabled={Boolean(busy || !confirmed || !note.trim())}>
                Confirm approval
              </s-button>
              <s-button disabled={busy} onClick={() => { setOpen(false); setError(""); }}>Cancel</s-button>
            </s-stack>
          </>
        )}
      </s-stack>
    </s-section>
  );
}
