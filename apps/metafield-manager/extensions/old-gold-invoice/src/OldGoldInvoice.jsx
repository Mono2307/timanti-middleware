import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Old gold invoice — the B2B invoice that moves a retail order's old gold from the store to HQ.
//
// ONE FILE, TWO EXTENSIONS: extensions/old-gold-invoice (on an order) and
// extensions/old-gold-invoice-draft (on a draft) carry this same file. Keep them identical.
//
// Founder rules (2026-12-21): one invoice per retail order whose old gold was really used, raised by
// this button only once the draft has converted. KA-HSR → MH-HQ, AURA- number, HSN 710812, 3% GST on
// top of the old-gold value, gold at 100%. The form starts from the order's old-gold purity, weight and
// value; every figure can be typed over, so an exchange-sheet or voucher case can still be invoiced.
// Everything happens on the middleware (src/modules/old-gold/routes.js); nothing is written until
// staff confirm.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";

const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[₹,\s]|rs\.?|k$/gi, "")); return Number.isFinite(n) ? n : null; };
const round2 = (n) => Math.round(n * 100) / 100;
const STORE_NAMES = { "KA-HSR": "Bengaluru HSR (KA-HSR)", "MH-HQ": "Mumbai HQ (MH-HQ)", "KA-TEST": "KA-TEST (demo)" };
const storeName = (c) => STORE_NAMES[c] || c || "—";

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

function OldGoldInvoice() {
  const gid = String(shopify.data?.selected?.[0]?.id || "");
  const kind = gid.includes("/DraftOrder/") ? "draft" : "order";
  const id = gid.split("/").pop();
  const [s, setS] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stage, setStage] = useState("form"); // form | confirm | cancel
  const [purity, setPurity] = useState("");
  const [weight, setWeight] = useState("");
  const [rate, setRate] = useState("");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [result, setResult] = useState(null);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const body = await middleware(`/api/old-gold-invoice/${kind}/${id}`);
      setS(body);
      const p = body.prefill || {};
      setPurity(p.purity != null ? String(p.purity) : "");
      setWeight(p.weight != null ? String(p.weight) : "");
      setRate(p.rate != null ? String(p.rate) : "");
      setValue(p.value != null ? String(p.value) : "");
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  // Typing weight or rate recomputes the value; typing the value directly wins (as on the order).
  const onWeight = (v) => { setWeight(v); const w = num(v), r = num(rate); if (w > 0 && r > 0) setValue(String(round2(w * r))); };
  const onRate = (v) => { setRate(v); const w = num(weight), r = num(v); if (w > 0 && r > 0) setValue(String(round2(w * r))); };

  async function raise() {
    setBusy(true);
    setError("");
    try {
      const body = await middleware(`/api/old-gold-invoice/${s.order.id}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ purity, weight, rate, value }),
      });
      setResult({ kind: "made", number: body.number, draft: body.draft, line: body.line });
    } catch (e) {
      setError(e.message);
      setStage("form");
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    setError("");
    try {
      const body = await middleware(`/api/old-gold-invoice/${s.order.id}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim() }),
      });
      setResult({ kind: "cancelled", number: body.number, warning: body.warning });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const heading = `Old gold invoice${s?.order?.name ? ` — ${s.order.name}` : s?.draft?.name ? ` — ${s.draft.name}` : ""}`;
  const close = <s-button slot="secondary-actions" onClick={() => shopify.close?.()}>Close</s-button>;
  const done = <s-button slot="primary-action" variant="primary" onClick={() => shopify.close?.()}>Done</s-button>;

  if (result) {
    return (
      <s-admin-action heading={heading}>
        {result.kind === "made" ? (
          <s-stack direction="block" gap="base">
            <s-banner tone="success" heading={`Old-gold invoice ${result.number} raised`}>
              It is on draft {result.draft?.name}. Open that draft and print it from More actions → Print with
              Order Printer → Inter Store Sale.
            </s-banner>
            <s-text>{result.line?.title}</s-text>
            <s-text>Taxable value {inr(result.line?.taxable)} + GST 3% {inr(result.line?.gst)} = {inr(result.line?.amount)}</s-text>
          </s-stack>
        ) : (
          <s-banner tone={result.warning ? "warning" : "success"} heading={`Old-gold invoice ${result.number} cancelled`}>
            {result.warning || "The number is void and will never be used again. A new invoice can be raised for this order."}
          </s-banner>
        )}
        {done}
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

  if (s.state === "not_converted") {
    return (
      <s-admin-action heading={heading}>
        <s-banner tone="info" heading="Convert the draft first">
          The old-gold invoice can only be raised once this draft has become an order, because only then is the
          old gold known to be used. Convert the draft, then open Old gold invoice again from the draft or the order.
        </s-banner>
        {close}
      </s-admin-action>
    );
  }

  if (s.state === "is_invoice") {
    return (
      <s-admin-action heading={heading}>
        <s-banner tone="info" heading="This draft is an old-gold invoice">
          Print it from More actions → Print with Order Printer → Inter Store Sale. To cancel it, open Old gold
          invoice from the retail order it was raised for.
        </s-banner>
        {close}
      </s-admin-action>
    );
  }

  const inv = s.invoice;
  const viaDraft = s.fromDraft ? <s-text color="subdued">Opened from draft {s.fromDraft}: this works on its order {s.order.name}.</s-text> : null;

  // ── Already has a live invoice ──
  if (inv && inv.status === "active") {
    if (stage === "cancel") {
      return (
        <s-admin-action heading={heading}>
          <s-stack direction="block" gap="base">
            {error ? <s-banner tone="critical">{error}</s-banner> : null}
            <s-banner tone="warning" heading={`Cancel old-gold invoice ${inv.number}?`}>
              The number is voided for good and cannot be reused. Any printed copy should be destroyed. After
              this, a new invoice can be raised for {s.order.name}.
            </s-banner>
            <s-text-area label="Reason for cancelling" rows={3} placeholder="e.g. wrong weight entered"
              value={reason} onInput={(e) => setReason(val(e))} />
          </s-stack>
          <s-button slot="primary-action" variant="primary" tone="critical" onClick={cancel} loading={busy}
            disabled={Boolean(busy || !reason.trim())}>Cancel {inv.number}</s-button>
          <s-button slot="secondary-actions" onClick={() => { setStage("form"); setError(""); }}>Back</s-button>
        </s-admin-action>
      );
    }
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          {viaDraft}
          {error ? <s-banner tone="critical">{error}</s-banner> : null}
          <s-banner tone="success" heading={`Old-gold invoice ${inv.number} is active`}>
            On draft {inv.draftName || inv.draftId}. Each order gets one old-gold invoice. Print it from that
            draft: More actions → Print with Order Printer → Inter Store Sale.
          </s-banner>
        </s-stack>
        <s-button slot="secondary-actions" tone="critical" onClick={() => { setStage("cancel"); setError(""); }}>Cancel this invoice</s-button>
        {close}
      </s-admin-action>
    );
  }

  // ── No invoice yet (or the last one was cancelled) ──
  const k = num(purity), w = num(weight), v = num(value);
  const taxable = v > 0 ? round2(v) : 0;
  const gst = round2(taxable * (s.gstRate || 0.03));
  const missing = [];
  if (s.order.cancelled) missing.push("an order that is not cancelled");
  if (!s.originAllowed) missing.push(`an order from ${s.origins.join(" or ")} (this one is from ${s.origin || "no store"})`);
  if (!(k > 0 && k <= 24)) missing.push("purity in karat (1–24)");
  if (!(w > 0)) missing.push("weight in grams");
  if (!(v > 0)) missing.push("value (or a rate per gram)");

  const figures = (
    <s-stack direction="block" gap="small-200">
      <s-text>From {storeName(s.origin)} to {storeName(s.destination)} · HSN {s.hsn}</s-text>
      <s-text>{k ? `${k}K` : "—"} · {w ? `${w} g` : "—"} · {w > 0 && v > 0 ? `${inr(round2(v / w))}/g` : "—"}</s-text>
      <s-text type="strong">Taxable value {inr(taxable)} + GST 3% {inr(gst)} = {inr(taxable + gst)}</s-text>
    </s-stack>
  );

  if (stage === "confirm") {
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          <s-banner tone="warning" heading="Raise the old-gold invoice?">
            This creates a new B2B sale draft and draws the next AURA number from {storeName(s.origin)}'s book. The
            number cannot be taken back, only cancelled.
          </s-banner>
          <s-text>For retail order {s.order.name}{s.order.serial ? ` (${s.order.serial})` : ""}</s-text>
          {figures}
        </s-stack>
        <s-button slot="primary-action" variant="primary" onClick={raise} loading={busy} disabled={busy}>Yes, raise invoice</s-button>
        <s-button slot="secondary-actions" onClick={() => setStage("form")}>Back</s-button>
      </s-admin-action>
    );
  }

  const p = s.prefill || {};
  return (
    <s-admin-action heading={heading}>
      <s-stack direction="block" gap="base">
        {viaDraft}
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        {s.lastCancelled ? <s-text color="subdued">Last invoice cancelled: {s.lastCancelled}</s-text> : null}
        {inv && inv.status === "unnumbered" ? (
          <s-banner tone="warning" heading="The last attempt stopped part-way">
            Draft {inv.draftName || inv.draftId} was created but not numbered. Raising again finishes that same draft
            with the figures below.
          </s-banner>
        ) : null}
        <s-text color="subdued">
          {p.fromOrder ? "Filled in from the order's old-gold fields. " : "This order has no old-gold fields: type the figures. "}
          {p.tableRate ? `Today's buying rate for ${p.purity}K is ${inr(p.tableRate)}/g.` : ""}
        </s-text>
        <s-text-field label="Purity (karat)" placeholder="e.g. 22" value={purity} onInput={(e) => setPurity(val(e))} />
        <s-text-field label="Weight (g)" placeholder="e.g. 10.250" value={weight} onInput={(e) => onWeight(val(e))} />
        <s-text-field label="Rate (₹ per g)" placeholder="from the buying table" value={rate} onInput={(e) => onRate(val(e))} />
        <s-text-field label="Value (₹, before GST)" placeholder="weight × rate, or the amount credited" value={value}
          onInput={(e) => setValue(val(e))} />
        {figures}
        {missing.length ? <s-text color="subdued">Still needed: {missing.join("; ")}</s-text> : null}
      </s-stack>
      <s-button slot="primary-action" variant="primary" onClick={() => setStage("confirm")} disabled={Boolean(missing.length)}>Raise old-gold invoice</s-button>
      {close}
    </s-admin-action>
  );
}

export default async () => {
  render(<OldGoldInvoice />, document.body);
};
