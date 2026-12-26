'use strict';

/**
 * Payment recon — the matcher. Pure: no network, no files, no clock.
 *
 *   matchAll({ txns, refunds, docs, overrides, attempts }) -> { links, suggestions, refundLinks, ... }
 *
 * THE RULE THE WHOLE FILE RESTS ON: a gateway payment is matched to an INSTALMENT recorded on a
 * document, and each instalment can be used ONCE.
 *
 * NO POINTS, NO WEIGHTS. The amount must agree (within Rs1: drafts hold whole rupees) and then the
 * link needs a PROOF. Proofs are ranked, never added up:
 *   PAYER   the payer's name or UPI ID is the customer's, or that payer already paid for this customer
 *   DATE    paid within a day of the date staff recorded; where staff recorded none, on the day the
 *           draft was raised (the advance) or the day it became an order (the balance)
 *   PAISE   agrees to the paisa on a figure that has paise
 * A different payer is never held against a match: family and friends pay. Phone numbers are not used.
 * If two documents have equally good proof, or two payments want one instalment, nothing is linked.
 * With no proof at all, a payment that has exactly one possible home is linked but marked CHECK.
 *
 * Methods, in the order they run:
 *   MANUAL        the accountant said so
 *   REFERENCE     the gateway names the order or draft
 *   INSTALMENT    one payment = one recorded instalment, with proof
 *   BILL          the terminal was tried for the whole bill, then the customer paid it in parts
 *   INSTALMENTS   one payment recorded as several instalments of the same document
 *   MULTI_DOC     one payment covering instalments on two documents of the same customer
 *   SPLIT         several payments recorded as one instalment
 *   TYPO          the recorded figure has two digits swapped (always CHECK: Shopify needs correcting)
 *   CARRIED       paid on a draft that was dropped, and recorded again on the order that replaced it
 *   BALANCE       equals what is still owed, though Shopify records something else (always CHECK)
 *   ONLY_FIT      the only instalment it could be, without proof (always CHECK)
 */

const DAY = 86400000;
const TOL = 1.001;          // drafts record instalments in whole rupees
const MAX_SPLIT = 3;
const BILL_WINDOW = 45;     // minutes between a failed attempt and the payments that replaced it

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const days = (a, b) => (a && b ? (a.getTime() - b.getTime()) / DAY : null);
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;
const dmy = (d) => (d ? `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}` : '');
const hhmm = (at) => `${String(Math.floor(at / 60) % 24).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;

// ── Names ────────────────────────────────────────────────────────────────────
const NAME_NOISE = new Set(['mr', 'mrs', 'ms', 'dr', 'shri', 'smt', 'kum', 'sri', 'null']);

function nameTokens(s) {
  return String(s || '').toLowerCase().replace(/@.*$/, '').replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/).filter(t => t.length > 1 && !/^\d+$/.test(t) && !NAME_NOISE.has(t));
}

// Containment, not symmetric: "Asha Verma" inside "asha.verma@okbank" is the same person.
function nameSim(a, b) {
  const ta = nameTokens(a), tb = nameTokens(b);
  if (!ta.length || !tb.length) return 0;
  // Names run together: "ashaverma24" / "Asha Verma".
  const ja = ta.join('').replace(/\d+$/, ''), jb = tb.join('').replace(/\d+$/, '');
  const [small, big] = ja.length <= jb.length ? [ja, jb] : [jb, ja];
  if (small.length >= 6 && big.includes(small)) return 1;
  const sa = new Set(ta);
  const shared = [...new Set(tb)].filter(t => sa.has(t));
  if (!shared.some(t => t.length >= 3)) return 0;
  return shared.length / Math.min(sa.size, new Set(tb).size);
}

// ── Payment mode ─────────────────────────────────────────────────────────────
// true = agrees, false = contradicts, null = the document does not say.
function modeFits(txn, mode) {
  const m = String(mode || '').toLowerCase();
  if (!m) return null;
  const link = /gokwik|kwik|online/.test(m);
  if (txn.source === 'GoKwik') return link;
  const p = String(txn.paymentMode || '').toLowerCase();
  if (/upi/.test(p)) return /upi/.test(m);
  if (/card|emi|credit|debit/.test(p)) return /card|emi/.test(m);
  return null;
}

// Money that never passes through Pine or GoKwik.
const offGateway = (mode) => /cash|advance|gold|voucher|exchange|bank|neft|rtgs|imps|cheque/i.test(mode || '');

// ── Documents → slots ────────────────────────────────────────────────────────
// A slot is something one payment can use up: a recorded instalment, or for a document from before
// instalments existed, its amount paid.
function openSlots(doc) {
  const legs = (doc.legs || []).filter(l => l.value > 0);
  const src = legs.length ? legs : (doc.paid > 0 ? [{ slot: 0, value: doc.paid, mode: doc.mode || '', legacy: true }] : []);
  return src.map(l => ({
    doc, slot: l.slot, value: l.value, mode: l.mode || '', date: l.date || null,
    legacy: !!l.legacy, left: l.value, used: false,
  }));
}

// ── The proofs ───────────────────────────────────────────────────────────────
// Can this payment be this instalment at all, and does the date prove it?
//   same      within a day of the date staff recorded (they often type it the next morning), or, when
//             they recorded none, of the day the draft was raised or became an order
//   exact     that date is one staff recorded, which outranks a draft or order day
//   possible  not contradicted
function timing(txn, slot) {
  if (!txn.date) return { possible: true, same: false, txt: '' };
  const { doc } = slot, open = !doc.date || doc.type === 'draft';
  if (slot.date) {
    const d = Math.abs(days(txn.date, slot.date));
    return { possible: d <= 45, same: d <= 1, exact: d <= 1, txt: `paid ${dmy(txn.date)}, recorded ${dmy(slot.date)}` };
  }
  // No date on the instalment: the money must arrive between the draft being raised and the order.
  const start = doc.draftDate || doc.date, end = open ? null : doc.date;
  if (!start) return { possible: true, same: false, txt: '' };
  const early = days(start, txn.date), late = end ? days(txn.date, end) : 0;
  const possible = early <= 1 && late <= 3 && days(txn.date, start) <= 180;
  const atEnd = !!end && Math.abs(days(txn.date, end)) <= 1, atStart = Math.abs(days(txn.date, start)) <= 1;
  return { possible, same: possible && (atStart || atEnd), atStart, atEnd,
    txt: atStart || atEnd ? `paid ${dmy(txn.date)}, ${atEnd ? `when it became an order (${dmy(end)})` : `when the draft was raised (${dmy(start)})`}` : `paid ${dmy(txn.date)}, ${end ? `between draft ${dmy(start)} and order ${dmy(end)}` : `draft open since ${dmy(start)}`}` };
}

const customerKey = (doc) => nameTokens(doc.customer).sort().join(' ');

// Everything about a payment that identifies who paid. Masked UPI IDs ("***@okicici") do not count.
function payerIds(txn) {
  const out = [], v = String(txn.vpa || '').toLowerCase().trim();
  if (/^[^*@]{3,}@[a-z]/.test(v)) out.push(v);
  if (/^\d{4}$/.test(txn.cardLast4 || '') && nameTokens(txn.name).length) out.push(`card${txn.cardLast4}${nameTokens(txn.name).sort().join('')}`);
  return out;
}

// Why we know the customer made this payment, or '' if we do not.
function payerProof(txn, doc, known) {
  if (nameSim(txn.name, doc.customer) >= 0.6) return `paid by ${txn.name}`;
  if (nameSim(txn.vpa, doc.customer) >= 0.6) return `UPI ID ${txn.vpa} is the customer's name`;
  const mine = known && known.get(customerKey(doc));
  return mine && payerIds(txn).some(id => mine.has(id)) ? 'same payer as another payment by this customer' : '';
}

// Who paid, in words, for the sheet. Information only: it never blocks a link.
function paidBy(txn, doc) {
  const name = /^null$/i.test(txn.name || '') ? '' : String(txn.name || '').trim(), upi = String(txn.vpa || '').trim();
  const who = nameTokens(name).length ? name : /@/.test(upi) ? upi : '';
  if (!who) return 'Not shown by the gateway';
  if (/\*/.test(who)) {
    const seen = (/^[a-z]{2,}/i.exec(who) || [''])[0].toLowerCase();
    return seen && nameTokens(doc.customer).some(t => t.startsWith(seen)) ? `Hidden (starts "${seen}", fits the name)` : 'Hidden by the gateway';
  }
  if (!nameTokens(who).length) return `UPI ID ${who}, no name in it`;
  const like = nameSim(who, doc.customer);
  return like >= 0.6 ? 'Customer' : like > 0 ? `Name partly matches: ${who}` : `Paid by someone else: ${who}`;
}

const hasPaise = (v) => Math.abs(v - Math.round(v)) > 0.004;

// One payment against one instalment: null if impossible, else its proofs and rank.
function test(txn, slot, known) {
  if (!near(slot.left, txn.amount)) return null;
  const when = timing(txn, slot);
  if (!when.possible) return null;
  const mode = modeFits(txn, slot.mode);
  const payer = payerProof(txn, slot.doc, known);
  const paise = hasPaise(txn.amount) && (near(slot.left, txn.amount, 0.011) || (near(slot.doc.net, txn.amount, 0.011)));
  if (mode === false && !payer && !paise) return null;
  const date = when.same && mode !== false;
  return { mode, payer, paise, date, when, proven: !!(payer || date || paise), rank: (payer ? 16 : 0) + (date ? (when.exact ? 8 : 4) : 0) + (paise ? 2 : 0) + (mode ? 1 : 0) };
}

const proofNames = (x) => [x.payer && 'Payer', x.date && 'Date', x.paise && 'Paise', x.mode && 'Mode'].filter(Boolean).join(' + ');
const explain = (x) => [x.payer, x.when.txt, x.paise && 'agrees to the paisa'].filter(Boolean).join('; ');

function combos(arr, k) {
  const out = [];
  const rec = (i, cur) => {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return out;
}

// The terminal was tried for one figure, it did not go through, and within minutes payments adding up
// to exactly that figure did. Those payments are one bill, whoever paid each part.
function findBills(attempts, txns) {
  const out = new Map();
  for (const a of attempts) {
    if (a.at == null) continue;
    const pool = txns.filter(t => t.at != null && t.at >= a.at && t.at - a.at <= BILL_WINDOW);
    if (pool.some(t => near(t.amount, a.amount, 0.5))) continue;            // it simply worked on a retry
    for (let k = 2; k <= Math.min(MAX_SPLIT, pool.length); k++) {
      const fits = combos(pool, k).filter(c => near(c.reduce((n, t) => n + t.amount, 0), a.amount, 0.5));
      if (fits.length > 1) break;
      if (!fits.length) continue;
      const key = fits[0].map(t => t.id).sort().join('|');
      const b = out.get(key) || { amount: a.amount, at: a.at, tries: 0, parts: fits[0] };
      b.tries++; b.at = Math.min(b.at, a.at);
      out.set(key, b);
      break;
    }
  }
  return [...out.values()];
}

// ── The matcher ──────────────────────────────────────────────────────────────
function matchAll({ txns, refunds = [], docs, overrides = {}, attempts = [] }) {
  const byRef = new Map();
  for (const d of docs) byRef.set(d.ref, d);
  // A converted draft IS its order: anything naming the draft means the order.
  for (const d of docs) if (d.draftRef && !byRef.has(d.draftRef)) byRef.set(d.draftRef, d);
  for (const d of docs) if (d.draftId) byRef.set(`id:${d.draftId}`, d);

  const slots = docs.flatMap(openSlots);
  const slotsOf = (ref) => slots.filter(s => s.doc.ref === ref);
  const links = new Map();          // txn.id -> { parts:[{doc, amount, slots}], method, proof, check, notes }
  const known = new Map();          // customer -> payer ids proven to be theirs
  const received = new Map();       // doc.ref -> gateway money linked so far

  const accept = (txn, parts, method, { proof = '', notes = '', check = false, fix = false }) => {
    links.set(txn.id, { parts, method, proof, check: check || fix, fix, notes });
    for (const p of parts) {
      for (const s of (p.slots || [])) { s.used = true; s.left = 0; }
      received.set(p.doc.ref, r2((received.get(p.doc.ref) || 0) + p.amount));
      if (check || fix || p.doc.missing) continue;         // only a proven link teaches us a payer
      const k = customerKey(p.doc);
      if (k) known.set(k, new Set([...(known.get(k) || []), ...payerIds(txn)]));
    }
  };
  const open = () => txns.filter(t => !links.has(t.id) && !t.isTest);
  const free = () => slots.filter(s => !s.used && !offGateway(s.mode));
  const name = (s) => (s.legacy ? `the amount paid on ${s.doc.ref}` : `instalment ${s.slot} of ${s.doc.ref}`);
  const modeNote = (t, s) => `recorded as ${s.mode}, paid by ${t.source === 'GoKwik' ? 'payment link' : String(t.paymentMode).toLowerCase()}`;

  // A named document: use up the slot this payment fills, so nothing else can claim it.
  const take = (doc, txn, amount) => {
    const s = slotsOf(doc.ref).filter(x => !x.used);
    const one = s.filter(x => near(x.left, amount)).sort((a, b) => (modeFits(txn, b.mode) === true) - (modeFits(txn, a.mode) === true))[0];
    if (one) return [one];
    for (let k = 2; k <= Math.min(MAX_SPLIT, s.length); k++) {
      const c = combos(s, k).find(g => near(g.reduce((n, x) => n + x.left, 0), amount));
      if (c) return c;
    }
    const part = s.filter(x => x.left > amount + TOL).sort((a, b) => a.left - b.left)[0];
    if (part) part.left = r2(part.left - amount);       // a split still to be completed
    return [];
  };

  // 1. The accountant's own decisions.
  for (const t of txns) {
    const want = overrides[t.id];
    if (!want) continue;
    if (/^unlinked$/i.test(want.trim())) {
      links.set(t.id, { parts: [], method: 'MANUAL', proof: 'By hand', notes: 'Set to UNLINKED by hand' });
      continue;
    }
    const refs = want.split(/[+,&]/).map(s => s.trim().toUpperCase()).filter(Boolean)
      .map(s => (s.startsWith('#') ? s : `#${s}`));
    const found = refs.map(r => byRef.get(r));
    if (!refs.length || found.some(d => !d)) {
      links.set(t.id, { parts: refs.map(r => ({ doc: byRef.get(r) || { ref: r, missing: true }, amount: t.amount / refs.length, slots: [] })),
        method: 'MANUAL', proof: 'By hand', check: true, notes: `Set by hand; ${refs.filter(r => !byRef.has(r)).join(', ')} is not in Shopify's recorded sales` });
      continue;
    }
    let rest = t.amount;
    const parts = found.map((doc, i) => {
      const s = slotsOf(doc.ref).filter(x => !x.used);
      const v = i === found.length - 1 ? rest : Math.min(rest, s.length ? s[0].left : rest);
      rest = r2(rest - v);
      return { doc, amount: r2(v), slots: take(doc, t, v) };
    });
    accept(t, parts, 'MANUAL', { proof: 'By hand', notes: 'Set by hand' });
  }

  // 2. The gateway names the document.
  for (const t of open()) {
    const doc = t.ref && byRef.get(t.ref);
    if (doc) accept(t, [{ doc, amount: t.amount, slots: take(doc, t, t.amount) }], 'REFERENCE',
      { proof: 'Reference', notes: ((named) => `The gateway names ${named}${named !== doc.ref ? `, which became ${doc.ref}` : ''}`)(/^id:/.test(t.ref) ? doc.draftRef || doc.ref : t.ref) });
  }

  // 3. One payment = one recorded instalment. The best-proven pair must beat, not equal, every rival.
  const singles = () => {
    let any = false;
    for (;;) {
      const pairs = [];
      for (const t of open()) for (const s of free()) { const x = test(t, s, known); if (x) pairs.push({ t, s, ...x }); }
      pairs.sort((a, b) => b.rank - a.rank);
      const pick = pairs.find(p => {
        if (!p.proven) return false;
        if (pairs.some(q => q.t === p.t && q.s.doc !== p.s.doc && q.rank >= p.rank)) return false;
        // Other payments with as good a claim on this document's instalments of this amount.
        const rivals = new Set(pairs.filter(q => q.s.doc === p.s.doc && q.t !== p.t && q.rank >= p.rank && near(q.t.amount, p.t.amount)
          && !pairs.some(z => z.t === q.t && z.s.doc !== p.s.doc && z.rank > q.rank)).map(q => q.t));
        const room = new Set(pairs.filter(q => q.t === p.t && q.s.doc === p.s.doc).map(q => q.s)).size;
        return rivals.size < room;
      });
      if (!pick) return any;
      const wrongMode = pick.mode === false;
      accept(pick.t, [{ doc: pick.s.doc, amount: pick.t.amount, slots: [pick.s] }], 'INSTALMENT',
        { proof: proofNames(pick), check: wrongMode, notes: [`Equals ${name(pick.s)}`, explain(pick), wrongMode && modeNote(pick.t, pick.s)].filter(Boolean).join('; ') });
      any = true;
    }
  };

  // One sum recorded twice: on a draft that was dropped, and on the order that replaced it. Same
  // customer, same figure, same mode, the draft raised first, and only one such draft.
  const raised = (d) => d.draftDate || d.date;
  const twinOf = (s) => {
    if (s.doc.type !== 'order' || s.legacy || offGateway(s.mode) || !customerKey(s.doc)) return null;
    const hits = slots.filter(o => o.doc.type === 'draft' && !o.legacy && near(o.value, s.value) && o.mode === s.mode
      && customerKey(o.doc) === customerKey(s.doc) && raised(o.doc) && raised(s.doc) && raised(o.doc) <= raised(s.doc));
    return hits.length === 1 ? hits[0] : null;
  };
  // The order keeps the money, but only if it has none of its own: two real payments stay two.
  const carry = () => {
    for (const s of slots.filter(x => !x.used)) {
      const o = twinOf(s);
      if (!o) continue;
      if (!o.used) { s.twin = o; o.movedTo = s; continue; }
      const mine = txns.filter(t => { const l = links.get(t.id); return l && l.method !== 'MANUAL' && l.parts.length === 1 && l.parts[0].doc === o.doc; });
      if (!mine.length || !near(sum(mine, 'amount'), s.value)) continue;
      mine.forEach((t, i) => {
        const l = links.get(t.id);
        l.notes = `Paid on draft ${o.doc.ref}, which was dropped; the same ${s.value} is recorded on ${s.doc.ref}, so it belongs there. ${l.notes}`;
        l.parts = [{ doc: s.doc, amount: t.amount, slots: i === 0 ? [s] : [] }]; l.method = 'CARRIED'; l.check = true;
      });
      s.used = true; s.left = 0;
      received.set(s.doc.ref, r2((received.get(s.doc.ref) || 0) + s.value)); received.set(o.doc.ref, 0);
    }
  };

  const docSlots = (doc) => slotsOf(doc.ref).filter(s => !s.used);
  const sum = (a, k) => r2(a.reduce((n, x) => n + x[k], 0));

  // 4. The terminal was tried for the whole bill first.
  const bills = findBills(attempts, txns.filter(t => !t.isTest));
  const billText = (b) => `the terminal was first tried for ${b.amount} at ${hhmm(b.at)} and did not go through; ${b.parts.map(t => t.amount).join(' + ')} followed`;
  // The instalments the bill was recorded as: all of them, or those of that day when others were paid on
  // another (a buy plan keeps adding instalments after its first).
  const billSlots = (d, b) => {
    const legs = slotsOf(d.ref), day = legs.filter(s => timing(b.parts[0], s).same);
    if (!day.some(s => !offGateway(s.mode))) return null;
    return [legs, day].find(g => near(sum(g, 'value'), b.amount)) || null;
  };
  const billed = () => {
    for (const b of bills) {
      const rest = b.parts.filter(t => !links.has(t.id));
      if (!rest.length) continue;
      const fits = docs.filter(d => {
        const legs = billSlots(d, b);
        if (!legs) return false;
        const linked = b.parts.filter(t => links.has(t.id));
        if (linked.some(t => !links.get(t.id).parts.some(p => p.doc === d))) return false;
        return near(sum(legs.filter(s => !s.used), 'left'), sum(rest, 'amount'));
      });
      if (fits.length !== 1) continue;
      const doc = fits[0], s = billSlots(doc, b).filter(x => !x.used);
      rest.forEach((t, i) => accept(t, [{ doc, amount: t.amount, slots: i === 0 ? s : [] }], 'BILL',
        { proof: 'Bill + Date', notes: `Part of the ${b.amount} bill on ${doc.ref}: ${billText(b)}${s.length > 1 ? `. Recorded as ${s.map(x => `${x.value} ${x.mode}`.trim()).join(' + ')}` : ''}` }));
      return true;
    }
    return false;
  };

  // 5. One payment that staff recorded as several instalments (Rs2,975 = 2,970 upi + 5 cash).
  const grouped = () => {
    for (const t of open()) {
      const hits = [];
      for (const doc of docs) {
        const s = docSlots(doc), payer = payerProof(t, doc, known);
        for (let k = 2; k <= Math.min(MAX_SPLIT, s.length); k++) for (const g of combos(s, k)) {
          if (!near(sum(g, 'left'), t.amount) || g.every(x => offGateway(x.mode))) continue;
          const w = g.map(x => timing(t, x));
          if (w.every(x => x.possible) && (payer || w.every(x => x.exact))) hits.push({ doc, g, payer, date: w.every(x => x.exact), txt: w[0].txt });
        }
      }
      if (hits.length !== 1) continue;
      const { doc, g, payer, date, txt } = hits[0];
      accept(t, [{ doc, amount: t.amount, slots: g }], 'INSTALMENTS', { proof: [payer && 'Payer', date && 'Date'].filter(Boolean).join(' + '),
        notes: [`One payment recorded on ${doc.ref} as ${g.map(x => `${x.value} ${x.mode}`.trim()).join(' + ')}`, payer, txt].filter(Boolean).join('; ') });
      return true;
    }
    return false;
  };

  // 6. One swipe covering two documents of one customer, paid by that customer.
  const multi = () => {
    for (const t of open()) {
      const pool = free().filter(s => s.left < t.amount - TOL && timing(t, s).possible && payerProof(t, s.doc, known));
      const fits = combos(pool, 2).filter(([a, b]) => a.doc !== b.doc && customerKey(a.doc) === customerKey(b.doc) && near(a.left + b.left, t.amount));
      if (fits.length !== 1) continue;
      const parts = fits[0].sort((a, b) => b.left - a.left).map(s => ({ doc: s.doc, amount: s.left, slots: [s] }));
      accept(t, parts, 'MULTI_DOC', { proof: 'Payer', notes: `One payment covers ${fits[0].map((s, i) => `${name(s)} (${parts[i].amount})`).join(' + ')}; ${payerProof(t, parts[0].doc, known)}; both belong to ${parts[0].doc.customer}` });
      return true;
    }
    return false;
  };

  // 7. Several payments recorded as one figure. Proven if every part is the customer's; or one part is and
  // the sum agrees to the paisa; or two parts landed on its own days: the advance when the draft was
  // raised and the balance when it became an order, or both on the recorded date.
  const split = (proven) => {
    for (const s of free()) {
      const pool = open().filter(t => t.amount < s.left - TOL && timing(t, s).possible);
      const fits = [2, 3].flatMap(k => combos(pool, k)).filter(c => near(sum(c, 'amount'), s.left));
      if (fits.length !== 1) continue;
      const c = fits[0], total = sum(c, 'amount'), who = c.map(t => payerProof(t, s.doc, known));
      if (free().some(o => o.doc !== s.doc && o !== twinOf(s) && twinOf(o) !== s && near(o.left, total) && c.every(t => timing(t, o).possible))) continue;
      const all = who.every(Boolean), w = c.map(t => timing(t, s));
      const paise = hasPaise(total) && near(total, s.left, 0.011) && who.some(Boolean);
      const dated = c.length === 2 && total % 5000 !== 0 && !c.some(t => modeFits(t, s.mode) === false)
        && (s.date ? w.every(x => x.same) : (w[0].atStart && w[1].atEnd) || (w[1].atStart && w[0].atEnd));
      const sure = all || paise || dated;
      // Two payment links on the slot's own day. A round total is still a person's to confirm.
      const links2 = c.length === 2 && c.every(t => t.source === 'GoKwik' && modeFits(t, s.mode)) && w.every(x => x.same);
      if (proven !== sure) continue;
      // Not everyone named: only two parts making a figure that is not round, and either one of them is
      // the customer's or both are in the recorded mode.
      if (!sure && !links2 && (c.length > 2 || total % 5000 === 0 || (!who.some(Boolean) && c.some(t => modeFits(t, s.mode) === false)))) continue;
      c.forEach((t, i) => accept(t, [{ doc: s.doc, amount: t.amount, slots: i === 0 ? [s] : [] }], 'SPLIT', { proof: [(all || paise) && 'Payer', dated && 'Date', paise && 'Paise'].filter(Boolean).join(' + '), check: !sure,
        notes: [`Part ${i + 1} of ${c.length}: ${c.map(x => x.amount).join(' + ')} = ${name(s)} (${s.value})`, who[i], w[i].txt, paise && 'the sum agrees to the paisa', !sure && 'nothing names the payer on every part'].filter(Boolean).join('; ') }));
      return true;
    }
    return false;
  };

  // 8. Equals what the document still owes, although Shopify records something else: the payment was
  // never recorded as an instalment, or was mistyped. Always for a person to confirm.
  const balance = () => {
    for (const t of open()) {
      const hits = [];
      for (const doc of docs) {
        const off = (doc.legs || []).filter(l => offGateway(l.mode)).reduce((n, l) => n + l.value, 0);
        const recorded = (doc.legs || []).length ? 0 : doc.paid || 0, got = received.get(doc.ref) || 0;
        const target = [
          { v: r2(doc.net - off - got), why: 'typed', ok: got > 0 },
          { v: r2(doc.net - recorded), why: 'unrecorded', ok: recorded > 0 && doc.net - recorded > TOL },
        ].find(x => x.ok && x.v > TOL && near(x.v, t.amount));
        if (!target) continue;
        const left = docSlots(doc), when = [{ doc, date: null }, ...left].map(s => timing(t, s)).find(w => w.possible);
        const payer = payerProof(t, doc, known), paise = hasPaise(t.amount) && near(target.v, t.amount, 0.011);
        if (when && (payer || paise)) hits.push({ doc, left, target, payer, paise, when, recorded });
      }
      if (hits.length !== 1) continue;
      const { doc, left, target, payer, paise, when, recorded } = hits[0];
      const wrong = left.filter(s => !offGateway(s.mode));
      accept(t, [{ doc, amount: t.amount, slots: target.why === 'typed' ? wrong : [] }], 'BALANCE', { fix: true, proof: [payer && 'Payer', paise && 'Paise'].filter(Boolean).join(' + '),
        notes: [target.why === 'typed'
          ? `Equals the balance due on ${doc.ref} (${target.v})${wrong.length ? `. The instalment recorded there is ${wrong.map(s => s.value).join(' + ')}: correct it in Shopify` : ', but it is not recorded in Shopify'}`
          : `Equals the balance due on ${doc.ref}: ${doc.net} to collect less ${recorded} recorded = ${target.v}. Shopify does not record this payment`, payer, when.txt].filter(Boolean).join('; ') });
      return true;
    }
    return false;
  };

  const digits = (v) => String(Math.round(v)).split('').sort().join('');
  const swapped = (a, b) => { const gap = Math.abs(a - b); return gap > TOL && gap <= b * 0.02 && Math.round(gap) % 9 === 0 && digits(a) === digits(b); };

  // 8b. Staff typed the figure with two digits swapped (75,546 for a bill of 75,456). Only on a recorded
  // date, only when nothing else could be meant, and always CHECK because Shopify needs correcting.
  const typo = () => {
    const claims = [...bills.filter(b => b.parts.every(t => !links.has(t.id) && !t.isTest)).map(b => ({ v: b.amount, ts: b.parts, bill: b })),
      ...open().filter(t => !bills.some(b => b.parts.includes(t))).map(t => ({ v: t.amount, ts: [t] }))];
    const hits = claims.flatMap(c => free().filter(s => swapped(c.v, s.left) && c.ts.every(t => { const w = timing(t, s); return w.possible && w.exact; })).map(s => ({ c, s })));
    const hit = hits.find(h => !hits.some(o => o !== h && (o.c === h.c || o.s === h.s)));
    if (!hit) return false;
    const { c, s } = hit;
    c.ts.forEach((t, i) => accept(t, [{ doc: s.doc, amount: t.amount, slots: i === 0 ? [s] : [] }], 'TYPO', { fix: true, proof: c.bill ? 'Bill + Date' : 'Date',
      notes: `${s.doc.ref} records ${s.value}, two digits swapped from ${c.v}${c.bill ? ` (${billText(c.bill)})` : ''}; ${timing(t, s).txt}. Correct the figure in Shopify` }));
    return true;
  };

  // 9. No proof, but exactly one instalment it could be and exactly one payment that could be it.
  const onlyFit = () => {
    const pairs = [];
    for (const t of open()) for (const s of free()) { const x = test(t, s, known); if (x && x.mode !== false) pairs.push({ t, s, ...x }); }
    const pick = pairs.find(p => !pairs.some(q => q !== p && (q.t === p.t || q.s === p.s)));
    if (!pick) return false;
    accept(pick.t, [{ doc: pick.s.doc, amount: pick.t.amount, slots: [pick.s] }], 'ONLY_FIT', { check: true, proof: proofNames(pick),
      notes: [`Equals ${name(pick.s)}, the only place it fits, but nothing proves who paid`, explain(pick)].filter(Boolean).join('; ') });
    return true;
  };

  singles();
  while (billed() || grouped() || multi() || split(true) || balance() || typo() || split(false) || onlyFit()) singles();
  carry();
  for (const b of bills) for (const t of b.parts) {
    const l = links.get(t.id);
    if (l && !['BILL', 'TYPO', 'MANUAL'].includes(l.method) && l.parts.length === 1 && b.parts.every(o => links.get(o.id) && links.get(o.id).parts.some(p => p.doc === l.parts[0].doc))) {
      l.proof = [l.proof, 'Bill'].filter(Boolean).join(' + '); l.notes += `; ${billText(b)}`;
    }
  }

  // ── Suggestions for what is left. Never links. ──
  const suggestions = new Map();
  const left = open();
  for (const t of left) {
    const out = [], bill = bills.find(b => b.parts.includes(t));
    for (const s of free()) {
      const when = timing(t, s), tag = `${s.doc.ref} ${s.doc.customer}`.trim();
      if (when.possible && near(s.left, t.amount)) { out.push({ k: when.same ? 4 : 3, txt: `${tag}: same amount (${s.value} ${s.mode})` }); continue; }
      if (!when.possible) continue;
      // Two digits swapped when staff typed it, alone, or for the bill this payment was part of.
      for (const [total, how] of [[t.amount, ''], ...(bill ? [[bill.amount, billText(bill)]] : [])]) {
        if (swapped(total, s.left)) {
          out.push({ k: 5, txt: `${tag}: ${s.value} is recorded, two digits swapped from ${total}${how ? ` (${how})` : ''}. Correct Shopify, then type ${s.doc.ref} here` });
        }
      }
      if (payerProof(t, s.doc, known)) out.push({ k: 2, txt: `${tag}: same payer, recorded ${s.value} ${s.mode}`.trim() });
    }
    out.sort((a, b) => b.k - a.k);
    const best = out.length && out[0].k === 5 ? out.slice(0, 1) : out;
    if (best.length) suggestions.set(t.id, [...new Set(best.map(x => x.txt))].slice(0, 3).join(' | '));
  }

  // ── Refunds: gateway side ↔ what is recorded on the document ──
  const refundLinks = matchRefunds({ refunds, txns, links, docs, byRef, overrides });

  return { links, suggestions, refundLinks, received, openSlots: slots.filter(s => !s.used) };
}

// A gateway refund names the payment it reverses, so it follows that payment's document. The
// recorded refund on that document is then the other half; each recorded refund is used once.
function matchRefunds({ refunds, txns, links, docs, byRef, overrides }) {
  const txnById = new Map(txns.map(t => [t.id, t]));
  const recorded = docs.flatMap(d => (d.refunds || []).map(r => ({ ...r, doc: d, used: false })));
  const out = refunds.map(g => {
    const parent = txnById.get(g.parentId) || null;
    const link = parent && links.get(parent.id);
    const doc = (overrides[g.id] && byRef.get(overrides[g.id].trim())) || (link && link.parts[0] && !link.parts[0].doc.missing && link.parts[0].doc) || (g.ref && byRef.get(g.ref)) || null;
    const pool = recorded.filter(r => !r.used && near(r.value, g.amount) && !offGateway(r.mode)
      && Math.abs(days(r.date, g.date) || 0) <= 45);
    let rec = (doc && pool.find(r => r.doc === doc)) || null;
    // Parent payment unknown: only an unmistakable recorded refund may supply the document.
    if (!rec && !doc && pool.length === 1) rec = pool[0];
    if (rec) rec.used = true;
    return { gateway: g, parent, doc: doc || (rec && rec.doc) || null, recorded: rec };
  });
  for (const r of recorded) if (!r.used) out.push({ gateway: null, parent: null, doc: r.doc, recorded: r });
  return out;
}

module.exports = { matchAll, nameSim, paidBy, modeFits, offGateway, r2, days };
