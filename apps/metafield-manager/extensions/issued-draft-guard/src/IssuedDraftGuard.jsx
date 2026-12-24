import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Challan / sale draft guard — a red "do not convert" banner on the draft page.
//
// Founder rule (2026-12-24): a draft marked DC issued or sale issued (b2b-issued), or whose DC or sale
// was cancelled, must never be converted into an order. Shopify Basic cannot refuse the conversion, so
// this banner warns staff first; if the draft is converted anyway the middleware cancels the order
// within seconds (src/modules/challan/conversion_guard.js). Keep the tag list equal to that file's.
// Reads the draft directly (Direct API access); writes nothing.

const DOCS = {
  "dc-issued":     { doc: "Delivery challan", state: "issued" },
  "dc-cancelled":  { doc: "Delivery challan", state: "cancelled" },
  "b2b-issued":    { doc: "B2B sale invoice", state: "issued" },
  "b2b-cancelled": { doc: "B2B sale invoice", state: "cancelled" },
};

const QUERY = `query($id: ID!) {
  draftOrder(id: $id) {
    status tags
    serial: metafield(namespace: "custom", key: "serial_code") { value }
  }
}`;

function IssuedDraftGuard() {
  const id = String(shopify.data?.selected?.[0]?.id || "");
  const [info, setInfo] = useState(null);

  useEffect(() => {
    if (!id) return;
    shopify.query(QUERY, { variables: { id } })
      .then((res) => {
        const d = res?.data?.draftOrder;
        if (!d) return;
        const tags = (d.tags || []).map((t) => String(t).toLowerCase());
        const tag = Object.keys(DOCS).find((t) => tags.includes(t));
        setInfo(tag ? { ...DOCS[tag], serial: d.serial?.value || "", completed: d.status === "COMPLETED" } : { none: true });
      })
      .catch(() => setInfo({ none: true }));
  }, [id]);

  if (!info || info.none) {
    return (
      <s-admin-block heading="Challan / sale check">
        <s-text color="subdued">{info ? "Not a challan or B2B sale draft. It can be converted as normal." : "Checking…"}</s-text>
      </s-admin-block>
    );
  }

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

export default async () => {
  render(<IssuedDraftGuard />, document.body);
};
