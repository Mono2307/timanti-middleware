'use strict';

/**
 * Staff approval of a repair estimate on the customer's behalf.
 *
 *   POST /api/repairs/staff-approve   { draftId, note }
 *
 * For the customer who got the estimate email and never clicked either button. Staff phone or
 * message them, explain the figure, and hear a clear yes. The "Approve repair for
 * customer" button at the top of the Jewellery Workspace calls this route.
 *
 * It does exactly what the customer's own "I'll pay at the store" click does (POST
 * /repairs/approve-store): it adds `repair-store-approved`, and the draft webhook's Trigger 0c then
 * sends the customer their confirmation and the store its Mark Complete link. It also adds
 * `repair-staff-approved` and writes timanti.repair_staff_approval, so it stays visible later that
 * staff said yes for the customer, which staff user it was, and what they noted about the call.
 */

const { getJson, putJson, postJson } = require('../../core/shopify');
const { log } = require('../../core/logger');
// Verifies the admin session token and leaves its claims on req.staffSession (`sub` = staff user).
const { requireStaffSession } = require('./outside/routes');

const STAFF_TAG = 'repair-staff-approved';
const APPROVED_TAG = 'repair-store-approved';
const FREE_TAGS = ['free-repair', 'repair-free'];

const splitTags = (s) => String(s || '').split(',').map(t => t.trim()).filter(Boolean);

/**
 * Can staff approve this draft's estimate right now? Pure, so the rules are tested without Shopify.
 * Returns { ok: true } or { ok: false, code, error }.
 *
 * - `repair-estimate-sent` is the proof the estimate went out. The online-payment path removes it,
 *   but that path also adds `repair-paid`, and that is checked first.
 */
function approvalState(draft) {
  const tags = splitTags(draft?.tags);
  const name = draft?.name || 'This draft';
  if (draft?.status === 'completed') return { ok: false, code: 409, error: `${name} is already completed.` };
  if (FREE_TAGS.some(t => tags.includes(t))) return { ok: false, code: 409, error: `${name} is a free repair — there is no estimate to approve.` };
  if (tags.includes('repair-complete')) return { ok: false, code: 409, error: `${name} is already marked complete.` };
  if (tags.includes('repair-paid')) return { ok: false, code: 409, error: `${name} is already paid online, so it is already approved.` };
  if (tags.includes(APPROVED_TAG)) {
    return { ok: false, code: 409, error: `${name} is already approved${tags.includes(STAFF_TAG) ? ' (by staff)' : ' by the customer'}.` };
  }
  if (!tags.includes('repair-estimate-sent')) {
    return { ok: false, code: 409, error: `${name} has no estimate sent to the customer yet. HQ sets the estimate first.` };
  }
  return { ok: true };
}

/** The tags after a staff approval: the customer-approval tag plus the audit tag, nothing removed. */
function approvedTags(tags) {
  const out = [...tags];
  for (const t of [APPROVED_TAG, STAFF_TAG]) if (!out.includes(t)) out.push(t);
  return out;
}

async function staffApprove(req, res) {
  const { draftId, note } = req.body || {};
  const id = String(draftId || '').replace(/\D/g, '');
  if (!id) return res.status(400).json({ ok: false, error: 'draftId is required' });
  const cleanNote = String(note || '').trim().slice(0, 500);
  if (!cleanNote) return res.status(400).json({ ok: false, error: 'Say how the customer approved (call, WhatsApp…) in the note.' });

  try {
    const { draft_order: draft } = await getJson(`draft_orders/${id}.json`);
    if (!draft) return res.status(404).json({ ok: false, error: 'Draft order not found' });
    const state = approvalState(draft);
    if (!state.ok) return res.status(state.code).json({ ok: false, error: state.error });

    // Metafield first: it fires no draft webhook, so the record exists before Trigger 0c runs.
    const record = { by: 'staff', staffUserId: String(req.staffSession?.sub || ''), note: cleanNote, at: new Date().toISOString() };
    const { metafields = [] } = await getJson(`draft_orders/${id}/metafields.json`);
    const existing = metafields.find(m => m.namespace === 'timanti' && m.key === 'repair_staff_approval');
    const value = JSON.stringify(record);
    if (existing) await putJson(`metafields/${existing.id}.json`, { metafield: { id: existing.id, value, type: 'json' } });
    else await postJson(`draft_orders/${id}/metafields.json`, { metafield: { namespace: 'timanti', key: 'repair_staff_approval', type: 'json', value } });

    const tags = approvedTags(splitTags(draft.tags));
    await putJson(`draft_orders/${id}.json`, { draft_order: { id: Number(id), tags: tags.join(', ') } });

    log.info('repairs', `${draft.name}: estimate approved by staff user ${record.staffUserId || '?'} for the customer — "${cleanNote}"`);
    return res.json({ ok: true, draft: draft.name });
  } catch (e) {
    log.error('repairs', `staff-approve ${id}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
    return res.status(502).json({ ok: false, error: 'Could not save the approval to Shopify — try again.' });
  }
}

function register(app) {
  app.post('/api/repairs/staff-approve', requireStaffSession, staffApprove);
}

module.exports = { register, approvalState, approvedTags, STAFF_TAG };
