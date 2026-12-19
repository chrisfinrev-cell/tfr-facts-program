# Invite code Recall — verification

**When:** Saturday, Dec 19, 2026, about 11:46 AM PT  
**PR:** https://github.com/chrisfinrev-cell/tfr-facts-program/pull/61  
**Branch:** `cursor/invite-code-recall-d0b2`  
**Commit:** `13764f4`  
**Live:** https://app.factsmoney.com

## What was tested

Local unit checks, branch source, and the live production host. No production invite code was recalled, deleted, or reassigned.

| Check | Result |
|---|---|
| `node scripts/test-invite-codes.js` | PASS |
| `node scripts/test-invite-code-recall.js` | PASS — unused Prime 100 and Founder codes clear assignment and can be assigned again; used / signed-up codes are refused and stay used |
| Branch `public/admin.html` contains Recall on assigned unused Founder and Prime 100 rows | PASS |
| `origin/main` `public/admin.html` contains Recall | FAIL — button is not on main yet |
| Live `POST https://app.factsmoney.com/api/admin/invite-codes/recall` | **404** `Cannot POST /api/admin/invite-codes/recall` |
| Live `/admin.html` | 302 to `/admin`, then login. Admin UI could not be clicked without a session |

## Live platform

**The live platform does not have the Recall button yet.** Production is still on the previously deployed `main`. This PR has not been merged, so the live deploy does not include Recall.

After merge and deploy, an admin should open `/admin` → **Beta Invites** and confirm **Recall** appears on unused assigned Founder and Prime 100 rows, next to Email, Copy, and Upgrade. Used / signed-up rows should still show Copy (and Upgrade when a user is resolved) and should not show Recall.

## Button behavior in this PR

- **Unused assigned:** Recall asks for confirmation, then clears the assignment so the same code can be emailed again. The person's account is not changed.
- **Unused unassigned:** no Recall button.
- **Used / signed_up:** no Recall button. The API refuses the request and leaves the account alone.
- Signup still does not lock an unused code to the assigned email. A person who already has the unused code can still redeem it until someone uses it.
