// ─────────────────────────────────────────────────────────────────────────────
// emailTemplates.js
// v2 customer-facing email templates — after-sales series.
//
// Visual spec is lifted from timanti_email_preview_full_v2.html: 600px shell,
// 120px logo, 22px/600 heading, 14px/#555 body, summary rows right-aligned at
// 45%, and the four-part standard footer (Need help → social → promises →
// policy links) that must be IDENTICAL across every email in the series.
//
// Layout is table-based on purpose. The HTML previews use flexbox; real email
// clients (Outlook in particular) do not, so anything that has to survive a
// customer's inbox is built with tables here.
// ─────────────────────────────────────────────────────────────────────────────

const LOGO_URL      = 'https://cdn.shopify.com/s/files/1/0775/8322/0993/files/WhatsApp_Image_2026-04-23_at_10.42.47_AM.jpg?v=1777029219';
const SUPPORT_PHONE = '+91 7710968305';
const SUPPORT_EMAIL = 'hello@timanti.in';
const STORE_ADDRESS = '17th Cross, 19th Main Rd, HSR Layout Sec 2, Bengaluru – 560102';
const SITE_URL      = 'https://www.timanti.in';

// Store Google listing — used by the voucher expiry email.
const STORE_MAP_URL = process.env.STORE_MAP_URL || SITE_URL;
// Catalogue landing for "Browse New Arrivals".
const CATALOGUE_URL = process.env.CATALOGUE_URL || SITE_URL;

// NOTE: not yet confirmed by the business. Single point of change.
const REPAIR_TURNAROUND = '10 to 15 days';

const PROMISES = [
  { img: 'https://cdn.shopify.com/s/files/1/0775/8322/0993/files/icon1_10925c66-b900-4920-a93c-49753bce74cf.png?v=1770206196', label: 'BIS Hallmarked<br>Gold' },
  { img: 'https://cdn.shopify.com/s/files/1/0775/8322/0993/files/icon6.png',                                                   label: 'IGI Certified<br>Diamonds' },
  { img: 'https://cdn.shopify.com/s/files/1/0775/8322/0993/files/icon2_1d5faa97-53c3-44c7-9b2a-04ca57696e11.png?v=1770206090', label: 'Lifetime<br>Exchange' }
];

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const money = (n) => 'INR ' + Number(n || 0).toLocaleString('en-IN');

// ── shell ────────────────────────────────────────────────────────────────────

function head() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
  <meta name="viewport" content="width=device-width">
  <style>
    body, p, td, span, li { font-family: 'Helvetica Neue', Arial, sans-serif; margin: 0; padding: 0; }
    h2, h3 { font-family: 'Helvetica Neue', Arial, sans-serif; margin: 0; }
    a { text-decoration: none; }
    /* Phones: the sections and the shared footer (Need help / reviews / promises) lost too much
       width to their side padding, so the buttons and the phone number wrapped. Desktop is unchanged. */
    @media only screen and (max-width: 480px) {
      .tm-fpad { padding: 16px 12px !important; }
      .tm-fin { padding: 18px 10px !important; }
      .tm-col { padding: 0 8px !important; }
      .tm-stack { display: block !important; width: 100% !important; padding: 0 0 8px !important; }
      .tm-stack > table { margin: 0 auto !important; }
    }
  </style>
</head>
<body style="background:#d8d8d8; margin:0; padding:20px 0;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
  <!--[if mso]><table width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
  <!-- Fluid up to 600px: a fixed width="600" overflowed phone screens and clipped the copy.
       Outlook desktop ignores max-width, hence the fixed-width MSO wrapper above. -->
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%; max-width:600px; margin:0 auto; background:#ffffff; border:1px solid #cccccc;">
    <tr><td>
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td align="center" style="padding:18px 40px 14px; text-align:center;">
          <!-- margin:0 auto, not just align="center": a display:block image is only centred by the
               align attribute, and clients that strip it showed the logo hard left. -->
          <img src="${LOGO_URL}" alt="Timanti" width="120" style="max-width:120px; height:auto; display:block; margin:0 auto;">
        </td></tr>
      </table>`;
}

function foot() {
  return `
    </td></tr>
  </table>
  <!--[if mso]></td></tr></table><![endif]-->
  </td></tr></table>
</body>
</html>`;
}

// Heading + optional body copy + optional buttons + optional grey timeline box.
function contentBlock({ ref, heading, body, buttonsHtml, storeLinkHtml, timelineHtml }) {
  return `
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td align="center" style="padding:24px 40px 18px; text-align:center;">
          ${ref ? `<p style="font-size:13px; color:#999999; margin:0 0 5px;">${esc(ref)}</p>` : ''}
          <h2 style="font-size:22px; font-weight:600; color:#111111; margin:0 0 12px;">${heading}</h2>
          ${body ? `<p style="font-size:14px; color:#555555; line-height:1.65; margin:0 0 18px;">${body}</p>` : ''}
          ${buttonsHtml || ''}
          ${storeLinkHtml || ''}
          ${timelineHtml || ''}
        </td></tr>
      </table>`;
}

function button(label, href, alt) {
  const bg = alt ? '#444444' : '#000000';
  return `<table cellpadding="0" cellspacing="0" border="0" align="center" style="margin:5px auto;"><tr>
    <td style="background:${bg}; border-radius:4px;" align="center">
      <a href="${href}" target="_blank" style="display:inline-block; color:#ffffff; font-size:14px; font-weight:500; padding:13px 26px;">${esc(label)}</a>
    </td></tr></table>`;
}

function storeLink(label, href) {
  return `<p style="font-size:14px; margin:8px 0 0;"><a href="${href}" target="_blank" style="color:#fc7d27;">${esc(label)}</a></p>`;
}

function timeline(innerHtml) {
  return `<table cellpadding="0" cellspacing="0" border="0" align="center" style="margin:14px auto 0; max-width:460px;"><tr>
    <td style="background:#f6f6f6; border-radius:4px; padding:12px 16px; font-size:12px; color:#888888; line-height:1.5; text-align:center;">${innerHtml}</td>
  </tr></table>`;
}

// A bordered section with an 8px grey rule above it — the v2 section divider.
function section(innerHtml) {
  return `
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td class="tm-fpad" style="border-top:8px solid #f5f5f5; padding:20px 40px;">${innerHtml}</td></tr>
      </table>`;
}

function h3(text) {
  return `<h3 style="font-size:15px; font-weight:600; color:#111111; margin:0 0 12px;">${esc(text)}</h3>`;
}

// Item row. imageUrl comes from the ORIGINAL order via _image_url on the repair
// draft's line-item properties; falls back to the Timanti diamond mark.
// grossWeight, when supplied, prints directly under the title — the repair emails put the weight of
// the piece we are holding on the record from the first message. Omitted entirely when absent, so
// every other caller renders exactly as before.
function itemRow({ title, qty, variant, imageUrl, grossWeight }) {
  const thumb = imageUrl
    ? `<img src="${imageUrl}" width="60" height="60" alt="" style="width:60px; height:60px; border-radius:4px; display:block; object-fit:cover;">`
    : `<div style="width:60px; height:60px; background:#f8f2ea; border-radius:4px; line-height:60px; text-align:center; font-size:22px; color:#c9a96e;">&#9670;</div>`;
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-bottom:1px solid #f0f0f0;">
      <tr>
        <td width="60" valign="top" style="padding:12px 14px 12px 0;">${thumb}</td>
        <td valign="top" style="padding:12px 0; text-align:left;">
          <div style="font-weight:600; color:#111111; font-size:15px;">${esc(title)}</div>
          ${grossWeight ? `<div style="font-size:12px; color:#888888; margin-top:2px;">Gross weight at receipt: ${esc(grossWeight)} g</div>` : ''}
          ${qty     ? `<div style="font-size:14px; color:#555555; margin-top:1px;">Qty: ${esc(qty)}</div>` : ''}
          ${variant ? `<div style="font-size:13px; color:#888888;">${esc(variant)}</div>` : ''}
        </td>
      </tr>
    </table>`;
}

// Right-hand summary block, indented to 45% like the v2 order summary.
function summary(rows) {
  const body = rows.map(r => {
    const isTotal = !!r.total;
    const labelStyle = isTotal
      ? 'font-size:15px; color:#333333; font-weight:600;'
      : 'font-size:15px; color:#999999;';
    let valueColor = '#333333';
    if (isTotal) valueColor = '#111111';
    if (r.tone === 'refund') valueColor = '#16a34a';
    if (r.tone === 'due')    valueColor = '#dc2626';
    const valueStyle = `font-size:16px; color:${valueColor}; font-weight:${isTotal ? '600' : '500'};`;
    const border = isTotal ? 'border-top:2px solid #e5e5e5; padding-top:8px;' : '';
    return `<tr>
      <td style="${labelStyle} padding:3px 0; ${border}">${esc(r.label)}</td>
      <td align="right" style="${valueStyle} padding:3px 0; ${border}">${esc(r.value)}</td>
    </tr>`;
  }).join('');
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px;"><tr>
      <td width="45%"></td>
      <td><table width="100%" cellpadding="0" cellspacing="0" border="0">${body}</table></td>
    </tr></table>`;
}

function note(text) {
  return `<p style="font-size:12px; color:#666666; line-height:1.5; margin:14px 0 0; text-align:left;">${text}</p>`;
}

// Hyperlink bullets — used for the refund options and balance settlement.
function bullets(items) {
  const lis = items.map(i => `<li style="font-size:14px; color:#444444; line-height:1.75; margin-bottom:6px;">${i}</li>`).join('');
  return `<ul style="text-align:left; max-width:430px; margin:16px auto 0; padding-left:20px;">${lis}</ul>`;
}

// ── standard footer — one definition, used by every email ─────────────────────

function standardFooter() {
  const promises = PROMISES.map(p => `
    <td align="center" style="padding:0 13px;">
      <img src="${p.img}" width="44" height="44" alt="" style="width:44px; height:44px; display:block; margin:0 auto 6px;">
      <span style="font-size:12px; color:#333333; line-height:1.4;">${p.label}</span>
    </td>`).join('');

  return `
      <!-- Need help -->
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td class="tm-fpad" style="border-top:8px solid #f5f5f5; padding:20px 40px;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e6d8cc; border-radius:8px;">
            <tr><td class="tm-fin" align="center" style="padding:20px;">
              <h3 style="font-size:16px; font-weight:500; color:#111111; margin:0 0 8px;">Need help?</h3>
              <p style="font-size:14px; color:#666666; margin:0 auto 16px; max-width:460px; line-height:1.6;">For any help with your order, please call or WhatsApp us on the number below, or reply to this email with your query and our customer team will get back to you.</p>
              <table align="center" cellpadding="0" cellspacing="0" border="0"><tr>
                <td class="tm-col" align="center" valign="top" style="padding:0 18px; white-space:nowrap;">
                  <img src="https://cdn.simpleicons.org/whatsapp/25D366" width="26" height="26" alt="" style="display:block; margin:0 auto 6px;">
                  <strong style="color:#000000; font-size:13px;">Call / WhatsApp</strong><br>
                  <a href="tel:${SUPPORT_PHONE.replace(/\s/g, '')}" style="color:#fc7d27; font-weight:600; text-decoration:underline; font-size:13px;">${SUPPORT_PHONE}</a>
                </td>
                <td class="tm-col" align="center" valign="top" style="padding:0 18px; white-space:nowrap;">
                  <img src="https://api.iconify.design/mdi/email-outline.svg?color=%23333333" width="26" height="26" alt="" style="display:block; margin:0 auto 6px;">
                  <strong style="color:#000000; font-size:13px;">Email us</strong><br>
                  <a href="mailto:${SUPPORT_EMAIL}" style="color:#fc7d27; font-weight:600; text-decoration:underline; font-size:13px;">${SUPPORT_EMAIL}</a>
                </td>
              </tr></table>
            </td></tr>
          </table>
        </td></tr>
      </table>

      <!-- Social -->
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td class="tm-fpad" style="border-top:8px solid #f5f5f5; padding:20px 40px;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f6f6; border-radius:8px;">
            <tr><td class="tm-fin" align="center" style="padding:20px;">
              <h3 style="font-size:16px; font-weight:600; color:#000000; margin:0 0 10px;">We hope you loved the experience so far!</h3>
              <p style="font-size:13px; color:#444444; margin:0 auto 16px; max-width:440px; line-height:1.6;">Please follow us on Instagram and leave us a review on Google. It would mean the world to us.</p>
              <table align="center" cellpadding="0" cellspacing="0" border="0"><tr>
                <td class="tm-stack" align="center" style="padding:0 5px;">
                  <table cellpadding="0" cellspacing="0" border="0" style="background:#ffffff; border:1.5px solid #000000; border-radius:6px;"><tr>
                    <td style="padding:9px 14px; white-space:nowrap;"><a href="https://instagram.com/timanti.official" target="_blank" style="color:#000000; font-size:13px; font-weight:600;"><img src="https://cdn.simpleicons.org/instagram/E4405F" width="14" height="14" alt="" style="vertical-align:middle;">&nbsp;Follow @timanti.official</a></td>
                  </tr></table>
                </td>
                <td class="tm-stack" align="center" style="padding:0 5px;">
                  <table cellpadding="0" cellspacing="0" border="0" style="background:#ffffff; border:1.5px solid #000000; border-radius:6px;"><tr>
                    <td style="padding:9px 14px; white-space:nowrap;"><a href="${STORE_MAP_URL}" target="_blank" style="color:#000000; font-size:13px; font-weight:600;"><img src="https://api.iconify.design/logos/google-icon.svg" width="14" height="14" alt="" style="vertical-align:middle;">&nbsp;Review us on Google</a></td>
                  </tr></table>
                </td>
              </tr></table>

              <!-- WhatsApp opt-in + unsubscribe, grouped and set below the reviews -->
              <table align="center" cellpadding="0" cellspacing="0" border="0" style="margin:34px auto 0; max-width:400px; border-top:1px solid #e4e4e4;"><tr>
                <td align="center" style="padding:18px 0 0;">
                  <p style="margin:0;"><a href="${SITE_URL}" target="_blank" style="color:#fc7d27; font-weight:600; text-decoration:underline; font-size:13px;">Get WhatsApp updates on new collections &amp; offers</a></p>
                  <p style="font-size:10px; color:#bbbbbb; line-height:1.5; margin:9px auto 0; max-width:340px;">By joining WhatsApp updates you consent to receive marketing messages. Unsubscribe anytime.</p>
                </td>
              </tr></table>
            </td></tr>
          </table>
        </td></tr>
      </table>

      <!-- Promises -->
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td class="tm-fpad" style="border-top:8px solid #f5f5f5; padding:20px 40px;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F6F6F6; border-radius:8px;">
            <tr><td align="center" style="padding:18px;">
              <table align="center" cellpadding="0" cellspacing="0" border="0"><tr>${promises}</tr></table>
            </td></tr>
          </table>
        </td></tr>
      </table>

      <!-- Policy links -->
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td align="center" style="background:#F6F6F6; padding:16px 40px; text-align:center;">
          <a href="${SITE_URL}/pages/return-refund-policy" style="color:#fc7d27; font-size:14px;">Return &amp; Refund Policy</a>
          &nbsp;|&nbsp;
          <a href="${SITE_URL}/pages/lifetime-exchange-upgrade" style="color:#fc7d27; font-size:14px;">Lifetime Exchange &amp; Upgrade</a>
        </td></tr>
      </table>

      <!-- Auto-generated notice. Lives in the shared footer so every customer-facing email carries
           it identically; the contact details above are where a reply should go instead. -->
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td align="center" style="background:#F6F6F6; padding:0 40px 16px; text-align:center;">
          <p style="font-size:12px; color:#999999; margin:0;">This is an auto-generated email. Please do not reply.</p>
        </td></tr>
      </table>`;
}

// ═════════════════════════════════════════════════════════════════════════════
// REPAIR SERIES
// ═════════════════════════════════════════════════════════════════════════════

// A repair can cover several pieces of one order — a customer who brings in two rings from order
// #1051 gets ONE repair draft, not two — so every repair email renders a LIST of items.
// `items` is the list; `item` is still accepted so a caller that only ever had one piece keeps
// working, and a repair with nothing copied from an original order still renders its single row.
// itemRow itself is untouched: it is shared with the refund email, which is genuinely single-item.
function repairItemRows({ items, item }) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  return list.map(itemRow).join('');
}

// 1 — Jewellery received. Deliberately vague: no customer name, no fault
// description, no timeline. Nothing here can be contradicted by the estimate.
// extraHtml: sections appended after the summary (outside pieces: inspection record + terms).
function buildRepairReceivedHtml({ draftRef, item, items, extraHtml = '' }) {
  return head()
    + contentBlock({
        ref: `Repair ID: ${draftRef}`,
        heading: `We've received your jewellery for repair`,
        body: 'Our team will review your request and send the estimate soon.'
      })
    + section(h3('Repair summary') + repairItemRows({ items, item }))
    + extraHtml
    + standardFooter()
    + foot();
}

// 2 — Estimated charges. The "approximate and may vary" line is what licenses
// the final email to revise the number; do not remove it.
// breakdown: optional itemised rows [{label, amount}] printed above the total; they sum to it.
function buildRepairEstimateV2Html({ draftRef, item, items, amount, paymentUrl, approveStoreUrl, whatsappUrl, breakdown = [], extraHtml = '' }) {
  const btns = button(`Approve & Pay Now`, paymentUrl) + button('Approve & Pay at Store', approveStoreUrl, true);
  return head()
    + contentBlock({
        ref: `Repair ID: ${draftRef}`,
        heading: 'Your estimated repair charges',
        body: 'Please review the estimated charges below. These figures are approximate and may vary depending on the materials and labour required. Rest assured, our skilled artisans will handle your repair with care and expertise.',
        buttonsHtml: btns,
        storeLinkHtml: storeLink('Ask a question on WhatsApp', whatsappUrl),
        timelineHtml: timeline(`We aim to complete repairs within ${REPAIR_TURNAROUND}. This payment link is valid for 30 days.`)
      })
    + section(
        h3('Repair summary')
        + repairItemRows({ items, item })
        + summary([
            ...breakdown.map(l => ({ label: l.label, value: money(l.amount) })),
            { label: 'Estimated charges', value: money(amount), total: true },
          ])
      )
    + extraHtml
    + standardFooter()
    + foot();
}

// 3 — Charges confirmed. `paid` decides whether money is already in hand, which
// is what determines every branch of the final email.
function buildRepairConfirmedHtml({ draftRef, item, items, amount, paid }) {
  return head()
    + contentBlock({
        ref: `Repair ID: ${draftRef}`,
        heading: 'Your repair charges have been confirmed',
        body: 'Thank you for confirming your estimated repair charges. Our team has begun work on your jewellery.',
        timelineHtml: timeline(
          paid
            ? `We aim to complete repairs within ${REPAIR_TURNAROUND}.`
            : `We aim to complete repairs within ${REPAIR_TURNAROUND}. Payment will be collected when you pick up your piece.`
        )
      })
    + section(
        h3('Repair summary')
        + repairItemRows({ items, item })
        + summary([{ label: paid ? 'Amount received' : 'Estimated charges', value: money(amount), total: true }])
        + note('Please note these charges could be higher or lower depending on the nature of the repair.')
      )
    + standardFooter()
    + foot();
}

// 4 — Ready for collection + final charges, merged into one email.
//
// `mode` is derived by the caller from (was money collected?) x (final vs estimate):
//   'refund'  — prepaid, final lower  → refund option bullets
//   'balance' — prepaid, final higher → settlement bullets
//   'collect' — never prepaid         → payable on collection, no refund possible
//
// trackingId is optional. Both the store address and the shipment line always
// render; the shipment reference is only a hyperlink once an AWB exists,
// otherwise it degrades to plain non-clickable text.
function buildRepairReadyFinalHtml({
  draftRef, item, items, mode,
  estimateAmount, finalAmount, delta,
  refundWalletUrl, refundSourceUrl, payBalanceUrl,
  trackingId, trackingUrl,
  extraHtml = ''
}) {
  let rows;
  let actionSection = '';

  if (mode === 'refund') {
    rows = [
      { label: 'Estimated charges', value: money(estimateAmount) },
      { label: 'Final charges',     value: money(finalAmount) },
      { label: 'Refund due to you', value: money(delta), total: true, tone: 'refund' }
    ];
    // Wallet is live and clickable — it mints a voucher through /repairs/refund-wallet.
    // Source is deliberately NOT a hyperlink until the GoKwik refund route is confirmed;
    // it stays visible so the customer knows the option exists, and reads as plain text.
    actionSection = section(
      h3(`How would you like your refund of ${money(delta)}?`)
      + bullets([
          `<a href="${refundWalletUrl}" style="color:#fc7d27; font-weight:600; text-decoration:underline;">Refund to my Timanti wallet</a> — issued as a voucher, usually within a day`,
          `<span style="color:#444444;">Refund to my original payment method</span> — back to the account you paid from. <span style="color:#999999; font-size:12.5px;">To choose this, reply to this email or call us on ${SUPPORT_PHONE} and our team will arrange it.</span>`
        ])
    );
  } else if (mode === 'balance') {
    rows = [
      { label: 'Estimated charges', value: money(estimateAmount) },
      { label: 'Final charges',     value: money(finalAmount) },
      { label: 'Balance payable',   value: money(delta), total: true, tone: 'due' }
    ];
    actionSection = section(
      h3(`Settling the balance of ${money(delta)}`)
      + bullets([
          `<a href="${payBalanceUrl}" style="color:#fc7d27; font-weight:600; text-decoration:underline;">Pay ${money(delta)} now</a> — secure payment link`,
          'Or pay when you collect your piece at the store'
        ])
    );
  } else if (mode === 'free') {
    // Complimentary, or a job that carried no charge anywhere. No figures at all —
    // showing "Rs.0" three times reads like a billing error.
    rows = null;
  } else if (mode === 'settled') {
    // Prepaid and the final cost matched the estimate. The commonest outcome, so it
    // gets a proper close rather than silence: the numbers reconcile and nothing is owed.
    rows = [
      { label: 'Estimated charges',    value: money(estimateAmount) },
      { label: 'Final charges',        value: money(finalAmount) },
      { label: 'Nothing further to pay', value: money(0), total: true }
    ];
  } else {
    rows = [
      { label: 'Estimated charges',    value: money(estimateAmount) },
      { label: 'Payable on collection', value: money(finalAmount), total: true }
    ];
  }

  const shipmentFragment = (trackingId && trackingUrl)
    ? `<a href="${trackingUrl}" target="_blank" style="color:#fc7d27; font-weight:600; text-decoration:underline;">${esc(trackingId)}</a>`
    : `<span style="color:#888888;">tracking details will follow once dispatched</span>`;

  return head()
    + contentBlock({
        ref: `Repair ID: ${draftRef}`,
        heading: 'Your jewellery is repaired and ready for collection'
      })
    + section(
        h3('Repair summary')
        + repairItemRows({ items, item })
        + (rows ? summary(rows) : '')
        + (mode === 'free' ? note('This repair was carried out at no charge. Nothing is due.') : '')
      )
    + actionSection
    + section(
        h3('Collection or delivery')
        + `<p style="font-size:12px; color:#666666; line-height:1.5; margin:0; text-align:left;">You can collect your piece from our store at ${STORE_ADDRESS}, quoting <strong>${esc(draftRef)}</strong> — or track your shipment here: ${shipmentFragment}.</p>`
      )
    + extraHtml
    + standardFooter()
    + foot();
}

// ═════════════════════════════════════════════════════════════════════════════
// CREDIT INSTRUMENTS
// ═════════════════════════════════════════════════════════════════════════════

const VOUCHER_TERMS = (value, expiry) => [
  `This voucher may only be redeemed against a purchase of value <strong>equal to or higher than</strong> the voucher value of ${money(value)}.`,
  `This voucher is valid for <strong>365 days</strong> from the date of issue and expires on <strong>${esc(expiry)}</strong>. The validity period cannot be extended under any circumstances.`,
  `Valid for <strong>one-time use only</strong>. Any unused balance remaining after redemption is forfeited and will not be re-credited.`,
  `<strong>Non-transferable</strong> — this voucher may only be redeemed by the customer named on this document. It cannot be gifted, sold, or assigned to any third party.`,
  `<strong>Cannot be combined</strong> with any other discount code, coupon, or promotional offer active on the store at the time of redemption.`,
  `<strong>Applicable on all products</strong> listed on www.timanti.in, subject to product availability at the time of redemption. Timanti does not guarantee the availability of any specific item.`,
  `This voucher is issued under <strong>Section 34 of the CGST Act, 2017</strong>, against an exchange transaction on the order referenced above.`,
  `The voucher value is based on prevailing market rates for gold and diamonds applicable to the product at the time this exchange was processed. No adjustments will be made for subsequent rate changes.`,
  `Auracarat Private Limited reserves the right to cancel or void this voucher if the original order is found to be fraudulent, disputed, or returned outside policy.`
];

const EXCHANGE_TERMS = [
  `<strong>One-time use only.</strong> This exchange note is valid for a single application, against a purchase of value <strong>equal to or higher than</strong> the exchange note value. It has been applied to the order shown above and cannot be used again.`,
  `<strong>No residual balance.</strong> Any unused balance remaining after application is forfeited. It will not be carried forward, re-credited, or refunded in any form.`,
  `<strong>Non-transferable.</strong> This exchange note may only be held and used by the customer named above. It cannot be gifted, sold, or assigned to any third party.`,
  `<strong>Cannot be combined.</strong> It cannot be used together with any other discount code, coupon code, or promotional offer active at the time of application.`,
  `<strong>Subject to availability.</strong> Applicable only to products available at the time of application. Timanti does not guarantee the availability of any specific item.`,
  `<strong>Rate basis.</strong> The exchange value is based on the prevailing market rates for gold and diamonds applicable to the product at the time this exchange was processed. No adjustment will be made for any subsequent change in those rates.`,
  `<strong>Record on your invoice.</strong> The final tax invoice for the purchase against which this exchange note has been applied carries the full details of this transaction.`,
  `<strong>Acknowledgement.</strong> An acknowledgement is created at the time this exchange note is generated and forms part of your transaction record.`,
  `<strong>Right to void.</strong> Auracarat Private Limited reserves the right to cancel or void this exchange note if the original order is found to be fraudulent, disputed, or returned outside policy.`
];

function termsSection(title, lead, terms) {
  const lis = terms.map(t =>
    `<li style="font-size:12.5px; color:#555555; line-height:1.6; margin-bottom:8px;">${t}</li>`
  ).join('');
  return section(
    h3(title)
    + (lead ? `<p style="font-size:12.5px; color:#888888; margin:0 0 12px; line-height:1.55;">${lead}</p>` : '')
    + `<ol style="margin:0 0 0 18px; padding:0; text-align:left;">${lis}</ol>`
  );
}

function buildVoucherV2Html({ customerName, cnNumber, creditValue, validUntil, originalOrder }) {
  return head()
    + contentBlock({
        ref: originalOrder ? `Original Order ${originalOrder}` : null,
        heading: 'Your Timanti Voucher',
        body: 'Your store-credit voucher is ready. Use the code below on your next purchase, online or in store.',
        timelineHtml: timeline(`Enter <strong>${esc(cnNumber)}</strong> in the discount field at checkout on <a href="${SITE_URL}" style="color:#fc7d27; font-weight:600; text-decoration:underline;">www.timanti.in</a>, or show this email to our consultant in store.`)
      })
    + section(
        h3('Voucher details')
        + summary([
            { label: 'Voucher code',  value: cnNumber },
            { label: 'Valid until',   value: validUntil },
            { label: 'Voucher value', value: money(creditValue), total: true }
          ])
      )
    + termsSection('Terms & Conditions', 'Reproduced in full from the terms printed on your voucher document.', VOUCHER_TERMS(creditValue, validUntil))
    + standardFooter()
    + foot();
}

// Sweep-driven, 30 days before expiry. One send per voucher — the caller must
// guard on the vch-expiry-reminded tag.
function buildVoucherExpiryHtml({ cnNumber, creditValue, expiryDate, originalOrder }) {
  return head()
    + contentBlock({
        ref: originalOrder ? `Original Order ${originalOrder}` : null,
        heading: 'Your voucher expires in 30 days',
        body: `A reminder that your Timanti voucher of <strong>${money(creditValue)}</strong> expires on <strong>${esc(expiryDate)}</strong>.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
        timelineHtml: timeline(`Enter <strong>${esc(cnNumber)}</strong> in the discount field at checkout on <a href="${SITE_URL}" style="color:#fc7d27; font-weight:600; text-decoration:underline;">www.timanti.in</a>, or show this email to our consultant in store.`)
      })
    + section(
        h3('Voucher details')
        + summary([
            { label: 'Voucher code',  value: cnNumber },
            { label: 'Expires on',    value: expiryDate },
            { label: 'Voucher value', value: money(creditValue), total: true }
          ])
      )
    + standardFooter()
    + foot();
}

function buildExchangeNoteV2Html({ excNumber, excValue, oldOrder, newOrder }) {
  const rows = [{ label: 'Exchange note', value: excNumber }];
  if (newOrder) rows.push({ label: 'Applied to', value: newOrder });
  rows.push({ label: 'Value deducted', value: money(excValue), total: true, tone: 'refund' });

  return head()
    + contentBlock({
        ref: oldOrder ? `Exchanged Item — Order ${oldOrder}` : null,
        heading: 'Your Exchange Note',
        body: 'Your exchange has been applied directly to your new purchase. No action is needed.',
        timelineHtml: timeline('This exchange value has already been deducted from your new invoice. It is not a credit for future use.')
      })
    + section(h3('Exchange details') + summary(rows))
    + termsSection(
        'Exchange Note Conditions & Terms',
        'This exchange note has been applied in full to the order shown above at the time of issue. It cannot be retained, transferred, or used at a later date. The conditions below govern that application — please keep this email with your invoice.',
        EXCHANGE_TERMS
      )
    + standardFooter()
    + foot();
}

// Refund request confirmation.
function buildRefundConfirmationHtml({ orderName, item, refundMethod, refundAmount }) {
  return head()
    + contentBlock({
        ref: `Order ${orderName}`,
        heading: 'Refund request confirmation',
        body: 'Your refund has been processed to your original payment method.',
        storeLinkHtml: storeLink('Visit our online store', SITE_URL)
      })
    + section(
        h3('Items returned')
        + itemRow(item)
        + summary([
            { label: 'Refund method', value: refundMethod || '—' },
            { label: 'Total refund',  value: money(refundAmount), total: true, tone: 'refund' }
          ])
        + note('It can take up to 4 weeks for the refund to reflect in your bank account.')
      )
    + standardFooter()
    + foot();
}

// ── draft-order refund ────────────────────────────────────────────────────────
//
// A deposit taken on a DRAFT going back to the customer. Shopify sends nothing here — a draft has no
// refund object — so this is the only notification the customer ever gets for that money.
//
// Deliberately mimics templates/refund-confirmation.liquid (the Shopify notification that fires for
// an ORDER refund) so the two read as one family: the same black amount callout with the orange
// figure, and the same refund-timeline box. A customer who has seen one should recognise the other.
//
// Two things from that template are deliberately NOT carried over. Its heading is "Your return is
// confirmed" and its body is an "Items returned" table built from refund_line_items — both are wrong
// here, because nothing was returned. A deposit came back. The item table is replaced with the
// payment position, which is what the customer actually needs to know: what they had paid, what has
// gone back, and whether anything is still due.
//
// Sent ONLY when staff press the button in the Metafield Manager. A refund recorded because the
// order value contracted, where the customer immediately settles a new balance, should not tell them
// their money is on its way — see refund_handlers.js.

// The Shopify template's .refund-amount-box, inlined. Email clients strip <style> unpredictably, and
// the rest of this file is inline-styled for the same reason.
function refundAmountBox({ amount, method }) {
  return `
    <table align="center" cellpadding="0" cellspacing="0" border="0" style="margin:20px auto; max-width:320px; width:100%;">
      <tr><td align="center" style="background:#000000; border-radius:6px; padding:18px 24px;">
        <p style="color:#aaaaaa; font-size:13px; margin:0 0 6px;">Refund amount</p>
        <div style="color:#fc7d27; font-size:28px; font-weight:600; line-height:1.2;">${esc(money(amount))}</div>
        ${method ? `<div style="color:#cccccc; font-size:12px; margin-top:6px;">${esc(method)}</div>` : ''}
      </td></tr>
    </table>`;
}

// The Shopify template's .timanti-info-box. Copy reproduced verbatim — these are the timelines the
// store already commits to in writing, and two different answers to "when will I see it" is worse
// than either answer on its own.
function refundTimelineBox() {
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0;">
      <tr><td style="background:#f7f7f7; border-radius:6px; padding:16px 20px; text-align:left;">
        <h4 style="font-family:'Helvetica Neue', Arial, sans-serif; font-size:14px; font-weight:600; color:#000000; margin:0 0 12px;">Refund Timeline</h4>
        <p style="font-size:14px; color:#000000; line-height:1.7;"><strong style="color:#000000; font-weight:600;">UPI / Net Banking:</strong> 3&ndash;5 business days</p>
        <p style="font-size:14px; color:#000000; line-height:1.7;"><strong style="color:#000000; font-weight:600;">Credit / Debit Card:</strong> 5&ndash;7 business days</p>
        <p style="font-size:14px; color:#000000; line-height:1.7;"><strong style="color:#000000; font-weight:600;">EMI / Wallet:</strong> 7&ndash;10 business days</p>
        <p style="margin-top:10px; font-size:13px; color:#666666; line-height:1.5;">Timelines depend on your bank. If you have questions, reply to this email or WhatsApp us.</p>
      </td></tr>
    </table>`;
}

// `items` (optional): [{ title, amount }] — which pieces this refund was for. Sent by the Partial
// refund action on an ORDER (src/modules/payments/partial_refund.js), where nothing was returned but
// the money is tied to specific pieces. Draft refunds pass none and print exactly as before.
// `reference` (optional): the gateway / UTR reference the customer can quote to their bank.
function buildDraftRefundHtml({
  draftRef, customerName, refundAmount, refundMode,
  amountPaid, amountRefunded, amountPending, isFullRefund,
  items = null, reference = '',
}) {
  const body = isFullRefund
    ? `Hi <strong>${esc(customerName || 'there')}</strong>, we&rsquo;ve returned your payment in full. Nothing further is due, and your order will not proceed.`
    : `Hi <strong>${esc(customerName || 'there')}</strong>, part of your payment has been returned. The rest of your order is unaffected and continues as planned.`;

  const rows = [
    { label: 'Amount paid',   value: money(amountPaid) },
    { label: 'Refunded',      value: money(amountRefunded), tone: 'refund' },
  ];
  // Only claim a balance when one is actually outstanding. Printing "Balance due INR 0" under a
  // refund reads as a demand, and on a full refund it is simply false — nothing is due.
  if (!isFullRefund && amountPending > 0) {
    rows.push({ label: 'Balance due', value: money(amountPending), total: true, tone: 'due' });
  }

  return head()
    + contentBlock({
        ref: draftRef,
        heading: 'Your refund is on its way',
        body,
        storeLinkHtml: storeLink('Visit our online store', SITE_URL),
      })
    + section(
        refundAmountBox({ amount: refundAmount, method: [refundMode, reference && `Ref ${reference}`].filter(Boolean).join(' · ') })
        + (items && items.length
          ? h3('Refund for') + summary(items.map(i => ({ label: i.title, value: money(i.amount), tone: 'refund' })))
          : '')
        + refundTimelineBox()
        + h3('Payment summary')
        + summary(rows)
      )
    + standardFooter()
    + foot();
}

// Monthly CAD-advance digest — INTERNAL, to accounts. Not a customer email: no store links, no
// buttons, no marketing footer. Its whole job is to tell accounts which advances have stopped being
// trade advances and which are about to.
//
// `crossed`  — completed 365 days in the month just ended. Treatment must change now.
// `upcoming` — complete 365 days in the next 30 days. Early warning.
// Rows: { serial_code, value, customer_name, source_order_name, issued_at, expires_at }.
function buildCadAdvanceDigestHtml({ monthLabel, expiring = [], writeOff = [] }) {
  const crossed = writeOff, upcoming = expiring;   // section bodies below read these names
  const total = (rows) => rows.reduce((s, r) => s + (parseFloat(r.value) || 0), 0);
  const date  = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

  const table = (rows) => `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:13px; color:#333333;">
      <tr style="color:#999999; font-size:12px;">
        <td style="padding:0 0 6px;">Reference</td>
        <td style="padding:0 0 6px;">Customer</td>
        <td style="padding:0 0 6px;">Taken</td>
        <td style="padding:0 0 6px;">1 year on</td>
        <td style="padding:0 0 6px; text-align:right;">Amount</td>
      </tr>
      ${rows.map(r => `
      <tr style="border-top:1px solid #f0f0f0;">
        <td style="padding:8px 0;">${esc(r.source_order_name || r.serial_code)}</td>
        <td style="padding:8px 0;">${esc(r.customer_name || '—')}</td>
        <td style="padding:8px 0;">${esc(date(r.issued_at))}</td>
        <td style="padding:8px 0;">${esc(date(r.expires_at))}</td>
        <td style="padding:8px 0; text-align:right;">${money(r.value)}</td>
      </tr>`).join('')}
    </table>`;

  const block = (title, rows, blurb) => section(
    h3(`${title} — ${rows.length} advance${rows.length === 1 ? '' : 's'}, ${money(total(rows))}`)
    + `<p style="font-size:13px; color:#777777; line-height:1.6; margin:0 0 14px;">${blurb}</p>`
    + (rows.length ? table(rows) : `<p style="font-size:13px; color:#999999; margin:0;">Nothing this month.</p>`)
  );

  return head()
    + contentBlock({
        ref: 'Accounts — internal',
        heading: `CAD advances — ${esc(monthLabel)}`,
        body: 'Design advances are held as trade advances until they are redeemed or their one-year validity runs out. These have reached, or are about to reach, that point.',
      })
    + block('Expiring this month', upcoming,
        'Still redeemable today, but their one-year window closes before the month is out. If a customer is expected back, this is the last window to tell the store.')
    + block('Expired — to write off', crossed,
        'One year has passed with nothing bought against these. They were never redeemed and never converted under Path B, and the system has already marked them expired so the counter cannot apply them. The reference column is the order number to write off against.')
    + foot();
}

// Customer-facing CAD advance reminder — the design-advance twin of the voucher expiry mail, sent
// 11 months after the money was taken. Deliberately warm and short: the customer is being told they
// have money on file and roughly a month to use it, not chased.
function buildCadAdvanceExpiryHtml({ advanceValue, expiryDate, originalOrder, customerName }) {
  return head()
    + contentBlock({
        ref: originalOrder ? `Design Advance — ${originalOrder}` : null,
        heading: 'Your design advance is still with us',
        body: `${customerName ? esc(customerName) + ', a' : 'A'} design advance of <strong>${money(advanceValue)}</strong> is held against your name and can be used towards any purchase until <strong>${esc(expiryDate)}</strong>.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
        timelineHtml: timeline('Mention this email in store and the amount will be adjusted against your purchase. Our consultants can also pick up the design where you left it.'),
      })
    + section(
        h3('Advance details')
        + summary([
            { label: 'Reference',      value: originalOrder || '—' },
            { label: 'Valid until',    value: expiryDate },
            { label: 'Amount on file', value: money(advanceValue), total: true },
          ])
      )
    + standardFooter()
    + foot();
}

// ═════════════════════════════════════════════════════════════════════════════
// LOYALTY
// ═════════════════════════════════════════════════════════════════════════════
// Top half kept to a heading, one sentence and one grey line; the standard footer does the rest.
// inStoreOnly: until the online cart benefit is live, both emails point to the store only.

function loyaltyHowTo(inStoreOnly) {
  return inStoreOnly
    ? 'Just let us know at our store when you buy.'
    : 'Online, log in and tap Apply in your cart. In store, just let us know.';
}

// "7% off the diamond value and 20% off making (up to ₹5,000 a purchase)" — the tier's two cuts.
function loyaltyBenefitText(pct, makingPct, makingCap) {
  const mk = Number(makingPct) > 0
    ? ` and ${esc(makingPct)}% off making${Number(makingCap) > 0 ? ` (up to ${money(makingCap)} a purchase)` : ''}`
    : '';
  return `${esc(pct)}% off the diamond value${mk}`;
}

function buildLoyaltyTierUpHtml({ firstName, tierName, pct, makingPct, makingCap, nextName, nextPct, nextMakingPct, nextMakingCap, nextGap, inStoreOnly = true }) {
  const next = nextName && nextGap > 0
    ? `<br>${money(nextGap)} more to ${esc(nextName)} (${loyaltyBenefitText(nextPct, nextMakingPct, nextMakingCap)}).`
    : '';
  return head()
    + contentBlock({
        heading: `Welcome to ${esc(tierName)}${firstName ? ', ' + esc(firstName) : ''}`,
        body: `You now get <strong>${loyaltyBenefitText(pct, makingPct, makingCap)}</strong> on every purchase.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        timelineHtml: timeline(`${loyaltyHowTo(inStoreOnly)}${next}`),
      })
    + standardFooter()
    + foot();
}

// Founder-approved copy, 30 Nov 2026. Sent from hello@timanti.in (integrations/email, the one sender).
function buildReferralRewardHtml({ firstName, pct, months, cap = 0, expiresAt = null }) {
  const until = expiresAt ? planDate(expiresAt) : `${esc(months)} months from today`;
  const upTo = Number(cap) > 0 ? `, up to ₹${Number(cap).toLocaleString('en-IN')}` : '';
  return head()
    + contentBlock({
        heading: `Thank you${firstName ? ', ' + esc(firstName) : ''}`,
        body: `Someone you referred has just made their first Timanti purchase. You have earned <strong>${esc(pct)}% off the diamond value</strong> of your next piece${upTo}.`,
        buttonsHtml: button('Visit our HSR Layout store', STORE_MAP_URL),
        storeLinkHtml: storeLink('or browse new arrivals', CATALOGUE_URL),
        timelineHtml: timeline(`Use it at our store by <strong>${esc(until)}</strong>, on one bill. It doesn't combine with other offers: we apply whichever saves you more. Each reward goes on a separate bill.`),
      })
    + standardFooter()
    + foot();
}

function buildLoyaltyOccasionHtml({ firstName, occasion, totalPct, bonusPct, monthEnd, inStoreOnly = true }) {
  const label = occasion === 'anniversary' ? 'anniversary' : 'birthday';
  return head()
    + contentBlock({
        heading: `Happy ${label} month${firstName ? ', ' + esc(firstName) : ''}`,
        body: `This month you get <strong>${esc(totalPct)}% off the diamond value</strong>, ${esc(bonusPct)}% more than usual, on top of your making discount.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
        timelineHtml: timeline(`Valid until ${esc(monthEnd)}. ${loyaltyHowTo(inStoreOnly)}`),
      })
    + standardFooter()
    + foot();
}

// ═════════════════════════════════════════════════════════════════════════════
// BUY PLAN — 4 to 6 monthly installments (src/modules/payments/buy-plan)
// ═════════════════════════════════════════════════════════════════════════════
// rows: [{ k, due (YYYY-MM-DD), amount, status: paid|due|overdue|missed|upcoming, estimate }] from
// schedule.planState(...).rows. n is the plan's number of installments.

const planDate = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`)
  .toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');

function planScheduleTable(rows) {
  const n = rows.length;
  const label = { paid: 'Paid', due: 'Due', overdue: 'Overdue', missed: 'Missed — added to the next', upcoming: 'Upcoming' };
  const colour = { paid: '#16a34a', due: '#111111', overdue: '#dc2626', missed: '#dc2626', upcoming: '#999999' };
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px; color:#333333;">
      ${rows.map(r => `
      <tr style="border-top:1px solid #f0f0f0;">
        <td style="padding:8px 0; color:#999999;">${r.k} of ${n}</td>
        <td style="padding:8px 0;">${esc(planDate(r.due))}</td>
        <td style="padding:8px 0; text-align:right;">${r.status === 'missed' ? '—' : money(r.amount) + (r.estimate ? '*' : '')}</td>
        <td style="padding:8px 0 8px 12px; text-align:right; color:${colour[r.status] || '#333333'};">${label[r.status] || ''}</td>
      </tr>`).join('')}
    </table>${rows.some(r => r.estimate && r.status !== 'paid')
      ? `<p style="font-size:12px; color:#999999; margin:8px 0 0;">* At today's gold rate. Your last installment is set 3 days before it is due, at that day's rate.</p>` : ''}`;
}

// The plan's terms, as bullets under "Terms of your plan" (founder, 2026-11-04).
const PLAN_PAYING = [
  'You can pay any amount from ₹1,000 at any time.',
  'Paying more makes the installments after it smaller; paying less makes them larger.',
  'A missed installment is added to the next one.',
];
const PLAN_CLOSING = [
  'If no payment is made for 60 days, the plan closes.',
  'If the plan is not paid off 30 days after the last installment, it closes.',
  'When a plan closes, everything you have paid comes back to you as a voucher valid for a year.',
];
const termsList = (items, title = 'Terms of your plan') => `<p style="margin:0 0 6px; font-weight:bold; color:#666666;">${title}</p>`
  + `<ul style="margin:0; padding-left:18px; text-align:left;">${items.map(t => `<li style="margin:0 0 4px;">${t}</li>`).join('')}</ul>`;
const rulesFor = (mode) => termsList(mode === 'equal'
  ? ['Your installments are at the price on the day the plan started.',
     'Your last installment is worked out 3 days before it is due, at that day\'s gold rate, so it may be a little more or less.',
     ...PLAN_PAYING, ...PLAN_CLOSING]
  : ['Your gold rate was locked when you paid the gold value and will not change.',
     'You can change the size or gold colour and keep your gold rate: the price then moves with the weight of gold. Changing to a different piece ends the lock.', ...PLAN_PAYING, ...PLAN_CLOSING]);

function planBody({ heading, ref, body, payUrl, amount, customPayUrl, rows, paid, balance, timelineText, mode }) {
  return head()
    + contentBlock({
        ref, heading, body,
        buttonsHtml: payUrl ? button(`Pay ${money(amount)}`, payUrl) : '',
        storeLinkHtml: customPayUrl ? storeLink('Pay a different amount', customPayUrl) : '',
        timelineHtml: timeline(timelineText || rulesFor(mode)),
      })
    + section(
        h3('Your plan')
        + planScheduleTable(rows)
        + summary([
            { label: 'Paid so far', value: money(paid) },
            { label: 'Balance', value: money(balance), total: true },
          ])
      )
    + standardFooter()
    + foot();
}

function buildBuyPlanStartedHtml({ customerName, draftName, total, rows, paid, balance, customPayUrl, mode, goldValue, finalDate }) {
  const who = customerName ? esc(customerName) + ', your' : 'Your';
  const n = rows.length;
  const body = mode === 'equal'
    ? `${who} piece is reserved for you. You pay in ${n} monthly installments at today's price of <strong>${money(total)}</strong>. Your last installment, due on <strong>${esc(planDate(finalDate))}</strong>, is worked out 3 days before at that day's gold rate. We will email you a payment link a few days before each one is due.`
    : `${who} gold value payment of <strong>${money(goldValue)}</strong> has locked today's gold rate. Your price is <strong>${money(total)}</strong> and will not change; the rest, including GST, is spread over ${n - 1} monthly installments. We will email you a payment link a few days before each one is due.`;
  return planBody({ ref: `Buy Plan — ${draftName}`, heading: 'Your buy plan has started', body, rows, paid, balance, customPayUrl, mode });
}

// Before a gold-value-first plan starts: the link for the gold value, which locks the rate.
function buildBuyPlanGoldLinkHtml({ customerName, draftName, total, goldValue, amount, payUrl }) {
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: "Lock today's gold rate",
        body: `${customerName ? esc(customerName) + ', to' : 'To'} start your buy plan at today's price of <strong>${money(total)}</strong>, the first payment is the gold value of your piece, <strong>${money(goldValue)}</strong> (before GST). Once it is paid, your gold rate is locked and the rest, including the GST, is spread over the following months.`,
        buttonsHtml: button(`Pay ${money(amount)}`, payUrl),
      })
    + standardFooter()
    + foot();
}

// Equal plan, 3 days before the last installment: the repriced, now final, price and its link.
function buildBuyPlanFinalPriceHtml({ customerName, draftName, startTotal, finalTotal, k, dueDate, amount, payUrl, customPayUrl, rows, paid, balance, credit }) {
  const who = customerName ? esc(customerName) + ', at' : 'At';
  const tail = credit > 0
    ? ` You have paid <strong>${money(credit)}</strong> more than this. Our store team will contact you to settle the difference.`
    : balance > 0 ? ` You have paid <strong>${money(paid)}</strong>, so your last installment ${k ? `(${k} of ${rows.length}) ` : ''}is <strong>${money(balance)}</strong>, due on <strong>${esc(planDate(dueDate))}</strong>.`
    : ' You have paid it in full. Thank you!';
  return planBody({
    ref: `Buy Plan — ${draftName}`,
    heading: `Your final price: ${money(finalTotal)}`,
    body: `${who} today's gold rate your piece is <strong>${money(finalTotal)}</strong> (it was ${money(startTotal)} when your plan started).${tail}`,
    payUrl, amount, customPayUrl, rows, paid, balance,
    timelineText: termsList(['Your price is now final and will not change again.', ...PLAN_PAYING, ...PLAN_CLOSING]),
  });
}

// Internal: an equal plan whose final price came out below what the customer has already paid.
function buildBuyPlanFinalCreditHtml({ draftName, adminUrl, customerName, phone, startTotal, finalTotal, credit, why = 'final' }) {
  const cause = why === 'change'
    ? 'The customer changed to a piece priced below what they have already paid.'
    : 'Gold fell before the last installment of this buy plan, so the final price is below what the customer has paid.';
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `${esc(draftName)}: customer has paid ${money(credit)} more than the price`,
        body: `${cause} Nothing has been issued and the customer has not been sent a voucher. Talk to them first: suggest a piece worth at least what they have paid, or a second piece (add it to the draft, then press Change product). If they want the difference back instead, open Buy plan on the draft and press Issue voucher.`,
        buttonsHtml: button('Open the draft', adminUrl),
      })
    + section(summary([
        { label: 'Customer', value: `${customerName || '—'} ${phone || ''}` },
        { label: why === 'change' ? 'Previous price' : 'Price at start', value: money(startTotal) },
        { label: why === 'change' ? 'New price' : 'Final price', value: money(finalTotal) },
        { label: 'Overpaid', value: money(credit), total: true },
      ]))
    + foot();
}

function buildBuyPlanDueHtml({ customerName, draftName, k, dueDate, amount, payUrl, customPayUrl, rows, paid, balance, overdue = false, mode }) {
  const who = customerName ? `${esc(customerName)}, installment` : 'Installment';
  return planBody({
    ref: `Buy Plan — ${draftName}`,
    heading: overdue ? `Installment ${k} is overdue` : `Installment ${k} is due on ${esc(planDate(dueDate))}`,
    body: overdue
      ? `${who} ${k} of your buy plan was due on <strong>${esc(planDate(dueDate))}</strong>. Your piece is still reserved${mode === 'equal' ? '' : ' at the price you locked in'}. Please pay <strong>${money(amount)}</strong>, or any amount from ₹1,000, when you can.`
      : `${who} ${k} of ${rows.length} on your buy plan is <strong>${money(amount)}</strong>, due on <strong>${esc(planDate(dueDate))}</strong>.`,
    payUrl, amount, customPayUrl, rows, paid, balance, mode,
  });
}

function buildBuyPlanReceivedHtml({ customerName, draftName, amount, nextK, nextDue, nextAmount, customPayUrl, rows, paid, balance, mode, finalDate, awaitingFinal = false }) {
  const n = rows.length;
  const nextLine = awaitingFinal && nextK === n
    ? ` Your last installment is worked out 3 days before <strong>${esc(planDate(finalDate))}</strong> at that day's gold rate, and we will send you the amount and a link then.`
    : nextK
    ? ` Your next installment, <strong>${money(nextAmount)}</strong>, is due on <strong>${esc(planDate(nextDue))}</strong>. We will send you a link a few days before.`
    : awaitingFinal
    ? ` You have paid the plan at the starting price. Your final price is worked out 3 days before <strong>${esc(planDate(finalDate))}</strong> at that day's gold rate, and we will let you know of any difference.`
    : '';
  return planBody({
    ref: `Buy Plan — ${draftName}`,
    heading: 'Payment received, thank you',
    body: `${customerName ? esc(customerName) + ', we' : 'We'} have received your payment${amount ? ` of <strong>${money(amount)}</strong>` : ''}.${nextLine}`,
    customPayUrl, rows, paid, balance, mode,
  });
}

function buildBuyPlanCompletedHtml({ customerName, draftName, total }) {
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: 'Your buy plan is complete',
        body: `${customerName ? esc(customerName) + ', you' : 'You'} have paid the full <strong>${money(total)}</strong>. Your piece is ready for you. Our store team will be in touch to arrange collection or delivery, and your tax invoice follows.`,
        storeLinkHtml: storeLink('Visit our HSR Layout store', STORE_MAP_URL),
      })
    + standardFooter()
    + foot();
}

// Customer: the plan will close soon for lack of payment.
function buildBuyPlanClosingSoonHtml({ customerName, draftName, closeOn, amount, payUrl, customPayUrl, rows, paid, balance, mode, lastInstallment = false }) {
  const who = customerName ? esc(customerName) + ', we' : 'We';
  const body = lastInstallment
    ? `${who} have not yet received the rest of your buy plan, <strong>${money(balance)}</strong>. If it is not paid by <strong>${esc(planDate(closeOn))}</strong>, the plan will close and the <strong>${money(paid)}</strong> you have paid will come back to you as a voucher valid for a year.`
    : `${who} have not received a payment on your buy plan for a while. If no payment is made by <strong>${esc(planDate(closeOn))}</strong>, the plan will close and the <strong>${money(paid)}</strong> you have paid will come back to you as a voucher valid for a year. Any payment from ₹1,000 keeps your plan going.`;
  return planBody({ ref: `Buy Plan — ${draftName}`, heading: `Your buy plan closes on ${esc(planDate(closeOn))}`, body, payUrl, amount, customPayUrl, rows, paid, balance, mode });
}

// Customer: the plan closed; what they paid is a voucher.
function buildBuyPlanForfeitedHtml({ customerName, draftName, paid, voucherCode, validUntil }) {
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: 'Your buy plan has closed',
        body: `${customerName ? esc(customerName) + ', your' : 'Your'} buy plan has closed because it was not paid as agreed. Everything you paid, <strong>${money(paid)}</strong>, is now a Timanti voucher: <strong>${esc(voucherCode)}</strong>, valid until <strong>${esc(planDate(validUntil))}</strong>. Use it in one purchase worth ${money(paid)} or more, in store or online.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
      })
    + standardFooter()
    + foot();
}

// Internal: a plan closed for non-payment. The voucher is issued by staff (Buy plan → Issue voucher).
function buildBuyPlanForfeitedStaffHtml({ draftName, adminUrl, customerName, phone, owed, total, reason }) {
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `Buy plan ${esc(draftName)} closed: ${esc(reason)}`,
        body: owed > 0
          ? `The plan closed and its price lock is off. Nothing has been sent to the customer yet. Check that the ${money(owed)} paid on it really reached Timanti, then open Buy plan on the draft and press Issue voucher: the customer is emailed the voucher (one year, one purchase of at least its value). Only then delete the draft. Do not complete it.`
          : 'The plan closed and its price lock is off. Nothing was paid on it, so there is no voucher. Delete the draft.',
        buttonsHtml: button('Open the draft', adminUrl),
      })
    + section(summary([
        { label: 'Customer', value: `${customerName || '—'} ${phone || ''}` },
        { label: 'Plan price', value: money(total) },
        { label: 'To put on the voucher', value: money(owed), total: true },
      ]))
    + foot();
}

// Customer: staff issued a voucher for what was paid beyond the price of the piece.
function buildBuyPlanCreditVoucherHtml({ customerName, draftName, amount, voucherCode, validUntil }) {
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: 'Your voucher',
        body: `${customerName ? esc(customerName) + ', you' : 'You'} paid <strong>${money(amount)}</strong> more than the price of your piece. As agreed with our store, that amount is now a Timanti voucher: <strong>${esc(voucherCode)}</strong>, valid until <strong>${esc(planDate(validUntil))}</strong>. Use it in one purchase worth ${money(amount)} or more, in store or online. Your piece is fully paid.`,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
      })
    + standardFooter()
    + foot();
}

// Customer: money paid over the price is going back to the card / UPI they paid with (buy-plan/refund.js).
function buildBuyPlanRefundHtml({ customerName, draftName, amount, short }) {
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: 'Your refund is on its way',
        body: `${customerName ? esc(customerName) + ', you' : 'You'} paid more than the price of your piece. As agreed with our store, <strong>${money(amount)}</strong> is being refunded to the card or UPI account you paid with. Banks usually take 5 to 7 working days to show it.`
          + (short > 0 ? ` The remaining <strong>${money(short)}</strong> was paid at the store; our team will settle it with you.` : ' Your piece is fully paid.'),
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
      })
    + standardFooter()
    + foot();
}

// Customer: the plan was cancelled at their request. voucherCode is absent when nothing was paid.
function buildBuyPlanCancelledHtml({ customerName, draftName, paid, voucherCode, validUntil }) {
  const who = customerName ? esc(customerName) + ', your' : 'Your';
  const body = voucherCode
    ? `${who} buy plan has been cancelled, as you asked. Everything you paid, <strong>${money(paid)}</strong>, is now a Timanti voucher: <strong>${esc(voucherCode)}</strong>, valid until <strong>${esc(planDate(validUntil))}</strong>. Use it in one purchase worth ${money(paid)} or more, in store or online.`
    : `${who} buy plan has been cancelled, as you asked. No payment was made on it, so nothing more is needed from you.`;
  return head()
    + contentBlock({
        ref: `Buy Plan — ${draftName}`,
        heading: 'Your buy plan has been cancelled',
        body,
        buttonsHtml: button('Browse New Arrivals', CATALOGUE_URL),
        storeLinkHtml: storeLink('or visit our HSR Layout store', STORE_MAP_URL),
      })
    + standardFooter()
    + foot();
}

// Internal: staff cancelled a plan. kind: 'opted_out' (voucher for what was paid) or 'mistake' (none).
function buildBuyPlanCancelledStaffHtml({ draftName, adminUrl, customerName, phone, paid, total, kind, reason, by, voucherCode, validUntil, voucherError }) {
  const body = kind === 'mistake'
    ? `The plan was cancelled as a demo or staff mistake. No voucher was made and the customer was not emailed. The draft is a normal draft again${paid > 0 ? `, still showing the ${money(paid)} recorded on it` : ''}: delete it, or start a new plan on it.`
    : voucherError
    ? `The customer opted out, but the voucher could NOT be created (${esc(voucherError)}). Create a voucher for ${money(paid)} for the customer by hand, valid one year. Then delete the draft. Do not complete it.`
    : voucherCode
    ? `The customer opted out and has been sent voucher <strong>${esc(voucherCode)}</strong> for everything paid, valid until ${esc(planDate(validUntil))}. The draft's payments now live in that voucher: delete the draft. Do not complete it.`
    : 'The customer opted out. Nothing was paid on the plan, so there is no voucher. Delete the draft.';
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `Buy plan ${esc(draftName)} cancelled: ${esc(reason)}`,
        body,
        buttonsHtml: adminUrl ? button('Open the draft', adminUrl) : '',
      })
    + section(summary([
        { label: 'Customer', value: `${customerName || '—'} ${phone || ''}` },
        { label: 'Cancelled by', value: by || '—' },
        { label: 'Plan price', value: money(total) },
        { label: kind === 'mistake' ? 'Recorded (no voucher)' : 'Paid (voucher value)', value: money(paid), total: true },
      ]))
    + foot();
}

// Customer: the piece on the plan was changed.
function buildBuyPlanChangedHtml({ customerName, draftName, oldTotal, newTotal, lostLock, rateKept, credit, customPayUrl, rows, paid, balance }) {
  const who = customerName ? esc(customerName) + ', your' : 'Your';
  const lock = lostLock ? ' Because the piece changed, the gold rate is no longer locked: your last installment is worked out 3 days before it is due, at that day\'s gold rate.'
    : rateKept ? ' Your gold rate per gram stays locked at the rate from the day your plan started. Only the weight of gold has changed, so the price has moved with it.' : '';
  const tail = credit > 0
    ? ` You have already paid the full price, and <strong>${money(credit)}</strong> more. Our store team will be in touch about it.`
    : ` Everything you have paid counts towards it, and the balance of <strong>${money(balance)}</strong> is spread over the installments left.`;
  return planBody({
    ref: `Buy Plan — ${draftName}`,
    heading: 'Your buy plan has been updated',
    body: `${who} buy plan is now for ${rateKept ? 'the new size or gold colour' : 'a different piece'}, at <strong>${money(newTotal)}</strong> (it was ${money(oldTotal)}).${tail}${lock}`,
    customPayUrl: balance > 0 ? customPayUrl : null, rows, paid, balance, mode: lostLock ? 'equal' : undefined,
  });
}

// Internal: a plan draft's pieces were edited without "Change product".
function buildBuyPlanLinesChangedHtml({ draftName, adminUrl, customerName }) {
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `${esc(draftName)}: the pieces on a buy-plan draft were changed`,
        body: `Someone edited the pieces on ${esc(customerName || 'a customer')}'s buy-plan draft without using <strong>Change product</strong>. The plan still holds the old pieces and price, and a deleted draft would be restored with the old pieces. If the change is meant, open the draft → More actions → Buy plan → Change product. If not, put the original pieces back.`,
        buttonsHtml: button('Open the draft', adminUrl),
      })
    + foot();
}

// Internal: a piece on a locked buy-plan draft was found at a price other than the plan's (removed and
// re-added from the catalog, typically) and the plan's line was put back. lines: [{ title, from, to }]
function buildBuyPlanPricePutBackHtml({ draftName, adminUrl, customerName, lines, error }) {
  const list = (lines || []).map(l => `<li>${esc(l.title)}: ${money(l.from)} on the draft, the plan's price is ${money(l.to)}</li>`).join('');
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: error ? `${esc(draftName)}: a buy-plan piece is at the wrong price` : `${esc(draftName)}: the plan price was put back`,
        body: `A piece on ${esc(customerName || 'a customer')}'s buy-plan draft was at a price other than the plan's, usually because it was removed and added back from the catalog:<ul>${list}</ul>`
          + (error
            ? `Putting the plan's line back failed (${esc(error)}). Open the draft and set the line back to the plan's price by hand.`
            : 'The plan\'s line (price and breakup) has been put back and the totals recomputed. To change the pieces on a plan, use More actions → Buy plan → Change product.'),
        buttonsHtml: button('Open the draft', adminUrl),
      })
    + foot();
}

// Internal, one mail a day to the store. rows: [{ draftName, adminUrl, customerName, phone, k, n, due,
// amount, overdue, note, waUrl }]
function buildBuyPlanStaffDigestHtml({ dateLabel, rows }) {
  const block = (title, list, blurb) => section(
    h3(`${title} — ${list.length}`)
    + `<p style="font-size:13px; color:#777777; line-height:1.6; margin:0 0 14px;">${blurb}</p>`
    + (list.length ? `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:13px; color:#333333;">
      <tr style="color:#999999; font-size:12px;">
        <td style="padding:0 0 6px;">Draft</td><td style="padding:0 0 6px;">Customer</td>
        <td style="padding:0 0 6px;">Inst.</td><td style="padding:0 0 6px;">Due</td>
        <td style="padding:0 0 6px; text-align:right;">Amount</td><td style="padding:0 0 6px; text-align:right;">Follow up</td>
      </tr>
      ${list.map(r => `
      <tr style="border-top:1px solid #f0f0f0;">
        <td style="padding:8px 0;"><a href="${r.adminUrl}" style="color:#fc7d27;">${esc(r.draftName)}</a></td>
        <td style="padding:8px 0;">${esc(r.customerName || '—')}<br><span style="color:#999999;">${esc(r.phone || '')}</span></td>
        <td style="padding:8px 0;">${r.k} of ${r.n || 6}</td>
        <td style="padding:8px 0;">${esc(planDate(r.due))}</td>
        <td style="padding:8px 0; text-align:right;">${money(r.amount)}${r.note ? `<br><span style="color:#dc2626;">${esc(r.note)}</span>` : ''}</td>
        <td style="padding:8px 0; text-align:right;">${r.waUrl ? `<a href="${r.waUrl}" style="color:#16a34a;">WhatsApp</a>` : ''}</td>
      </tr>`).join('')}
    </table>` : `<p style="font-size:13px; color:#999999; margin:0;">None today.</p>`)
  );
  const ready = rows.filter(r => r.ready);
  const overdue = rows.filter(r => r.overdue && !r.ready);
  const soon = rows.filter(r => !r.overdue && !r.ready);
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `Buy plan follow-ups — ${esc(dateLabel)}`,
        body: 'Customers on a buy plan with an installment due in the next 3 days, overdue, or close to being closed for non-payment. Each has been emailed. The WhatsApp link opens a ready-written message to send from the store phone.',
      })
    + block('Overdue', overdue, 'Past the due date and not yet paid. A plan with no payment for 60 days, or unpaid 30 days after its last installment, closes and the customer gets a voucher. Call the customer.')
    + block('Due in the next 3 days', soon, 'The customer has their reminder and link. A short WhatsApp nudge helps.')
    + (ready.length ? block('Ready to convert', ready, 'Fully paid. Check the piece is ready, then convert the draft to an order; the customer gets their "plan complete" email after that.') : '')
    + foot();
}

// Internal: a plan draft was converted to an order (in Shopify) while money was still owed on it.
function buildBuyPlanConvertedOwingHtml({ draftName, adminUrl, customerName, phone, owed, total }) {
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `Buy plan ${esc(draftName)} was converted with ${money(owed)} still owed`,
        body: `The draft was turned into an order before the plan was fully paid. The plan has ended, the customer has NOT been told it is complete, and no more reminders go out. Collect the ${money(owed)} against the order, and check how it was converted: plan drafts should only be converted once fully paid.`,
        buttonsHtml: adminUrl ? button('Open the draft', adminUrl) : '',
      })
    + section(summary([
        { label: 'Customer', value: `${customerName || '—'} ${phone || ''}` },
        { label: 'Plan price', value: money(total) },
        { label: 'Still owed', value: money(owed), total: true },
      ]))
    + foot();
}

// Internal: a buy-plan draft was deleted in Shopify and has been rebuilt from its snapshot.
function buildBuyPlanRestoredHtml({ oldName, newName, adminUrl, customerName, total, paid, balance }) {
  return head()
    + contentBlock({
        ref: 'Store — internal',
        heading: `Buy plan draft ${esc(oldName)} was deleted and restored as ${esc(newName)}`,
        body: 'A draft on an active buy plan was deleted. The middleware rebuilt it at the plan\'s prices with its payments, and the plan now follows the new draft. If the deletion was intentional, open Buy plan on the restored draft and press Cancel plan first; the draft of a cancelled plan can then be deleted for good.',
        buttonsHtml: button('Open the restored draft', adminUrl),
      })
    + section(summary([
        { label: 'Customer', value: customerName || '—' },
        { label: 'Plan total', value: money(total) },
        { label: 'Paid so far', value: money(paid) },
        { label: 'Balance', value: money(balance), total: true },
      ]))
    + foot();
}


// ── Savings plan (src/modules/payments/savings-plan/notify.js) ──────────────────────────────────
// rows: savings rules savingsState(...).rows — { k, due, amount, status: paid|overdue|due|upcoming, late }.

function savingsScheduleTable(rows) {
  const n = rows.length;
  const label = { paid: 'Paid', due: 'Due today', overdue: 'Overdue', upcoming: 'Upcoming' };
  const colour = { paid: '#16a34a', due: '#111111', overdue: '#dc2626', upcoming: '#999999' };
  return `
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px; color:#333333;">
      ${rows.map(r => `
      <tr style="border-top:1px solid #f0f0f0;">
        <td style="padding:8px 0; color:#999999;">${r.k} of ${n}</td>
        <td style="padding:8px 0;">${esc(planDate(r.due))}</td>
        <td style="padding:8px 0; text-align:right;">${money(r.amount)}</td>
        <td style="padding:8px 0 8px 12px; text-align:right; color:${colour[r.status] || '#333333'};">${label[r.status] || ''}${r.status === 'paid' && r.late ? ' (late)' : ''}</td>
      </tr>`).join('')}
    </table>`;
}

// Customer: every savings-plan email. terms: bullet strings (shown in the grey box), or omitted.
function buildSavingsPlanHtml({ draftName, heading, body, payUrl, amount, rows, paid, terms, termsTitle, whatsappUrl, whatsappLabel }) {
  return head()
    + contentBlock({
        ref: `Savings Plan — ${draftName}`, heading, body,
        buttonsHtml: payUrl ? button(`Pay ${money(amount)}`, payUrl) : '',
        storeLinkHtml: whatsappUrl ? storeLink(whatsappLabel || 'Message us on WhatsApp', whatsappUrl) : '',
        timelineHtml: terms && terms.length ? timeline(termsList(terms, termsTitle)) : '',
      })
    + (rows && rows.length ? section(h3('Your plan') + savingsScheduleTable(rows)
        + summary([{ label: 'Saved so far', value: money(paid), total: true }])) : '')
    + standardFooter()
    + foot();
}

// Internal (store): one savings-plan item that needs a person. facts: [{ label, value }].
function buildSavingsPlanStaffHtml({ heading, body, adminUrl, facts }) {
  return head()
    + contentBlock({ ref: 'Store — internal', heading, body, buttonsHtml: adminUrl ? button('Open the draft', adminUrl) : '' })
    + (facts && facts.length ? section(summary(facts.map(f => ({ label: f.label, value: f.value })))) : '')
    + foot();
}

// Internal: the daily savings-plan follow-ups. rows: [{ draftName, adminUrl, customerName, phone, note, waUrl }].
function buildSavingsPlanDigestHtml({ dateLabel, rows }) {
  const items = rows.map(r => `
      <tr style="border-top:1px solid #f0f0f0;">
        <td style="padding:10px 0; font-size:14px; color:#333333; text-align:left;">
          <a href="${r.adminUrl}" target="_blank" style="color:#111111; font-weight:600;">${esc(r.draftName)}</a>
          · ${esc(r.customerName || '')} ${esc(r.phone || '')}<br>
          <span style="color:#555555;">${esc(r.note)}</span>
          ${r.waUrl ? `<br><a href="${r.waUrl}" target="_blank" style="color:#fc7d27;">Send on WhatsApp</a>` : ''}
        </td>
      </tr>`).join('');
  return head()
    + contentBlock({ ref: 'Store — internal', heading: `Savings plans: ${rows.length} to follow up`, body: esc(dateLabel) })
    + section(`<table width="100%" cellpadding="0" cellspacing="0" border="0">${items}</table>`)
    + foot();
}

module.exports = {
  buildSavingsPlanHtml,
  buildSavingsPlanStaffHtml,
  buildSavingsPlanDigestHtml,
  buildLoyaltyTierUpHtml,
  buildReferralRewardHtml,
  buildBuyPlanStartedHtml,
  buildBuyPlanGoldLinkHtml,
  buildBuyPlanFinalPriceHtml,
  buildBuyPlanFinalCreditHtml,
  planDate,
  buildBuyPlanDueHtml,
  buildBuyPlanReceivedHtml,
  buildBuyPlanCompletedHtml,
  buildBuyPlanStaffDigestHtml,
  buildBuyPlanRestoredHtml,
  buildBuyPlanClosingSoonHtml,
  buildBuyPlanForfeitedHtml,
  buildBuyPlanForfeitedStaffHtml,
  buildBuyPlanCreditVoucherHtml,
  buildBuyPlanRefundHtml,
  buildBuyPlanConvertedOwingHtml,
  buildBuyPlanCancelledHtml,
  buildBuyPlanCancelledStaffHtml,
  buildBuyPlanChangedHtml,
  buildBuyPlanLinesChangedHtml,
  buildBuyPlanPricePutBackHtml,
  buildLoyaltyOccasionHtml,
  buildCadAdvanceDigestHtml,
  buildCadAdvanceExpiryHtml,
  buildRepairReceivedHtml,
  buildRepairEstimateV2Html,
  buildRepairConfirmedHtml,
  buildRepairReadyFinalHtml,
  buildVoucherV2Html,
  buildVoucherExpiryHtml,
  buildExchangeNoteV2Html,
  buildRefundConfirmationHtml,
  buildDraftRefundHtml,
  // exposed for reuse / testing
  standardFooter, itemRow, summary, section, h3, termsSection, REPAIR_TURNAROUND
};
