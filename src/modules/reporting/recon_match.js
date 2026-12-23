'use strict';

/**
 * Payment recon — the matcher. Pure: no network, no files, no clock.
 *
 *   matchAll({ txns, refunds, docs, overrides }) -> { links, refundLinks }
 *
 * THE RULE THE WHOLE FILE RESTS ON: a gateway payment is matched to an INSTALMENT recorded on a
 * document, and each instalment can be used ONCE. The old matcher compared payments with document
 * TOTALS, and nothing stopped a document absorbing more than was ever recorded on it — so a payment
 * equal to a recorded instalment read UNLINKED while an unrelated one was "explained" by an order
 * that was already fully paid.
 *
 * Strongest evidence first. Everything is re-scored after each pass, because using up one instalment
 * is often what makes the next one unambiguous:
 *   MANUAL        the accountant said so
 *   REFERENCE     the gateway names the order or draft
 *   INSTALMENT    equals one recorded instalment
 *   INSTALMENTS   one payment recorded as several instalments of the same document
 *   SPLIT         several payments recorded as one instalment (or one legacy amount paid)
 *   MULTI_DOC     one payment covering instalments on two documents of the same customer
 *   BALANCE       equals what is still owed, though the recorded instalment says otherwise
 *
 * Anything short of that stays UNLINKED and carries a suggestion. A wrong link is worse than no
 * link: it looks finished, and it also takes the slot the right payment needed.
 */

const DAY = 86400000;
const TOL = 1.5;            // drafts record instalments in whole rupees
const ACCEPT = 3.5;         // minimum score for a link
const MARGIN = 1;           // the winner must beat the runner-up by this much
const MAX_SPLIT = 3;

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const days = (a, b) => (a && b ? (a.getTime() - b.getTime()) / DAY : null);
const near = (a, b, tol = TOL) => Math.abs(a - b) <= tol;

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

// How well the payment's date suits the slot. null = impossible.
// The date staff typed on the instalment is best. Without it, the money must arrive between the
// draft being raised and shortly after the order, since an advance is taken on an existing draft.
function dateScore(txn, slot) {
  if (!txn.date) return 0;
  if (slot.date) {
    const d = Math.abs(days(txn.date, slot.date));
    if (d <= 1) return 3;
    if (d <= 5) return 2;
    if (d <= 15) return 0.5;
    if (d <= 45) return -1;
    if (d <= 75) return -2.5;
    return null;
  }
  const start = slot.doc.draftDate || slot.doc.date, end = slot.doc.date || slot.doc.draftDate;
  if (!start) return -0.5;
  const early = days(start, txn.date), late = days(txn.date, end);
  if (early <= 1 && late <= 3) return slot.doc.draftDate ? 1.5 : 1;
  const out = Math.max(early, late);
  if (out <= 10) return 0;
  if (out <= 35) return -1;
  if (out <= 60) return -2;
  return null;
}

function identity(txn, doc, linkedIds) {
  const sim = Math.max(nameSim(txn.name, doc.customer), nameSim(txn.vpa, doc.customer));
  let s = sim >= 0.6 ? 3 : sim >= 0.34 ? 1.5 : 0;
  // GoKwik records the payer's phone; the draft holds the customer's. Better than any name.
  if (txn.phone && doc.phone && String(txn.phone).slice(-10) === String(doc.phone).replace(/\D/g, '').slice(-10)) s = 3.5;
  // The same card or full UPI ID already paid this document. Masked IDs ("***@okicici") do not count.
  const id = payerId(txn);
  if (id && linkedIds && (linkedIds.get(doc.ref) || new Set()).has(id)) s = Math.max(s, 2.5);
  return { s, sim };
}

function payerId(txn) {
  const v = String(txn.vpa || '').toLowerCase().trim();
  if (/^[^*@]{3,}@[a-z]/.test(v)) return v;
  return /^\d{4}$/.test(txn.cardLast4 || '') ? `card${txn.cardLast4}` : '';
}

// Pine hides most of a UPI ID ("bh*******@okicici"), but the first letters often start the name.
// Weak, so it only ever nudges a score and never counts as knowing the payer.
function maskedHint(txn, doc) {
  const m = /^([a-z]{2,})\*/i.exec(txn.vpa || '');
  return m && nameTokens(doc.customer).some(w => w.startsWith(m[1].toLowerCase())) ? 0.75 : 0;
}

// The same masked ID on two payments: same visible letters, same length, same bank.
const sameMasked = (c) => /^[^*]{2,}\*+@/.test(c[0].vpa || '') && c.every(t => t.vpa === c[0].vpa);

function scoreSlot(txn, slot, linkedIds, value = slot.left) {
  if (!near(value, txn.amount)) return null;
  const d = dateScore(txn, slot);
  if (d === null) return null;
  const fits = modeFits(txn, slot.mode);
  const who = identity(txn, slot.doc, linkedIds);
  // An amount with paise, matched to the paisa, is close to a fingerprint. Rs5,000 is not.
  const paise = Math.abs(txn.amount - Math.round(txn.amount)) > 0.004 && near(value, txn.amount, 0.011) ? 2 : 0;
  // Rs47,041 is distinctive; Rs5,000 could be anyone's.
  const shape = paise ? 0 : txn.amount % 5000 === 0 ? -0.5 : txn.amount % 100 !== 0 ? 1 : 0;
  const score = 3 + d + (fits === true ? 1.5 : fits === false ? -2 : 0) + who.s + paise + shape + maskedHint(txn, slot.doc)
    - (slot.doc.archived ? 2 : 0);
  return { score, fits, sim: who.sim, paise: paise > 0, d };
}

const confidence = (x) => (x.score >= 8 || (x.score >= 6.5 && (x.sim >= 0.6 || x.paise)) ? 'HIGH' : x.score >= 5 ? 'MEDIUM' : 'LOW');

function combos(arr, k) {
  const out = [];
  const rec = (i, cur) => {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return out;
}

// ── The matcher ──────────────────────────────────────────────────────────────
function matchAll({ txns, refunds = [], docs, overrides = {} }) {
  const byRef = new Map();
  for (const d of docs) byRef.set(d.ref, d);
  // A converted draft IS its order: anything naming the draft means the order.
  for (const d of docs) if (d.draftRef && !byRef.has(d.draftRef)) byRef.set(d.draftRef, d);

  const slots = docs.flatMap(openSlots);
  const slotsOf = (ref) => slots.filter(s => s.doc.ref === ref);
  const links = new Map();          // txn.id -> { parts:[{doc, amount, slot}], method, confidence, notes }
  const linkedIds = new Map();
  const received = new Map();       // doc.ref -> gateway money linked so far

  const accept = (txn, parts, method, conf, notes) => {
    links.set(txn.id, { parts, method, confidence: conf, notes: notes || '' });
    for (const p of parts) {
      for (const s of (p.slots || [])) { s.used = true; s.left = 0; }
      received.set(p.doc.ref, r2((received.get(p.doc.ref) || 0) + p.amount));
      const id = payerId(txn);
      if (id) {
        if (!linkedIds.has(p.doc.ref)) linkedIds.set(p.doc.ref, new Set());
        linkedIds.get(p.doc.ref).add(id);
      }
    }
  };
  const open = () => txns.filter(t => !links.has(t.id) && !t.isTest);
  const free = () => slots.filter(s => !s.used && !offGateway(s.mode));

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
      links.set(t.id, { parts: [], method: 'MANUAL', confidence: 'MANUAL', notes: 'Set to UNLINKED by hand' });
      continue;
    }
    const refs = want.split(/[+,&]/).map(s => s.trim().toUpperCase()).filter(Boolean)
      .map(s => (s.startsWith('#') ? s : `#${s}`));
    const found = refs.map(r => byRef.get(r));
    if (!refs.length || found.some(d => !d)) {
      links.set(t.id, { parts: refs.map(r => ({ doc: byRef.get(r) || { ref: r, missing: true }, amount: t.amount / refs.length, slots: [] })),
        method: 'MANUAL', confidence: 'MANUAL', notes: `Set by hand; ${refs.filter(r => !byRef.has(r)).join(', ')} is not in Shopify's recorded sales` });
      continue;
    }
    let rest = t.amount;
    const parts = found.map((doc, i) => {
      const s = slotsOf(doc.ref).filter(x => !x.used);
      const v = i === found.length - 1 ? rest : Math.min(rest, s.length ? s[0].left : rest);
      rest = r2(rest - v);
      return { doc, amount: r2(v), slots: take(doc, t, v) };
    });
    accept(t, parts, 'MANUAL', 'MANUAL', 'Set by hand');
  }

  // 2. The gateway names the document.
  for (const t of open()) {
    const doc = t.ref && byRef.get(t.ref);
    if (doc) accept(t, [{ doc, amount: t.amount, slots: take(doc, t, t.amount) }], 'REFERENCE', 'HIGH',
      doc.ref !== t.ref ? `Paid on ${t.ref}, which became ${doc.ref}` : '');
  }

  // 3. One payment = one recorded instalment. Accept only where the pair is each other's clear best.
  const singles = () => {
    let any = false;
    for (;;) {
      const pairs = [];
      for (const t of open()) for (const s of free()) {
        const x = scoreSlot(t, s, linkedIds);
        if (x && x.score >= ACCEPT) pairs.push({ t, s, ...x });
      }
      pairs.sort((a, b) => b.score - a.score);
      const pick = pairs.find(p =>
        !pairs.some(q => q !== p && q.t === p.t && q.s.doc !== p.s.doc && q.score > p.score - MARGIN) &&
        // A rival payment blocks this one only if it needs this instalment: one that fits another
        // instalment about as well can go there, and will on the next round.
        !pairs.some(q => q !== p && q.s === p.s && q.t !== p.t && q.score > p.score - MARGIN
          && !pairs.some(z => z.t === q.t && z.s !== p.s && z.score > q.score - MARGIN)));
      if (!pick) return any;
      const n = [];
      if (pick.fits === false) n.push(`recorded as ${pick.s.mode}, paid by ${pick.t.source === 'GoKwik' ? 'payment link' : String(pick.t.paymentMode).toLowerCase()}`);
      accept(pick.t, [{ doc: pick.s.doc, amount: pick.t.amount, slots: [pick.s] }], 'INSTALMENT', confidence(pick),
        [pick.s.legacy ? `Equals the amount paid on ${pick.s.doc.ref}` : `Instalment ${pick.s.slot} of ${pick.s.doc.ref}`, ...n].join('; '));
      any = true;
    }
  };

  const windowOk = (t, s) => dateScore(t, s) !== null;
  const docSlots = (doc) => slotsOf(doc.ref).filter(s => !s.used);

  // 4. One payment that staff recorded as several instalments (Rs2,975 = 2,970 upi + 5 cash).
  // It must finish the document, or the payer must already be known on it.
  const grouped = () => {
    for (const t of open()) {
      const hits = [];
      for (const doc of docs) {
        const s = docSlots(doc);
        if (s.length < 2 || !s.some(x => windowOk(t, x) && !offGateway(x.mode))) continue;
        for (let k = 2; k <= Math.min(MAX_SPLIT, s.length); k++) for (const g of combos(s, k)) {
          if (!near(g.reduce((n, x) => n + x.left, 0), t.amount)) continue;
          const who = identity(t, doc, linkedIds).s;
          if (k === s.length || who > 0) hits.push({ doc, g, who, d: Math.max(...g.map(x => dateScore(t, x) ?? -9)) });
        }
      }
      hits.sort((a, b) => (b.who + b.d) - (a.who + a.d));
      if (!hits.length || (hits[1] && hits[1].doc !== hits[0].doc && hits[1].who + hits[1].d > hits[0].who + hits[0].d - MARGIN)) continue;
      const { doc, g, who } = hits[0];
      accept(t, [{ doc, amount: t.amount, slots: g }], 'INSTALMENTS', who > 0 ? 'HIGH' : 'MEDIUM',
        `One payment recorded as instalments ${g.map(x => `${x.value} ${x.mode}`.trim()).join(' + ')}`);
      return true;
    }
    return false;
  };

  // 5. Several payments recorded as one figure (Rs20,000 link + Rs6,862.77 card = 26,862.77).
  const split = () => {
    for (const minWho of [1, 0]) for (const s of free()) {
      const pool = open().filter(t => windowOk(t, s) && t.amount < s.left - TOL);
      for (let k = 2; k <= Math.min(MAX_SPLIT, pool.length); k++) {
        const fits = combos(pool, k).filter(c => near(c.reduce((n, t) => n + t.amount, 0), s.left));
        if (fits.length !== 1) { if (fits.length > 1) break; continue; }
        const c = fits[0], sum = r2(c.reduce((n, t) => n + t.amount, 0));
        const rival = free().some(o => o.doc !== s.doc && near(o.left, sum) && c.every(t => windowOk(t, o)));
        const who = Math.max(sameMasked(c) ? 1.5 : 0, ...c.map(t => identity(t, s.doc, linkedIds).s));
        // With no idea who paid, the mode must agree and the figures must be distinctive.
        if (who <= 0 && (c.some(t => modeFits(t, s.mode) === false) || sum % 5000 === 0)) continue;
        if (rival || (minWho && who <= 0)) continue;
        // Three anonymous payments adding up to something is a coincidence waiting to happen.
        if (k > 2 && who <= 0) continue;
        c.forEach((t, i) => accept(t, [{ doc: s.doc, amount: t.amount, slots: i === 0 ? [s] : [] }], 'SPLIT', who > 0 ? 'MEDIUM' : 'LOW',
          `Payment ${i + 1} of ${c.length}: ${c.map(x => x.amount).join(' + ')} = ${sum} recorded on ${s.doc.ref}`));
        return true;
      }
    }
    return false;
  };

  // 6. One swipe covering two documents of one customer, paid by that customer.
  const multi = () => {
    for (const t of open()) {
      const pool = free().filter(s => windowOk(t, s) && s.left < t.amount - TOL && identity(t, s.doc, linkedIds).s >= 1.5);
      const fits = combos(pool, 2).filter(([a, b]) => a.doc !== b.doc && near(a.left + b.left, t.amount));
      if (fits.length !== 1) continue;
      const parts = fits[0].sort((a, b) => b.left - a.left).map(s => ({ doc: s.doc, amount: s.left, slots: [s] }));
      accept(t, parts, 'MULTI_DOC', 'MEDIUM', `One payment covers ${parts.map(p => `${p.doc.ref} Rs${p.amount}`).join(' + ')}`);
      return true;
    }
    return false;
  };

  // 7. Equals what the document still owes, although no recorded instalment says so: the balance was
  // never recorded, or was mistyped. It needs the payer, or a figure with paise, to back it up.
  const balance = () => {
    for (const t of open()) {
      const hits = [];
      for (const doc of docs) {
        const off = (doc.legs || []).filter(l => offGateway(l.mode)).reduce((n, l) => n + l.value, 0);
        const recorded = (doc.legs || []).length ? 0 : doc.paid || 0;
        const got = received.get(doc.ref) || 0;
        const targets = [
          { v: r2(doc.net - off - got), why: 'typed', ok: got > 0 },
          { v: r2(doc.net - recorded), why: 'unrecorded', ok: recorded > 0 && doc.net - recorded > TOL },
        ].filter(x => x.ok && x.v > TOL && near(x.v, t.amount));
        if (!targets.length) continue;
        const left = docSlots(doc);
        const probe = { doc, date: null, mode: '' };
        const d = Math.max(dateScore(t, probe) ?? -9, ...left.map(s => dateScore(t, s) ?? -9));
        const who = identity(t, doc, linkedIds).s;
        const paise = t.amount % 1 !== 0 && near(targets[0].v, t.amount, 0.011);
        if (d <= -9 || (who <= 0 && !paise)) continue;
        hits.push({ doc, left, why: targets[0].why, s: who + d + (paise ? 2 : 0) });
      }
      hits.sort((a, b) => b.s - a.s);
      if (!hits.length || (hits[1] && hits[1].s > hits[0].s - MARGIN)) continue;
      const { doc, left, why } = hits[0];
      const wrong = left.filter(s => !offGateway(s.mode));
      accept(t, [{ doc, amount: t.amount, slots: why === 'typed' ? wrong : [] }], 'BALANCE', 'MEDIUM',
        why === 'typed' && wrong.length
          ? `Equals the balance due on ${doc.ref}. The instalment recorded there is ${wrong.map(s => s.value).join(' + ')}: correct it in Shopify`
          : `Equals the balance due on ${doc.ref}, but the payment is not recorded in Shopify`);
      links.get(t.id).fix = true;
      return true;
    }
    return false;
  };

  singles();
  while (grouped() || multi() || split() || balance()) singles();

  // ── Suggestions for what is left. Never links. ──
  const digits = (v) => String(Math.round(v)).split('').sort().join('');
  const suggestions = new Map();
  const left = open();
  for (const t of left) {
    const out = [];
    for (const s of free()) {
      if (!windowOk(t, s)) continue;
      const x = scoreSlot(t, s, linkedIds);
      if (x) { out.push({ k: x.score, txt: `${s.doc.ref} ${s.doc.customer}: same amount (${s.value} ${s.mode})`.trim() }); continue; }
      // Two digits swapped when staff typed it, alone or together with another unlinked payment.
      for (const o of [null, ...left.filter(o => o !== t && Math.abs(days(o.date, t.date) || 0) <= 3)]) {
        const sum = t.amount + (o ? o.amount : 0);
        const gap = Math.abs(sum - s.left);
        if (gap > TOL && gap <= s.left * 0.02 && Math.round(gap) % 9 === 0 && digits(sum) === digits(s.left) && (dateScore(t, s) ?? -9) >= 0) {
          out.push({ k: 3, txt: `${s.doc.ref} ${s.doc.customer}: ${o ? `${t.amount} + ${o.amount} = ` : ''}${r2(sum)}, recorded as ${s.value}. Digits swapped?` });
        }
      }
      if (identity(t, s.doc, linkedIds).s >= 3) out.push({ k: 2, txt: `${s.doc.ref} ${s.doc.customer}: same payer, recorded ${s.value} ${s.mode}`.trim() });
    }
    out.sort((a, b) => b.k - a.k);
    if (out.length) suggestions.set(t.id, [...new Set(out.map(x => x.txt))].slice(0, 3).join(' | '));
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

module.exports = { matchAll, nameSim, modeFits, offGateway, r2, days };
