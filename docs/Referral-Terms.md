# Timanti Refer a Friend: Terms and Conditions

Draft for founder approval, 30 Nov 2026. Part A is the customer-facing text. Part B is how the system
applies each rule, for staff and developers. Part C lists the points still open.

---

## Part A. Terms and conditions (customer-facing)

1. **Who can refer.** Any Timanti customer with a customer account can refer friends. You do not need
   to have bought from us before.

2. **Who counts as a friend.** A friend must be new to Timanti: they must never have bought from us
   before. A friend cannot be you, and cannot share your phone number or email address.

3. **How a referral is recorded.**
   - **In store:** tell our staff the referrer's phone number when the friend's bill is made.
   - **Online:** the friend opens the referrer's personal link. The link counts for 14 days from the
     day it is opened. If the friend opens a different referral link later, the latest link counts.

4. **When the reward is earned.** The referrer earns one reward when the friend's first purchase is
   fully paid. For a purchase paid in instalments, the reward is earned when the last instalment is
   paid. Starting an instalment or savings plan does not earn a reward on its own.

5. **The reward.** 10% off the diamond value of one bill, up to a maximum of ₹5,000 on that bill. If
   the bill has more than one piece, the 10% is worked out on the total diamond value of all the
   pieces, and the ₹5,000 limit applies to the whole bill. Pieces with no diamond value (for example
   gold coins and plain gold) do not count.

6. **More than one reward.** You earn one reward for each friend who shops. Rewards stay in your
   account. You can use only one reward on a bill, so two rewards need two separate bills.

7. **Validity.** Each reward is valid for 6 months from the day it is earned (see 4). An unused
   reward expires after that date.

8. **Where to use it.** At the Timanti store. [Open point C1: online use.]

9. **No combining.** A reward cannot be combined with any other offer: loyalty benefits, campaign or
   festival discounts, other discounts given at the counter, or discount codes. When more than one
   applies, we apply the one that saves you more. If that is not the referral reward, the reward
   stays in your account for a later bill.

10. **Returns and cancellations.**
    - If the friend's purchase is cancelled or fully refunded **before** the referrer uses the
      reward, the reward is withdrawn.
    - If it is refunded **after** the reward was used, nothing is taken back from the referrer.
    [Open point C2.]

11. **General.** A reward has no cash value, cannot be exchanged for cash, and cannot be transferred
    to another person. Timanti may refuse or withdraw a reward if the programme is misused (for
    example, false accounts or self-referral). Timanti may change or end the programme; rewards
    already earned stay valid until their expiry date.

---

## Part B. How the system applies each rule

| Rule | Where it lives | Notes |
|---|---|---|
| Any customer can refer | `referral.viewFor`, `getOrCreateCode` | One permanent code per customer (e.g. `MONODEHYV`), made the first time it is needed. |
| Friend must be new | `referral.qualify` (at the sale), `handleReferralTagStep` (at the counter) | New = no previous order. A registered customer with no order counts as new. Same phone or email as the referrer is refused. |
| In-store recording | Staff panel: Referrer's phone → Record referral | Tag `ref:<phone>` → `referred:<CODE>` on the draft. Staff never type tags. |
| Online link, 14 days | `snippets/referral-session.liquid`, config `referral.session_days` | Cart attributes `_referral` + `_referral_at`; the server re-checks the 14 days on the order. |
| Earned when fully paid | `referral.onOrder`, `isPaidInFull` | Store: the `deposit:fully-paid` tag. Online: Shopify paid status. Row in `referral_rewards`: `awaiting_payment` → `earned`. |
| 10%, max ₹5,000 per bill | `engine.computeReferral`, `engine.capReferral`; config `referral.pct`, `referral.max_amount` | The cap is pre-tax rupees on the diamond, shared across the bill's pieces. |
| Rewards bank, one per bill | `openRewards`, `bestFor` (uses the oldest open reward) | Each reward is its own row; a bill marks exactly one `used`. |
| 6 months | config `referral.reward_months` | `expires_at` = earned date + 6 months. |
| No combining, best for the customer | `engine.pickBenefit`, `capReferral` | The reward applies only if it beats loyalty + campaign + manual cuts together; then those are left out of the price. |
| Cancelled / refunded | `referral.onOrder` (`void`, `source_refunded_at`) | Before use: `void`. After use: row stays `used`, refund date recorded. |
| Email to the referrer | `notifyEarned`, from hello@timanti.in | Off until switched on (`emails.referral_reward` in the loyalty config). |

---

## Part C. Open points for the founder

- **C1. Online use.** The email and these terms say "at the store". The system can already apply a
  reward online through the loyalty code at checkout, but online it can currently still combine with
  a promo code such as ISB10, which breaks rule 9. Either keep rewards store-only for now, or allow
  online use once that is fixed (part of the online milestone).
- **C2. Refund after use.** Rule 10 (nothing taken back) is the 16 Nov decision; it was flagged for
  your confirmation in the UAT.
- **C3. "From the day the friend shops".** The 6 months run from the day the reward is earned. For a
  normal sale that is the day the friend shops. For an instalment purchase, it is the day the last
  instalment is paid, because the reward does not exist until then. Confirm that is what you want.
- **C4. Referrer with no purchase.** Anyone with a customer record can refer (25 Nov decision, which
  you called an open point). Confirm this stays.
