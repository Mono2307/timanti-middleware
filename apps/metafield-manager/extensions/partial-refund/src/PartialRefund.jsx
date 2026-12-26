import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Partial refund — tie a refund to the pieces it was for.
//
// Staff send the money back at the gateway or by bank transfer first, as always. Then, instead of
// Shopify's Refund button, they open this: pick the pieces, the amount for each, the mode, reference
// and date, and save. The middleware (src/modules/payments/partial_refund.js) records our refund,
// records it in Shopify with notify off and no items marked returned, and emails the customer a
// refund note that lists the pieces. Nothing moves money.
//
// A refund made earlier with Shopify's Refund button is offered here too, to be recorded once: the
// middleware sees Shopify already has it and does not add a second one.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";

const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";
const checked = (e) => Boolean(e?.currentTarget?.checked ?? e?.target?.checked);
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[₹,\s]/g, "")); return Number.isFinite(n) ? n : 0; };
const MODE_LABELS = { "bank transfer": "Bank transfer", upi: "UPI", card: "Card", online_link: "Payment link", cash: "Cash", pos: "POS terminal" };

async function middleware(path, init = {}) {
  const idToken = await shopify.auth.idToken();
  if (!idToken) throw new Error("this admin session could not be verified");
  const res = await fetch(`${MIDDLEWARE_BASE_URL}${path}`, {
    ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${idToken}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    throw new Error((body.missing?.length ? `${body.error}: ${body.missing.join("; ")}` : body.error) || `HTTP ${res.status}`);
  }
  return body;
}

function PartialRefund() {
  const orderId = String(shopify.data?.selected?.[0]?.id || "").split("/").pop();
  const [s, setS] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stage, setStage] = useState("form"); // form | confirm
  const [amounts, setAmounts] = useState({}); // line id → typed amount
  const [mode, setMode] = useState("bank transfer");
  const [reference, setReference] = useState("");
  const [date, setDate] = useState("");
  const [note, setNote] = useState("");
  const [notify, setNotify] = useState(true);
  const [result, setResult] = useState(null);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const body = await middleware(`/api/partial-refund/${orderId}`);
      setS(body);
      setDate(body.today || "");
      const old = body.unrecorded?.[0];
      if (old) {
        // Shopify knows the date, and sometimes the piece. Whatever it does not know, staff fill in.
        setDate(old.date || body.today || "");
        setNotify(false);
        setAmounts(Object.fromEntries((old.items || []).filter((i) => body.lines.some((l) => l.id === i.line_item_id)).map((i) => [i.line_item_id, String(i.amount)])));
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  // The refund being recorded, if its total is one Shopify already has.
  const typed = Object.values(amounts).reduce((t, a) => t + num(a), 0);
  const old = (s?.unrecorded || []).find((r) => Math.abs(r.value - typed) <= 1);

  async function save() {
    setBusy(true);
    setError("");
    try {
      const lines = Object.entries(amounts).filter(([, a]) => num(a) > 0).map(([lineItemId, amount]) => ({ lineItemId, amount }));
      const body = await middleware(`/api/partial-refund/${orderId}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lines, mode, reference: reference.trim(), date, note: note.trim(), notify, existing: Boolean(old) }),
      });
      setResult(body);
    } catch (e) {
      setError(e.message);
      setStage("form");
    } finally {
      setBusy(false);
    }
  }

  const heading = `Partial refund${s?.order?.name ? ` — ${s.order.name}` : ""}`;
  const close = <s-button slot="secondary-actions" onClick={() => shopify.close?.()}>Close</s-button>;

  if (result) {
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          <s-banner tone={result.warning ? "warning" : "success"} heading={`Refund of ${inr(result.total)} saved`}>
            {result.warning || `${result.existing ? "Recorded in our books; Shopify already had it" : "Recorded in our books and in Shopify"}${result.emailed ? ", and the customer has been emailed the refund note" : ""}.`}
          </s-banner>
          {result.lines.map((l) => <s-text>{l.title}: {inr(l.amount)}</s-text>)}
        </s-stack>
        <s-button slot="primary-action" variant="primary" onClick={() => shopify.close?.()}>Done</s-button>
      </s-admin-action>
    );
  }

  if (loading || !s) {
    return (
      <s-admin-action heading={heading} loading={loading}>
        {error ? <s-banner tone="critical">{error}</s-banner> : <s-text>Loading…</s-text>}
        {close}
      </s-admin-action>
    );
  }

  const picked = s.lines.filter((l) => num(amounts[l.id]) > 0);
  const total = Math.round(picked.reduce((t, l) => t + num(amounts[l.id]), 0) * 100) / 100;
  const missing = [];
  if (s.order.cancelled) missing.push("an order that is not cancelled");
  if (!picked.length) missing.push("an amount against at least one piece");
  for (const l of picked) if (num(amounts[l.id]) > l.left + 0.5) missing.push(`${l.title}: at most ${inr(l.left)}`);
  if (total > s.left + 0.5) missing.push(`a total within the ${inr(s.left)} paid and not yet refunded`);
  if (mode !== "cash" && !reference.trim() && !old) missing.push("the gateway / UTR reference");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) missing.push("the date (YYYY-MM-DD)");

  const shopifyLine = old ? "Shopify already has this refund, so it is not added there again." : s.shopifyRecord?.ok
    ? "It is also recorded in Shopify as a refund (no items marked returned, Shopify's own email off)."
    : `It will NOT be recorded in Shopify: ${s.shopifyRecord?.why}.`;

  if (stage === "confirm") {
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          <s-banner tone="warning" heading={`Save a refund of ${inr(total)}?`}>
            Only save this once the money has actually gone back. {shopifyLine}{" "}
            {notify ? `The customer gets our refund note at ${s.order.email || "(no email on the order)"}.` : "No email is sent."}
          </s-banner>
          {picked.map((l) => <s-text>{l.title}: {inr(num(amounts[l.id]))}</s-text>)}
          <s-text>{MODE_LABELS[mode] || mode}{reference.trim() ? ` · Ref ${reference.trim()}` : ""} · {date}</s-text>
        </s-stack>
        <s-button slot="primary-action" variant="primary" onClick={save} loading={busy} disabled={busy}>Yes, save refund</s-button>
        <s-button slot="secondary-actions" onClick={() => setStage("form")}>Back</s-button>
      </s-admin-action>
    );
  }

  return (
    <s-admin-action heading={heading}>
      <s-stack direction="block" gap="base">
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        <s-text>Paid {inr(s.paid)} · refunded so far {inr(s.refunded)} · left {inr(s.left)}</s-text>
        {s.previous?.length ? (
          <s-text color="subdued">Earlier refunds: {s.previous.map((p) => `${inr(p.value)} ${p.mode || ""} ${p.date || ""}`.trim()).join("; ")}</s-text>
        ) : null}
        {s.slotsFull ? (
          <s-text color="subdued">This order already has two refunds; this one is added to the second.</s-text>
        ) : null}
        {s.unrecorded?.length ? (
          <s-banner tone="info" heading="Refund in Shopify that is not in our records">
            {s.unrecorded.map((r) => `${inr(r.value)} on ${r.date}`).join("; ")}. To record it, enter that amount against the piece it was for. It is not added to Shopify again.
          </s-banner>
        ) : null}
        {!old && !s.shopifyRecord?.ok ? <s-banner tone="info">{shopifyLine}</s-banner> : null}
        <s-text type="strong">Amount per piece</s-text>
        {s.lines.map((l) => (
          <s-text-field label={`${l.title}${l.quantity > 1 ? ` × ${l.quantity}` : ""} — sold ${inr(l.value)}${l.refunded ? `, ${inr(l.refunded)} already back` : ""}`}
            placeholder={`up to ${inr(l.left)}`} value={amounts[l.id] || ""} disabled={l.left <= 0}
            onInput={(e) => setAmounts({ ...amounts, [l.id]: val(e) })} />
        ))}
        <s-text type="strong">Total refund {inr(total)}</s-text>
        <s-select label="Refund mode" value={mode} onChange={(e) => setMode(val(e))}>
          {(s.modes || []).map((m) => <s-option value={m}>{MODE_LABELS[m] || m}</s-option>)}
        </s-select>
        <s-text-field label={mode === "cash" || old ? "Reference (optional)" : "Gateway / UTR reference"} value={reference}
          onInput={(e) => setReference(val(e))} />
        <s-text-field label="Date the money went back (YYYY-MM-DD)" value={date} onInput={(e) => setDate(val(e))} />
        <s-text-field label="Note (optional, internal)" value={note} onInput={(e) => setNote(val(e))} />
        <s-checkbox label="Email the customer the refund note with these pieces" checked={notify}
          onInput={(e) => setNotify(checked(e))} />
        {missing.length ? <s-text color="subdued">Still needed: {missing.join("; ")}</s-text> : null}
      </s-stack>
      <s-button slot="primary-action" variant="primary" onClick={() => setStage("confirm")} disabled={Boolean(missing.length)}>Save refund</s-button>
      {close}
    </s-admin-action>
  );
}

export default async () => {
  render(<PartialRefund />, document.body);
};
