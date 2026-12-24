import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Draft checks — one block on the draft page, two jobs. Reads the draft directly; writes nothing.
//
// 1. CHALLAN / SALE GUARD (founder rule 2026-12-24): a draft marked DC issued or sale issued
//    (b2b-issued), or whose DC or sale was cancelled, must never be converted into an order. Shopify
//    Basic cannot refuse the conversion, so this red banner warns staff first; if it is converted
//    anyway the middleware cancels the order within seconds (src/modules/challan/conversion_guard.js).
//
// 2. OLD GOLD (founder rule 2026-12-24): a retail sale with old gold needs its B2B old-gold invoice
//    (store → MH-HQ), raised by hand with More actions → Old gold invoice once the draft has converted.
//    Never automatic. Before conversion the banner says what is coming; after, whether it is done. The
//    store also gets one email at conversion (src/modules/old-gold/prompt.js — keep the rules equal).

const DOCS = {
  "dc-issued":     { doc: "Delivery challan", state: "issued" },
  "dc-cancelled":  { doc: "Delivery challan", state: "cancelled" },
  "b2b-issued":    { doc: "B2B sale invoice", state: "issued" },
  "b2b-cancelled": { doc: "B2B sale invoice", state: "cancelled" },
};
const OLD_GOLD_STORES = ["KA-HSR", "KA-TEST"];

const QUERY = `query($id: ID!) {
  draftOrder(id: $id) {
    status tags
    serial: metafield(namespace: "custom", key: "serial_code") { value }
    store:  metafield(namespace: "custom", key: "state_code") { value }
    ogPurity: metafield(namespace: "custom", key: "old_gold_purity") { value }
    ogWeight: metafield(namespace: "custom", key: "old_gold_weight") { value }
    ogValue:  metafield(namespace: "custom", key: "old_gold_value") { value }
    order {
      name
      ogInvoice: metafield(namespace: "custom", key: "old_gold_invoice") { value }
    }
  }
}`;

const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[₹,\s]/g, "")); return Number.isFinite(n) ? n : 0; };
const inr = (n) => `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

function read(d) {
  const tags = (d.tags || []).map((t) => String(t).toLowerCase());
  const tag = Object.keys(DOCS).find((t) => tags.includes(t));
  if (tag) return { kind: "doc", ...DOCS[tag], serial: d.serial?.value || "" };
  if (tags.includes("old-gold-invoice")) return { kind: "none" };
  const store = String(d.store?.value || "").trim().toUpperCase();
  const purity = num(d.ogPurity?.value), weight = num(d.ogWeight?.value), value = num(d.ogValue?.value);
  if (OLD_GOLD_STORES.includes(store) && (weight > 0 || value > 0)) {
    const what = [purity ? `${purity}K` : null, weight > 0 ? `${weight} g` : null, value > 0 ? inr(value) : null].filter(Boolean).join(", ");
    return {
      kind: "oldgold", what, store,
      converted: d.status === "COMPLETED", orderName: d.order?.name || "",
      invoice: d.order?.ogInvoice?.value || "",
    };
  }
  return { kind: "none" };
}

function DraftChecks() {
  const id = String(shopify.data?.selected?.[0]?.id || "");
  const [info, setInfo] = useState(null);

  useEffect(() => {
    if (!id) return;
    shopify.query(QUERY, { variables: { id } })
      .then((res) => setInfo(res?.data?.draftOrder ? read(res.data.draftOrder) : { kind: "none" }))
      .catch(() => setInfo({ kind: "none" }));
  }, [id]);

  if (!info) return <s-admin-block heading="Draft checks"><s-text color="subdued">Checking…</s-text></s-admin-block>;

  if (info.kind === "doc") {
    const number = info.serial ? ` ${info.serial.replace(/\s*\(CANCELLED\)\s*$/i, "")}` : "";
    return (
      <s-admin-block heading="Do not convert this draft">
        <s-banner tone="critical" heading={`${info.doc}${number} ${info.state}. Do not convert this draft.`}>
          <s-paragraph>
            {info.state === "cancelled"
              ? `This draft is a cancelled ${info.doc.toLowerCase()}. It is a dead document and must never become an order.`
              : `This draft is a ${info.doc.toLowerCase()}, not a sale. It must never become an order.`}
          </s-paragraph>
          <s-paragraph>
            If it is converted, the order is cancelled automatically within seconds and HQ is alerted. For a real customer sale, raise a fresh draft.
          </s-paragraph>
        </s-banner>
      </s-admin-block>
    );
  }

  if (info.kind === "oldgold") {
    if (!info.converted) {
      return (
        <s-admin-block heading="Old gold on this sale">
          <s-banner tone="warning" heading={`Old gold: ${info.what}`}>
            <s-paragraph>
              Once this draft is converted, raise its old-gold invoice ({info.store} → MH-HQ): More actions → Old gold invoice. It is not raised automatically.
            </s-paragraph>
          </s-banner>
        </s-admin-block>
      );
    }
    if (info.invoice) {
      return (
        <s-admin-block heading="Old gold on this sale">
          <s-banner tone="success" heading={`Old gold invoiced: ${info.invoice}`}>
            <s-paragraph>{`${info.what}${info.orderName ? `, order ${info.orderName}` : ""}.`}</s-paragraph>
          </s-banner>
        </s-admin-block>
      );
    }
    return (
      <s-admin-block heading="Old gold on this sale">
        <s-banner tone="critical" heading="Old gold not yet invoiced">
          <s-paragraph>
            {`${info.what}. Converted${info.orderName ? ` to order ${info.orderName}` : ""}. Raise the old-gold invoice (${info.store} → MH-HQ) now: More actions → Old gold invoice.`}
          </s-paragraph>
          <s-paragraph>If this old gold should not be invoiced (for example it went against a voucher), leave it.</s-paragraph>
        </s-banner>
      </s-admin-block>
    );
  }

  return (
    <s-admin-block heading="Draft checks">
      <s-text color="subdued">No challan, sale invoice or old gold on this draft. It can be converted as normal.</s-text>
    </s-admin-block>
  );
}

export default async () => {
  render(<DraftChecks />, document.body);
};
