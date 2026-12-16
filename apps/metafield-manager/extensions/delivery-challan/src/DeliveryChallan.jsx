import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Delivery challan or B2B sale — make it, or cancel it, from one explicit button each.
//
// Staff pick the document first. Both use the challan valuation; a B2B sale adds 3% GST, draws an AURA-
// invoice number, and needs the buyer's GSTIN when shipping outside our stores. Either one must be raised on
// its own draft order, never the customer's sale draft, because the prices are different.
//
// Replaces typing the make-memo-custom / cancel-memo-custom tags. Everything happens on the
// middleware (src/modules/challan/routes.js) and the answer comes straight back here: the DC number,
// or exactly what is missing. Nothing is written until staff confirm.
//
//   Make   → sets where the goods go, draws the next DC- number from the From store's book, and
//            prices the draft at gold + making 100%, diamond 50% (the challan valuation).
//   Cancel → voids the number (never reused). The draft's prices stay as they are.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";

const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";
const DOCS = {
  challan: { title: "Delivery challan", name: "delivery challan", short: "Challan", template: "Delivery Challan", series: "DC" },
  b2b: { title: "B2B sale", name: "B2B sale invoice", short: "B2B sale invoice", template: "Inter Store Sale", series: "AURA" },
};
const stateOf = (code) => String(code || "").split("-")[0].toUpperCase();
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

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

function DeliveryChallan() {
  const draftGid = shopify.data?.selected?.[0]?.id || "";
  const draftId = String(draftGid).split("/").pop();
  const [s, setS] = useState(null);           // status from GET /api/challan/:id
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stage, setStage] = useState("form"); // form | confirm | cancel
  const [shipOutside, setShipOutside] = useState(false);
  const [from, setFrom] = useState("");
  const [dest, setDest] = useState("");
  const [reason, setReason] = useState("");
  const [picked, setPicked] = useState("challan"); // which document to make
  const [gstin, setGstin] = useState("");
  const [separate, setSeparate] = useState(false); // "this is not the customer's sale draft"
  const [result, setResult] = useState(null); // { kind: 'made'|'cancelled', number, warning? }

  async function load() {
    setLoading(true);
    setError("");
    try {
      const body = await middleware(`/api/challan/${draftId}`);
      setS(body);
      setShipOutside(body.shipOutside);
      setGstin(body.gstin || "");
      if (body.challan?.kind) setPicked(body.challan.kind);
      const known = { ...(body.stores || {}), ...(body.demoStores || {}) };
      const start = known[body.origin] ? body.origin : Object.keys(body.stores || {})[0] || "";
      setFrom(start);
      const others = Object.keys(body.stores || {}).filter((c) => c !== start);
      setDest(body.deliveryCode && body.deliveryCode !== start ? body.deliveryCode : (others[0] || ""));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  async function make() {
    setBusy(true);
    setError("");
    try {
      const body = await middleware(`/api/challan/${draftId}/make`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: picked, origin: from, shipOutside, deliveryCode: shipOutside ? "" : dest, gstin: shipOutside ? gstin : "" }),
      });
      setResult({ kind: "made", number: body.number });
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
      const body = await middleware(`/api/challan/${draftId}/cancel`, {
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

  const doc = DOCS[s?.challan?.kind || picked];
  const isB2b = doc === DOCS.b2b;
  const heading = `${s?.challan ? doc.title : "Delivery challan / B2B sale"}${s?.draft?.name ? ` — ${s.draft.name}` : ""}`;
  const close = <s-button slot="secondary-actions" onClick={() => shopify.close?.()}>Close</s-button>;

  // ── Finished ──
  if (result) {
    return (
      <s-admin-action heading={heading}>
        {result.kind === "made" ? (
          <s-banner tone="success" heading={`${doc.short} ${result.number} made`}>
            The draft is priced and numbered. Refresh the draft page, then print it from
            More actions → Print with Order Printer → {doc.template}.
          </s-banner>
        ) : (
          <s-banner tone={result.warning ? "warning" : "success"} heading={`${doc.short} ${result.number} cancelled`}>
            {result.warning || "The number is void and will never be used again. The draft's prices are unchanged."}
          </s-banner>
        )}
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

  const c = s.challan;
  const storeName = (code) => s.stores?.[code] || s.demoStores?.[code] || code || "—";
  // Demo-only From store (KA-TEST): its own DC-KATEST book, never a real store's numbers.
  // Active/cancelled screens describe the stored From; the form describes the one being picked.
  const isDemoCode = (code) => Boolean(s.demoStores?.[code]);
  const demoBanner = (c && c.status === "active" ? s.demo : isDemoCode(from)) ? (
    <s-banner tone="info" heading="Demo store (KA-TEST)">
      This comes from the demo book ({doc.series}-KATEST-…), not from a real store. Never give it to a customer.
    </s-banner>
  ) : null;

  // Where the goods are delivered decides the tax: same state as the From store, or not.
  const deliveredTo = c && c.status === "active"
    ? (s.shipOutside ? s.customerAddress?.province : stateOf(s.deliveryCode))
    : (shipOutside ? s.customerAddress?.province : stateOf(dest));
  const sentFrom = stateOf(c && c.status === "active" ? s.origin : from);
  const taxName = sentFrom === stateOf(deliveredTo) ? "CGST 1.5% + SGST 1.5%" : "IGST 3%";

  // ── Already cancelled ──
  if (c && c.status === "cancelled") {
    return (
      <s-admin-action heading={heading}>
        <s-banner tone="critical" heading={`${doc.short} ${c.number} was cancelled`}>
          {c.cancelReason ? `Reason: ${c.cancelReason}. ` : ""}A cancelled number is never reissued. To raise a new
          one, duplicate this draft and make it on the copy.
        </s-banner>
        {close}
      </s-admin-action>
    );
  }

  // ── Active challan ──
  if (c && c.status === "active") {
    if (stage === "cancel") {
      return (
        <s-admin-action heading={heading}>
          <s-stack direction="block" gap="base">
            {error ? <s-banner tone="critical">{error}</s-banner> : null}
            <s-banner tone="warning" heading={`Cancel ${doc.name} ${c.number}?`}>
              The number is voided for good and cannot be reused. The draft's prices stay as they are.
              Any printed copy should be destroyed.
            </s-banner>
            <s-text-area label="Reason for cancelling" rows={3} placeholder="e.g. wrong destination store; goods not sent"
              value={reason} onInput={(e) => setReason(val(e))} />
          </s-stack>
          <s-button slot="primary-action" variant="primary" tone="critical" onClick={cancel} loading={busy}
            disabled={Boolean(busy || !reason.trim())}>Cancel {c.number}</s-button>
          <s-button slot="secondary-actions" onClick={() => { setStage("form"); setError(""); }}>Back</s-button>
        </s-admin-action>
      );
    }
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          {demoBanner}
          {error ? <s-banner tone="critical">{error}</s-banner> : null}
          {c.priced ? (
            <s-banner tone="success" heading={`${doc.short} ${c.number} is active`}>
              From {storeName(s.origin)} to {s.shipOutside ? "the customer's address" : storeName(s.deliveryCode)}.
              Print it from More actions → Print with Order Printer → {doc.template}.
            </s-banner>
          ) : (
            <s-banner tone="warning" heading={`${doc.short} ${c.number} is numbered, but its prices may not be applied`}>
              {isB2b ? "" : "If this challan was made with the old tag, it is already priced and nothing needs doing. "}
              If the last attempt here stopped part-way, press Apply prices; the number stays the same.
            </s-banner>
          )}
          {!c.priced && s.preview ? <Preview preview={s.preview} current={s.draft.total} b2b={isB2b} taxName={taxName} /> : null}
        </s-stack>
        {!c.priced ? <s-button slot="primary-action" variant="primary" onClick={make} loading={busy} disabled={busy}>Apply prices</s-button> : null}
        <s-button slot="secondary-actions" tone="critical" onClick={() => { setStage("cancel"); setError(""); }}>Cancel this {isB2b ? "invoice" : "challan"}</s-button>
        {close}
      </s-admin-action>
    );
  }

  // ── The customer's own sale draft: neither document can be made here ──
  if (s.customerSale?.length) {
    return (
      <s-admin-action heading={heading}>
        <s-banner tone="critical" heading="Create a new draft order for this">
          This looks like the customer's own sale draft: it has {s.customerSale.join(", ")}. A delivery challan or
          B2B sale uses different prices and would overwrite the customer's. Create a new draft order with the same
          pieces and make it there.
        </s-banner>
        {close}
      </s-admin-action>
    );
  }

  // ── No document yet ──
  const others = Object.keys(s.stores || {}).filter((code) => code !== from);
  const fromOptions = [...Object.keys(s.stores || {}), ...Object.keys(s.demoStores || {})];
  const pickFrom = (code) => {
    setFrom(code);
    if (dest === code) setDest(Object.keys(s.stores || {}).find((x) => x !== code) || "");
  };
  const missing = [];
  if (!s.enabled) missing.push("delivery challans and B2B sales are switched off on the server");
  if (!s.stores?.[from] && !s.demoStores?.[from]) missing.push("a From store");
  if (!shipOutside && dest && dest === from) missing.push("a To store different from the From store");
  if (shipOutside && !s.customerAddress) missing.push("a customer shipping or billing address with a state on this draft");
  if (!shipOutside && !dest) missing.push("a destination store");
  if (isB2b && shipOutside && !gstin.trim()) missing.push("the buyer's GSTIN");
  if (!separate) missing.push("the new-draft confirmation");
  if (!s.preview?.lines?.length) missing.push("at least one product line on the draft");
  const destination = shipOutside ? `the customer — ${s.customerAddress?.name || ""}, ${s.customerAddress?.line || ""}` : storeName(dest);

  if (stage === "confirm") {
    return (
      <s-admin-action heading={heading}>
        <s-stack direction="block" gap="base">
          {demoBanner}
          <s-banner tone="warning" heading={`Make the ${doc.name}?`}>
            This draws the next {doc.series} number from {storeName(from)}'s book and reprices this draft
            (gold and making in full, diamonds at 50%{isB2b ? ", plus 3% GST" : ""}). The number cannot be taken
            back, only cancelled.
          </s-banner>
          <s-text>From: {storeName(from)}</s-text>
          <s-text>To: {destination}</s-text>
          {isB2b && shipOutside ? <s-text>Buyer's GSTIN: {gstin.trim().toUpperCase()}</s-text> : null}
          <Preview preview={s.preview} current={s.draft.total} b2b={isB2b} taxName={taxName} />
        </s-stack>
        <s-button slot="primary-action" variant="primary" onClick={make} loading={busy} disabled={busy}>Yes, make {isB2b ? "B2B sale" : "challan"}</s-button>
        <s-button slot="secondary-actions" onClick={() => setStage("form")}>Back</s-button>
      </s-admin-action>
    );
  }

  return (
    <s-admin-action heading={heading}>
      <s-stack direction="block" gap="base">
        {demoBanner}
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        <s-banner tone="warning" heading="Use a new draft order">
          Never make this on the customer's own sale draft. The prices are different and this replaces them.
        </s-banner>
        <s-select label="Document" value={picked} onChange={(e) => setPicked(DOCS[val(e)] ? val(e) : "challan")}>
          <s-option value="challan">Delivery challan (no tax)</s-option>
          <s-option value="b2b">B2B sale (tax invoice, 3% GST)</s-option>
        </s-select>
        {s.originLocked ? (
          <s-text>From: <s-text type="strong">{storeName(from)}</s-text> (set by this draft's state: tag)</s-text>
        ) : (
          <s-select label="From store" value={from} onChange={(e) => pickFrom(val(e))}>
            {fromOptions.map((code) => <s-option value={code}>{storeName(code)}</s-option>)}
          </s-select>
        )}
        <s-checkbox label="Ship outside — deliver to the customer's address, not to a store" checked={shipOutside}
          onInput={(e) => setShipOutside(Boolean(e?.currentTarget?.checked ?? e?.target?.checked))} />
        {shipOutside ? (
          s.customerAddress
            ? <s-text>To: {s.customerAddress.name}, {s.customerAddress.line}</s-text>
            : <s-text color="subdued">This draft has no customer address with a state. Add one to the draft first.</s-text>
        ) : (
          <s-select label="To store" value={dest} onChange={(e) => setDest(val(e))}>
            {others.map((code) => <s-option value={code}>{storeName(code)}</s-option>)}
          </s-select>
        )}
        {isB2b && shipOutside ? (
          <s-text-field label="Buyer's GSTIN (compulsory)" placeholder="15 characters, e.g. 27ABCDE1234F1Z5" value={gstin}
            onInput={(e) => setGstin(val(e))} />
        ) : null}
        <s-checkbox label="This is a new draft order, separate from the customer's sale" checked={separate}
          onInput={(e) => setSeparate(Boolean(e?.currentTarget?.checked ?? e?.target?.checked))} />
        {s.preview?.lines?.length ? <Preview preview={s.preview} current={s.draft.total} b2b={isB2b} taxName={taxName} /> : null}
        {missing.length ? <s-text color="subdued">Still needed: {missing.join("; ")}</s-text> : null}
      </s-stack>
      <s-button slot="primary-action" variant="primary" onClick={() => setStage("confirm")} disabled={Boolean(missing.length)}>Make {doc.name}</s-button>
      {close}
    </s-admin-action>
  );
}

function Preview({ preview, current, b2b, taxName }) {
  if (!preview?.lines?.length) return null;
  return (
    <s-stack direction="block" gap="small-200">
      <s-text type="strong">{b2b ? "B2B sale prices, before GST" : "Challan prices"}</s-text>
      {preview.lines.map((l) => (
        <s-text>{l.title}{l.quantity > 1 ? ` × ${l.quantity}` : ""}: {inr(l.current)} → {inr(l.challan)}</s-text>
      ))}
      {b2b ? (
        <>
          <s-text>Taxable value {inr(preview.total)} + {taxName} {inr(preview.totalWithGst - preview.total)}</s-text>
          <s-text type="strong">Invoice total {inr(preview.totalWithGst)} · draft total now {inr(current)}</s-text>
        </>
      ) : <s-text>Draft total now {inr(current)} · challan value {inr(preview.total)}</s-text>}
    </s-stack>
  );
}

export default async () => {
  render(<DeliveryChallan />, document.body);
};
