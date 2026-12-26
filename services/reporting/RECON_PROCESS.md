# Payment recon: monthly process

Rewritten 2026-12-23. Code: `src/modules/reporting/recon*.js`, sheet script: `services/reporting/apps-script.js`.

## What you do each month

1. In the recon Drive folder, make a folder named for the month: `2026-12`.
2. Put these four files in it, as downloaded. The Pine zip can stay zipped.
3. Run **📊 Reports → Payment Recon**, or wait for the morning run.

| File | Portal | Range |
|---|---|---|
| `All transactions report` | Pine Labs | 1st to last day of the month |
| `MPR` | Pine Labs | 1st to last day of the month |
| `transaction-report` | GoKwik | 1st to last day of the month |
| `settlement_v2-report` | GoKwik | 1st to last day of the month |
| Bank statement, Excel or CSV, with `bank` or `statement` in its name | Your bank | Optional. Any period; one file can cover many months |

No Shopify file is needed. Orders, drafts, instalments and recorded refunds are read live, from the same
code as the Sales tab. Old `Accounts` and `draft-orders-report` files in the folder are ignored.

**Why calendar months are enough.** A payment on the 30th settles next month, so its fee and UTR are in next
month's file. Everything uploaded is remembered (`recon_records`) by the gateway's own payment id, so the
next upload completes the earlier payment, and a balance paid in December can still close an order whose
advance came in September. Uploading a month twice changes nothing. A partial month is fine: upload it again
when it is complete.

## The tabs

| Tab | What it shows |
|---|---|
| Payment Recon | Every payment and refund, newest first, with the order it belongs to |
| Recon Checks | Only what needs a person: unlinked payments, links to confirm, recorded instalments with no payment, refunds that do not agree, payouts that do not add up, missing files |
| Refunds | Every refund, what was recorded next to what the gateway took back |
| Payouts | Per bank credit: payments less fees less refunds, against what was paid |

| Bank | Every gateway credit on the statement, with its batch, payments and orders |
| Fees | Charged rate against agreed rate, by gateway and kind of payment |

GoKwik's report has no payout total, so without a statement those lines read "Check against bank".

## Bank statement

It needs a date, particulars and an amount (either Amount with Debit/Credit, or a credit column). Not PDF.
A credit is matched to a batch by the UTR in its particulars (GoKwik, paid by Easebuzz), else by exact amount
within days of the payout (Pine, which shows only "AURACARAT PRIVATE LIMITED"). If two batches could be it,
nothing is matched. Other lines are not kept.

Recon Checks then reports a payout missing from days the statement covers, and a gateway credit with no batch.
The days covered run from the first to the last line in the file, so do not delete lines at either end.

## Fees

Agreed rates are in `src/modules/reporting/recon_fees.js`, before 18% GST. "Rate to confirm" marks a rate not
yet confirmed with the gateway: as of 24 Dec 2026, Pine credit card 2.05% (rate table: 1.95%), Diners 2.95%, and
0.002% on UPI from 5 Nov 2026. EMI has no agreed rate.

## Correcting a link

In Payment Recon, type in **OrderRef**: `#1078`, `#1067 + #1070`, `UNLINKED`, or `AUTO` to undo. To confirm a
CHECK, type `OK` in **Review**. The next run picks it up and keeps it. Do not edit `SystemRef` or
`SystemReview`; they are how the script sees what you changed.

## How a payment is matched

To an **instalment recorded on the order**, and each instalment is used once. No points and no guessing:
the amount must agree within ₹1, and then one of these must **prove** it. The `Proof` column says which, and
`Notes` says why in words.

| Proof | Means |
|---|---|
| Reference | The payment itself carries the draft or order number |
| Payer | The name on the card or UPI ID is the customer's, or that payer already paid for this customer |
| Date | Paid within a day of the date recorded on the instalment, and the mode does not disagree. Where no date was recorded: on the day the draft was raised (advance) or became an order (balance) |
| Paise | Agrees to the paisa on a figure that has paise |
| Bill | The terminal was tried for the whole bill, failed, and within 45 minutes payments adding up to it went through |

Phone numbers are not used. Family and friends pay, so a different payer never blocks a link: `PaidBy` says
"Paid by someone else" for information, and the other proofs decide.

| Confidence | Means |
|---|---|
| CERTAIN | The gateway names the draft or order, or the accountant set it |
| HIGH | Two or more proofs |
| MEDIUM | One proof |
| LOW | No proof: the only place it fits |
| NONE | Not linked |

`Confidence` is how well the payment is tied to the order. `Review` is whether someone must act: a well-proven
payment is still CHECK if Shopify's figure needs correcting.

Proofs are ranked Payer, recorded Date, draft or order day, Paise, Mode. The better-proven order wins; **equal proof links nothing**.

| Method | Meaning | Review |
|---|---|---|
| MANUAL | Typed by the accountant. Always wins | OK |
| REFERENCE | The gateway named the order | OK |
| INSTALMENT | One payment, one instalment, proven | OK (CHECK if the mode disagrees) |
| BILL, INSTALMENTS, MULTI_DOC | Paid in parts; recorded in parts; one swipe for two orders of one customer | OK |
| SPLIT | Several payments recorded as one figure | OK if every part is the customer's, or one is and the sum agrees to the paisa, or the parts landed on the draft day and the order day; else CHECK |
| TYPO | Shopify's figure has two digits swapped, on the recorded date | CHECK: correct Shopify |
| BALANCE | Equals what is still owed, but Shopify does not record it | CHECK: correct Shopify |
| ONLY_FIT | The only place it can go, with no proof | CHECK |

**The surest link is the reference.** Take payments from the draft (push to terminal, or its payment link): the
payment then carries the draft number. An amount typed on the terminal, or a link made in the GoKwik dashboard,
carries nothing, and matching has to rely on the proofs above. Always fill the instalment's date and mode.

## Refunds

Pine takes refunds out of a later payout and lists them on the MPR's "Recovery adjustment report" tab, naming
the original payment. GoKwik writes a `Refund` row in `settlement_v2`. Each becomes a negative line in Payment
Recon on the order it belongs to, and is compared with the refund recorded in Shopify:

| Status | Meaning |
|---|---|
| Matched | Recorded, and taken out of a payout |
| Not recorded in Shopify | The gateway paid it back; nobody recorded it |
| Recorded, not seen in gateway | Recorded as card/UPI/link, no gateway refund found |
| Recorded, settlement file not in yet | Too recent for the files uploaded so far |
| Paid back outside the gateway | Cash, bank transfer |

Refunds on finished orders are read from three places, each counted once: the **Partial refund** action (says
which piece), the refund fields, and Shopify's own Refund button. One made only with Shopify's button shows as
"Only in Shopify: no method or reference recorded", because it has no mode, reference or date of ours.

| Report | Columns |
|---|---|
| Sales | `refund_this_piece` on the piece's line; `refund_piece_unknown` and `refund_only_in_shopify` on the first line; `refund_settled`, `refund_check` |
| Adjustments | `refund_pieces`, `refund_only_in_shopify`, `refund_settled`, `refund_check` |
| Refunds tab | `Pieces`, `RecordedIn` |

A refund with no piece recorded goes to the only piece on the order; with several pieces it stays unknown.

## Setup, once

1. Supabase → SQL Editor: run `src/modules/reporting/recon.migration.sql`.
2. Deploy (GitHub Actions).
3. Sheet → Extensions → Apps Script: replace everything with `services/reporting/apps-script.js`, save, reload.
4. 📊 Reports → **Recon: set the API secret** (the `SHEET_API_SECRET` value the Serial sheet uses).
5. Payment Recon tab: B1 = the parent folder's ID. B2 = test customer names to ignore.
6. 📊 Reports → **Recon: run every morning**.

Without steps 1 and 4 it still runs on whatever is in the folder, but says NOT SAVED: nothing is remembered.

Do not commit payment files to this repository.
