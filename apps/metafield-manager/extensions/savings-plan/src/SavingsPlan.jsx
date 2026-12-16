import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Savings plan — 6 or 10 fixed monthly instalments, paid out as a Savings Scheme Voucher (HQ, Nov 2026).
//
// Before a plan exists: the draft must hold only the custom item "Savings Plan", priced at instalment ×
// months (₹2,000 × 10 = ₹20,000), and the customer. Staff pick 6 or 10 months, see the schedule and the
// voucher at the end, add a nominee, and start the plan on a deliberate click.
//
// Once started: where the plan stands (paid, late payments, what is due, the date it closes if unpaid —
// two instalments in a row late, each more than 7 days after its due date),
// a payment link for what is due, and — when the plan can end — the voucher buttons:
//   Issue the voucher            every instalment paid and the maturity date reached (the full bonus)
//   Redeem early                 10-month plan, month 6 with 5 paid (25%) or month 8 with 7 paid (50%),
//                                when the customer asks (the WhatsApp link in their emails)
//   Customer stops the plan      the money paid, no bonus (shown only before an early-redemption step;
//                                on a plan paid ahead, it is the voucher now, without the bonus)
//   Issue the voucher            a plan the system closed (two late in a row): the money
//                                paid plus any early-redemption bonus it had already reached
// Payments taken in store are recorded here (Record payment), with the day the money came in; the
// Jewellery Workspace panel shows the 10 rows read-only. The start date may be in the past (up to 12
// months) for a customer who started on paper. Run check now does on this plan what the 6-hourly
// check does (reminders, the late count, closing a plan after two late instalments in a row).
// After the voucher is issued: its balance and every purchase it was used on.
//
// All maths lives in the middleware (src/modules/payments/savings-plan/rules.js); this only displays.

const MIDDLEWARE_BASE_URL = "https://timanti-middleware.fly.dev";

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const fmtDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
};
const val = (e) => e?.currentTarget?.value ?? e?.target?.value ?? "";
const MODE_NAMES = { cash: "Cash", card: "Card", upi: "UPI", "bank transfer": "Bank transfer" };
const CHANNEL = { store: "in store", online: "online" };
const checked = (e) => Boolean(e?.currentTarget?.checked ?? e?.target?.checked);

const STATUS = {
  paid: { tone: "success", label: "Paid" },
  due: { tone: "info", label: "Due today" },
  overdue: { tone: "critical", label: "Overdue" },
  upcoming: { tone: "neutral", label: "Upcoming" },
};
const PLAN_STATUS = {
  active: "In progress", completed: "Completed: voucher issued", terminated: "Closed",
  redeemed: "Voucher used up", cancelled: "Cancelled",
};
const END_NOTE = {
  full: "The full bonus. The voucher is the money paid plus the bonus, and can be spent over several purchases.",
  early: "The early-redemption bonus for the step the plan has reached. Only when the customer has asked to redeem now. The voucher is for one purchase only.",
  stopped: "The customer is giving up the plan. The voucher is the money paid, with no bonus, for one purchase only. This cannot be undone.",
  terminated: "The plan closed for non-payment. The voucher is the money paid, plus the early-redemption bonus the plan had already reached, if any. It is for one purchase only.",
};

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
const post = (path, payload) => middleware(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
});

function Schedule({ rows }) {
  const n = rows.length;
  return (
    <s-stack direction="block" gap="small-200">
      {rows.map((r) => (
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-text type="strong">{r.k} of {n}</s-text>
          <s-text>{fmtDate(r.due)}</s-text>
          <s-text>{inr(r.amount)}{r.status === "paid" && r.paidOn ? ` paid ${fmtDate(r.paidOn)}` : ""}</s-text>
          {STATUS[r.status] ? <s-badge tone={r.status === "paid" && r.late ? "warning" : STATUS[r.status].tone}>
            {r.status === "paid" && r.late ? "Paid late" : STATUS[r.status].label}</s-badge> : null}
        </s-stack>
      ))}
    </s-stack>
  );
}

function SavingsPlan() {
  const draftId = String(shopify.data?.selected?.[0]?.id || "").replace(/\D/g, "");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [months, setMonths] = useState(10);
  const [nominee, setNominee] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [how, setHow] = useState(null);
  const [checkedPayments, setCheckedPayments] = useState(false);
  const [cancelAgreed, setCancelAgreed] = useState(false);
  const [startDate, setStartDate] = useState("");
  const [payAmount, setPayAmount] = useState("");
  const [payMode, setPayMode] = useState("cash");
  const [payDate, setPayDate] = useState("");

  async function load(startOn = startDate) {
    setLoading(true);
    setError("");
    try { setData(await middleware(`/api/savings-plan/draft/${draftId}${startOn ? `?start=${startOn}` : ""}`)); }
    catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function run(fn) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  const start = () => run(async () => {
    const body = await post("/api/savings-plan/start", { draftId, months, nominee, startDate: startDate || undefined });
    setData(body);
    setAgreed(false);
    setNotice(body.backdated
      ? `Savings plan started from ${fmtDate(body.plan.startDate)}. The customer has been emailed the terms. Record the payments already made now, each with the date it came in: the reminder check leaves this plan alone for 24 hours.`
      : body.firstLink
        ? "Savings plan started. The customer has been emailed the terms and a link for the first instalment (by SMS too). If they pay at the counter instead, record it below."
        : "Savings plan started. The customer has been emailed the terms.");
  });

  const sendLink = () => run(async () => {
    const body = await post("/api/savings-plan/send-link", { draftId });
    setNotice(body.reused
      ? `The customer's open payment link for ${inr(body.amount)} has been sent to ${body.phone} again, by SMS and email. It is the same link as before.`
      : `A payment link for ${inr(body.amount)} is on its way to ${body.phone} by SMS and email.`);
  });

  const recordPayment = () => run(async () => {
    const body = await post("/api/savings-plan/record-payment", { draftId, amount: payAmount, mode: payMode, date: payDate || undefined });
    setData(body);
    setNotice(`${inr(Number(String(payAmount).replace(/[^\d]/g, "")))} by ${MODE_NAMES[payMode] || payMode}, dated ${fmtDate(payDate || body.today)}, recorded. The customer's thank-you email follows with the next reminder check.`);
    setPayAmount("");
    setPayDate("");
  });

  const checkNow = () => run(async () => {
    const body = await post("/api/savings-plan/check-now", { draftId });
    setData(body);
    const sent = body.check?.sent || [];
    setNotice(`Check run. ${body.check?.action ? `${body.check.action}. ` : ""}${sent.length ? `Sent: ${sent.join(", ")}.` : "Nothing was due to be sent."}`);
  });

  const issue = () => run(async () => {
    const body = await post("/api/savings-plan/issue-voucher", { draftId, how, confirm: true });
    setHow(null);
    setCheckedPayments(false);
    setNotice(`Savings Scheme Voucher ${body.voucher.code} for ${inr(body.voucher.value)}${body.voucher.bonus > 0 ? ` (${inr(body.voucher.paid)} saved + ${inr(body.voucher.bonus)} bonus)` : ""} issued and emailed to the customer, valid until ${fmtDate(body.voucher.validUntil)}. Keep this draft: do not delete it or complete it.`);
    await load();
  });

  const cancel = () => run(async () => {
    await post("/api/savings-plan/cancel", { draftId, confirm: true });
    setCancelAgreed(false);
    setNotice("Plan cancelled. Nothing was paid, no voucher was made, and the customer was not emailed. Delete this draft.");
    await load();
  });

  const plan = data?.plan;
  const option = !plan ? data?.options?.[months] : null;
  const heading = `Savings plan${data?.draft ? ` — ${data.draft}` : ""}`;
  const actions = data?.actions || [];
  const chosen = actions.find((a) => a.how === how);
  const preview = option ? option.dates.map((due, i) => ({ k: i + 1, due, amount: option.instalment || 0, status: "upcoming" })) : [];
  const backdated = Boolean(data && !plan && data.startOn && data.today && data.startOn < data.today);
  const voucher = data?.voucher;

  return (
    <s-admin-action heading={heading} loading={loading}>
      <s-stack direction="block" gap="base">
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        {notice ? <s-banner tone="success">{notice}</s-banner> : null}

        {data && !plan && option ? (
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text>Months:</s-text>
              {[6, 10].map((m) => (
                <s-button variant={months === m ? "primary" : "secondary"} onClick={() => { setMonths(m); setAgreed(false); }}>{String(m)}</s-button>
              ))}
            </s-stack>
            <s-date-field label="Start date (first instalment)" value={startDate || data.startOn || ""}
              onChange={(e) => { const v = val(e); setStartDate(v); setAgreed(false); load(v); }} />
            {backdated ? (
              <s-banner tone="warning" heading="Start date in the past">
                Use this only for a customer who started on paper, or a demo. After starting, record every payment already made with the date
                it came in: a payment after its due date counts as late. No payment link is sent. The reminder check leaves the plan alone for 24 hours.
              </s-banner>
            ) : null}
            {option.problems?.length ? (
              <s-banner tone="warning" heading="Fix these before starting">{option.problems.join(" · ")}</s-banner>
            ) : (
              <s-stack direction="block" gap="base">
                <s-text>
                  {inr(option.instalment)} a month for {months} months, first instalment {backdated ? `on ${fmtDate(data.startOn)}` : "today"}. Paid in full, on time,
                  the customer gets a Savings Scheme Voucher for <s-text type="strong">{inr(option.voucherAtEnd)}</s-text>: {inr(option.instalment * months)} saved
                  plus a bonus of {inr(option.bonus)}.
                </s-text>
                <Schedule rows={preview} />
                <s-text color="subdued">
                  {months === 10 ? "Early redemption: from month 6 with 5 paid (a quarter of an instalment as bonus), or month 8 with 7 paid (half). " : ""}
                  A payment within 7 days of its due date is on time; later it is late. 2 late payments take a quarter off the bonus, 4 take half.
                  Two late in a row close the plan: the money paid comes back as a voucher{months === 10 ? ", with any early-redemption bonus already reached but not the bonus still to come" : ", without the bonus"}.
                  Paying ahead earns no bonus in advance: the full bonus comes on the maturity date. No cash refunds. The voucher is valid for 1 year,
                  for several purchases if the plan is completed and for one purchase only if it ends early for any reason,
                  on studded jewellery only (never on a piece with no diamond value: chains, coins, plain gold).
                </s-text>
                <s-text-field label="Nominee (optional)" value={nominee} onInput={(e) => setNominee(val(e))} />
                <s-checkbox label={`The customer has agreed: ${inr(option.instalment)} a month for ${months} months, and the terms above`}
                  checked={agreed} onChange={(e) => setAgreed(checked(e))} />
              </s-stack>
            )}
          </s-stack>
        ) : null}

        {plan ? (
          <s-stack direction="block" gap="base">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={plan.status === "active" ? "info" : plan.status === "terminated" ? "critical" : "success"}>{PLAN_STATUS[plan.status] || plan.status}</s-badge>
              <s-text>{inr(plan.instalment)} × {plan.months} months · started {fmtDate(plan.startDate)} · matures {fmtDate(plan.maturity)}</s-text>
            </s-stack>
            <s-text>
              Saved {inr(plan.paid)} ({plan.paidCount} of {plan.months} instalments) · late payments {plan.lateCount}
              {plan.bonusKeepPct < 100 ? ` — ${100 - plan.bonusKeepPct}% of the bonus is lost` : ""}{plan.nominee ? ` · nominee ${plan.nominee}` : ""}
            </s-text>

            {plan.voucherCode ? (
              <s-banner tone="success" heading={`Savings Scheme Voucher ${plan.voucherCode}: ${inr(plan.voucherValue)}`}>
                Issued{plan.endKind ? ` (${plan.endKind})` : ""}. {voucher?.singleUse
                  ? "It is for one purchase only, online or in store: the studded pieces on the bill must come to at least the voucher balance."
                  : "The customer can use it in parts, online or in store: apply it to one purchase draft at a time, like any voucher."}{" "} Keep this draft until the voucher is used up.
              </s-banner>
            ) : null}
            {voucher ? (
              <s-stack direction="block" gap="small-200">
                <s-text type="strong">Voucher balance: {inr(voucher.left)} of {inr(voucher.value)}</s-text>
                <s-text color="subdued">
                  {inr(voucher.paidPart)} saved{voucher.bonusPart > 0 ? ` + ${inr(voucher.bonusPart)} bonus` : ""} · valid until {fmtDate(voucher.validUntil)}
                  {voucher.status === "applied" ? " · applied to a purchase draft now: the balance changes when that purchase is completed" : ""}
                  {voucher.status === "redeemed" ? " · used up" : ""}
                </s-text>
                {(voucher.uses || []).map((u) => (
                  <s-text>{`${fmtDate(u.on)} · ${u.order} (${CHANNEL[u.channel] || u.channel}): ${inr(u.amount)} used, ${inr(u.left)} left`}</s-text>
                ))}
                {!(voucher.uses || []).length ? <s-text color="subdued">Not used yet.</s-text> : null}
              </s-stack>
            ) : null}
            {plan.status === "active" && plan.overdueDays > 0 ? (
              <s-banner tone={plan.overdueDays > (plan.lateGraceDays || 7) ? "critical" : "warning"} heading={`Instalment ${plan.next.k} is ${plan.overdueDays} days overdue`}>
                {plan.overdueDays > (plan.lateGraceDays || 7) ? "It now counts as a late payment. " : `Paid within ${plan.lateGraceDays || 7} days of its due date it still counts as on time. `}
                The plan closes on {fmtDate(plan.closeOn)} (two late in a row) if nothing more is paid. Send a link, or take it in store and record it below.
              </s-banner>
            ) : null}
            {plan.oddPayments?.length ? (
              <s-banner tone="warning" heading="Check these payments">
                {plan.oddPayments.map((p) => `Payment ${p.slot}: ${inr(p.value)} is not a whole number of ${inr(plan.instalment)} instalments`).join(" · ")}
              </s-banner>
            ) : null}
            {plan.status === "active" && plan.next && !plan.overdueDays ? (
              <s-text color="subdued">Next: instalment {plan.next.k}, {inr(plan.linkAmount)}, due {fmtDate(plan.next.due)}.</s-text>
            ) : null}
            {plan.redeemNow?.kind === "early" && plan.status === "active" ? (
              <s-text>Redeeming early today pays {inr(plan.redeemNow.value)}{plan.redeemNow.bonus > 0 ? ` (bonus ${inr(plan.redeemNow.bonus)})` : ""}.</s-text>
            ) : null}
            <Schedule rows={data.rows || []} />

            {plan.status === "active" && !plan.fullyPaid ? (
              <s-stack direction="block" gap="small-200">
                <s-text type="strong">Record a payment taken in store</s-text>
                <s-stack direction="inline" gap="small-200" alignItems="end">
                  <s-number-field label="Amount" min="1" max={String(plan.remaining)} step="1"
                    placeholder={String(plan.linkAmount || plan.instalment)} value={payAmount} onInput={(e) => setPayAmount(val(e))} />
                  <s-select label="Paid by" value={payMode} onChange={(e) => setPayMode(val(e))}>
                    {(data.storeModes || Object.keys(MODE_NAMES)).map((m) => <s-option value={m}>{MODE_NAMES[m] || m}</s-option>)}
                  </s-select>
                  <s-date-field label="Paid on" value={payDate || data.today || ""} onChange={(e) => setPayDate(val(e))} />
                </s-stack>
                <s-text color="subdued">
                  {`Up to ${inr(plan.remaining)} is left to pay. The date is the day the money came in: more than 7 days after an instalment's due date it counts as late.`}
                </s-text>
                <s-button onClick={recordPayment} loading={busy} disabled={Boolean(busy || !payAmount)}>Record payment</s-button>
              </s-stack>
            ) : null}

            {plan.status === "active" ? (
              <s-stack direction="block" gap="small-200">
                <s-text color="subdued">
                  The reminder check runs by itself every 6 hours. Run it now to send what is due today (reminders, late warnings, the
                  completed message) or to close a plan with two late instalments in a row. Messages really go to the customer.
                </s-text>
                <s-button onClick={checkNow} loading={busy} disabled={busy}>Run check now</s-button>
              </s-stack>
            ) : null}

            {actions.length ? (
              <s-stack direction="block" gap="small-200">
                <s-text type="strong">End the plan and issue the voucher</s-text>
                <s-stack direction="inline" gap="small-200">
                  {actions.map((a) => (
                    <s-button variant={how === a.how ? "primary" : "secondary"} tone={a.how === "stopped" ? "critical" : undefined}
                      onClick={() => { setHow(a.how); setCheckedPayments(false); }}>{`${a.label}: ${inr(a.value)}`}</s-button>
                  ))}
                </s-stack>
                {chosen ? (
                  <s-stack direction="block" gap="small-200">
                    <s-text>{END_NOTE[chosen.how]} {inr(chosen.paid)} paid{chosen.bonus > 0 ? ` + ${inr(chosen.bonus)} bonus (${chosen.pct}% of one instalment)` : ""} = {inr(chosen.value)}.</s-text>
                    <s-checkbox label="I have checked every payment on this draft really reached Timanti (GoKwik, the bank statement or the cash drawer)"
                      checked={checkedPayments} onChange={(e) => setCheckedPayments(checked(e))} />
                    <s-button variant="primary" tone={chosen.how === "stopped" ? "critical" : undefined} onClick={issue} loading={busy}
                      disabled={Boolean(busy || !checkedPayments)}>{`Issue voucher for ${inr(chosen.value)}`}</s-button>
                  </s-stack>
                ) : null}
              </s-stack>
            ) : null}

            {plan.status === "active" && plan.paid === 0 ? (
              <s-stack direction="block" gap="small-200">
                <s-checkbox label="Started by mistake or as a demo: cancel it (only while nothing is paid)" checked={cancelAgreed}
                  onChange={(e) => setCancelAgreed(checked(e))} />
                {cancelAgreed ? <s-button tone="critical" onClick={cancel} loading={busy} disabled={busy}>Cancel plan</s-button> : null}
              </s-stack>
            ) : null}
          </s-stack>
        ) : null}
      </s-stack>

      {data && !plan ? (
        <s-button slot="primary-action" variant="primary" onClick={start} loading={busy}
          disabled={Boolean(busy || option?.problems?.length || !agreed)}>Start savings plan</s-button>
      ) : null}
      {plan?.status === "active" && !plan.fullyPaid ? (
        <s-button slot="primary-action" variant="primary" onClick={sendLink} loading={busy} disabled={busy}>{`Send payment link (${inr(plan.linkAmount)})`}</s-button>
      ) : null}
      <s-button slot="secondary-actions" onClick={() => shopify.close?.()}>Close</s-button>
    </s-admin-action>
  );
}

export default async () => {
  render(<SavingsPlan />, document.body);
};
