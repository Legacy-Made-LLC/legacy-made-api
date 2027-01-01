# Deleting and Restoring a Plan

How a plan is deleted, what "deleted" means for every other route, and how a deleted plan is removed for good.

Code: `src/plans/` (`plans.service.ts`, `plan-purge.service.ts`, `original-plan.ts`, `plans.constants.ts`), gate in `src/plan-access/plan-access.service.ts`.

---

## 1. The rules

- Only a plan's owner can delete it. A trusted contact can't.
- Deleting removes nothing at once. The plan gets a 30-day recovery window (`PLAN_RECOVERY_WINDOW_DAYS` in `src/plans/plans.constants.ts`). Until it ends, the owner can restore the plan exactly as it was.
- During the window the plan is invisible on every route except the three below.
- When the window ends, a daily job removes the plan, everything in it and the stored files it still lists, for good. Files that were deleted before the plan was go with the daily job for deleted files.

A "day" is exactly 24 hours. The window is measured by the database clock (`clock_timestamp()`), never the API server's.

---

## 2. Endpoints

| Method   | Path                     | Answer                                                                                               |
| -------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `DELETE` | `/plans/:planId`         | `200` with the plan, `deletedAt`, `purgeAt` and `isOriginalPlan`                                     |
| `POST`   | `/plans/:planId/restore` | `200` with the live plan and `isOriginalPlan`                                                        |
| `GET`    | `/plans/deleted`         | The owner's restorable plans, most recently deleted first, with the same fields as the delete answer |

`purgeAt` is `deletedAt` plus the window: the moment the plan stops being restorable.

**Delete**

- Idempotent. Deleting a plan that is already deleted answers the same body and sends no emails.
- `404` when the caller doesn't own the plan, or its window has already ended.
- `409` with `{ message, code: "deleted_plans_limit_reached" }` when the plan is live and the account already has 10 deleted plans in their recovery window (see section 4). The plan stays live.
- Deleting the account's only plan is allowed.
- Takes the same per-user lock as `POST /plans` and restore.

**Restore**

- Needs a free plan slot, checked with the same rule and the same per-user lock as `POST /plans`. No slot: the usual plan-limit error (`EntitlementException`, `QUOTA_EXCEEDED`, feature `family_profiles`).
- `409` for a self plan when the account already has another live self plan.
- `404` when the caller doesn't own the plan, the window has ended, or the plan was already removed.
- Item, file and storage limits are **not** checked. Everything in the plan comes back, even if the account is then over a limit; the limits apply to the next thing the user adds.
- Restoring a plan that isn't deleted answers the plan and sends no emails.

**Rate limit** (`plans.controller.ts`), per signed-in user, answering `429` when over:

- **Burst**, each route on its own (`PLAN_DELETE_RESTORE_THROTTLE`): as many calls per 10 seconds as an account can own plans (5). Deleting every plan in one pass is never refused.
- **Per hour**, delete and restore counted together (`PLAN_DELETE_RESTORE_HOURLY_LIMIT`): 10 calls, enough to delete every plan and restore them all. The 11th call in an hour is refused, and so is every delete and restore for the hour after it. This is what bounds a loop of delete and restore, and so the emails a contact can get from one: at most 10 an hour.
- A repeated call that changes nothing still counts.
- The counts are kept in the API process's memory. A deploy starts them over, and they would not be shared between instances.

---

## 3. A deleted plan everywhere else

**Row-level security is unchanged.** No policy looks at `deleted_at`, so the database still lets the owner and accepted contacts read a deleted plan's rows. The gate is in the services, and every query that reads `plans` to decide what a request may see or count must include `planIsLive()`.

Why not RLS: the owner must still list and restore the plan, and the purge job must still reach it. A policy would need those exceptions; a service-level gate keeps them in one place.

Where the gate is:

| Route group                                                  | How a deleted plan is refused                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anything under `/plans/:planId/...` behind `PlanAccessGuard` | `PlanAccessService.getPlanAccess` finds only live plans, so the guard answers `403`, the same as for a plan that doesn't exist. Owner and contacts alike.                                                                                                                                                                                                                                                        |
| `PATCH /plans/:planId`, `GET /plans`                         | Live plans only.                                                                                                                                                                                                                                                                                                                                                                                                 |
| Entries, wishes and messages by id                           | Looked up by id **and** the route's plan, so a record of a deleted plan can't be reached through another plan's route.                                                                                                                                                                                                                                                                                           |
| Files (upload, download, share links)                        | `FilesService` checks the file's or parent record's plan (`isInDeletedPlan`) and answers `404`. Public share links stop working.                                                                                                                                                                                                                                                                                 |
| Trusted contacts, invitations, shared plans                  | Lists leave the plan out; routes naming it answer `404`. A contact can't accept, decline or leave during the window, and an invitation link doesn't work until the plan is restored.                                                                                                                                                                                                                             |
| Encryption (`/encryption/deks`, escrow, recovery, status)    | A deleted plan answers as an unknown one. Key copies are never returned. None is replaced or removed through these routes, except the owner's `recovery` copies (see below); deleting or deactivating a device key still removes the copies wrapped for that key: the owner's `device` copies, and for a contact's key the `contact` copies shared with it. The owner can add a copy for themselves (see below). |

Two of these are decided inside the request's own transaction, so there is one answer whatever the plan's state:

- `POST /plans/:planId/trusted-contacts` first looks for the plan as the caller's own live plan. A deleted plan, a plan that doesn't exist and someone else's plan all answer `404 Plan not found`, before anything is locked, counted or written.
- `POST /encryption/escrow` checks the plan before it calls KMS and again in the transaction that stores the copy, so a plan deleted during the KMS call gets no escrow copy and no "recovery turned on" email.

What stays as it is during the window, so a restore brings back the same plan:

- Entries, wishes, messages, files and stored objects.
- Trusted-contact rows and their status.
- Every key copy (device, contact, recovery, escrow). The owner's `recovery` copies can change with their recovery document (see below).

**The two writes a deleted plan takes.** Both are the owner's, on their own key copies, while the window is open.

_Adding a copy._ The owner can add a key copy for themselves with `POST /encryption/deks`: `dekType` `device` or `recovery`, with themselves as `recipientId`.

- Why: a device linked or a recovery document saved during the window would otherwise have no copy of the plan's key. If the devices that hold it were then lost, a restore would bring back a plan nobody could open. `GET /plans/deleted` tells the client which plans to add a copy for.
- Add only. A copy already stored for that key (same type and key version) is never replaced by this route: the call answers `409`.
- Only for a key the owner has. `keyVersion` must be one of the owner's active device keys; a recovery copy carries the key version of the device that saved it. Any other version answers `400`. A registered key can add at most two copies to a plan, one `device` and one `recovery`, and key registration is limited to 10 a minute per user (`POST /encryption/keys`).
- Nothing for contacts: a `contact` copy, or a copy with anyone else as recipient, answers `404 Plan not found`.
- Anyone but the owner, and any plan past its window, gets `404 Plan not found`, the answer for a plan that doesn't exist.
- Reads are unchanged: no route returns a deleted plan's copies, the added one included. It is listed again after a restore.

_Keeping recovery copies true to the recovery document._ The owner can replace the plan's `recovery` copies with `PUT /encryption/deks`, and remove them with `DELETE /encryption/deks?dekType=recovery`.

- Why: a recovery copy opens with one recovery document only. When the owner makes a new document during the window, or removes the one they had, the old copy would otherwise come back with a restore and count as "covered by your recovery document", for a document that no longer exists.
- `recovery` only, with the owner as `recipientId`. A `PUT` that names any other type or recipient, even along with a recovery copy, answers `404 Plan not found`. So does a `DELETE` of any other type. `device`, `contact` and escrow copies stay as they were.
- Only for a key the owner has, as for an added copy: each `keyVersion` in the `PUT` must be one of the owner's active device keys, or the call answers `400` and nothing is replaced.
- Like a live plan, the `PUT` replaces every `recovery` copy of the plan with the set sent, and both calls record the same recovery events.
- Anyone but the owner, and any plan past its window, gets the answer for a plan that isn't theirs: `404 Plan not found` for the `PUT`, and for the `DELETE` the usual `{ deleted: true }` with nothing removed (past the window, the owner gets `404`).
- No route returns the new copy until the plan is restored.
- Both calls hold the plan's row (`FOR SHARE`) from their check of the plan until the copies are changed, on a live plan as well. So a plan can't be deleted between the check and the change (the delete waits, or the call waits for the delete and then sees a deleted plan), and the purge job skips the plan while a call is at work on it. `POST /encryption/deks` holds a live plan's row the same way: a copy that meets a delete is judged as a copy for a deleted plan, which never replaces one. A copy for a deleted plan holds the row too, so the purge can't remove the plan under it. That lookup also accepts a plan that has just become live: a copy that meets a restore waits for it and is added to the restored plan, under the rules for a deleted plan (add only, and only for one of the owner's active device keys).

One thing the gate can't undo: a download link issued before the delete stays valid until it expires (up to one hour).

---

## 4. Limits

- A deleted plan holds no plan slot. A user at their plan limit can delete a plan and create another.
- Its entries, wishes, files and storage are not counted in the pooled account limits.
- Restore re-checks the plan limit only (see above).
- An account can have at most 10 deleted plans in their recovery window at a time (`MAX_PLANS_IN_RECOVERY_WINDOW`). Deleting one more live plan answers `409` (`DeletedPlansLimitException`, code `deleted_plans_limit_reached`) with a message for the user: they have 10 recently deleted plans, and each is removed for good 30 days after it was deleted.
  - Why: a deleted plan keeps everything in it and counts toward no limit, so without a cap, creating and deleting plans in a loop would store without bound.
  - Counted under the per-user lock, so two deletes at once can't both take the last place.
  - Only plans still in their window count. Restoring one, or a window ending, makes room.
  - A repeated delete of an already deleted plan is still answered as before.

---

## 5. `GET /plans/me` and `isOriginalPlan`

App versions before multi-plan (1.4.0 and older) hold one key, and it belongs to the account's **original plan**: the oldest plan the account has ever had, counting deleted ones (ordered by `created_at`, then `id`).

`GET /plans/me` never hands such an app a different plan:

| State of the original plan | `GET /plans/me`                                          |
| -------------------------- | -------------------------------------------------------- |
| Live                       | Returns it                                               |
| Deleted, in its window     | `426`, code `app_update_required`                        |
| Restored                   | Returns it again                                         |
| Removed for good           | `426` from then on, whatever plans the account has later |

The `426` body has the same shape as an entitlement error: `{ "message": "Please update Legacy Made to keep using your plans.", "code": "app_update_required" }`.

The last row is what `users.plans_me_retired_at` is for. The purge job sets it in the same transaction that removes the account's oldest plan. Without it, the next-oldest plan would look like the original one.

**`isOriginalPlan`** tells newer apps the same thing. An app upgraded from 1.4.0 must try its old key on the original plan only.

- On every plan returned to its owner: `GET /plans`, `GET /plans/deleted`, `GET /plans/me`, and the create, update, delete and restore answers.
- True for at most one plan: the original plan, while `plans_me_retired_at` is null. It stays true on that plan while it is in its window (so it shows in `GET /plans/deleted`, and no live plan has it).
- False on every plan once the original plan was removed for good.
- An account whose first plan was created by a multi-plan app still has it true on that plan: it is the oldest.
- Not on a trusted contact's view of a shared plan. It would say something about the owner's other plans.

`/plans/me`, the purge job and the flag all read the oldest plan through `readOriginalPlanStateInTx` (`src/plans/original-plan.ts`), in one statement, so they can't disagree.

---

## 6. The purge job

`PlanPurgeService.purgeExpiredPlans` runs in the API process once a day at 04:00 server time.

For each plan whose window has ended:

1. **Short transaction.** Lock the plan row with `FOR UPDATE SKIP LOCKED`, check the plan is past its window (database clock) and read its files and their thumbnails. A plan whose row is held, by a restore, a key-copy change (`PUT` or `DELETE /encryption/deks`) or another instance, is skipped. The lock ends with this transaction.
2. **No transaction.** Delete the stored objects. Each delete gives up after 30 seconds (`STORAGE_DELETE_TIMEOUT_MS`), so a hung storage request can't stall the run.
3. **Short transaction.** Lock the owner's user row (`FOR NO KEY UPDATE SKIP LOCKED`), then claim the plan row with `FOR UPDATE SKIP LOCKED`, checking the window again. A plan whose owner's row or own row is held is skipped. The user row comes first because deleting the owner's account takes the two in that order; taking the plan row first could deadlock with it. (`UsersService.deleteUser` locks the user row before it marks the account's file rows, for the same reason.) Then:
   - if the plan is the account's oldest, set `users.plans_me_retired_at`;
   - if the plan had a Legacy Made recovery (escrow) copy, record an `escrow_revoked` event with `{ planId, reason: 'plan_purged' }`;
   - delete the plan's file rows. They don't cascade, and `files_parent_or_deleted_check` refuses to remove an entry, wish or message that still has an unmarked file;
   - delete the plan row. The database cascades to entries, wishes, messages, progress, the activity log, trusted contacts and key copies.

**Files and `files.deleted_at`.** Deleting a plan does not mark its files as deleted. `DeletedFilesPurgeService` removes marked files after 25 days, which is before the plan's 30-day window ends, so a marked plan could come back without its files. The plan's own purge removes them instead. Files that were deleted before the plan was keep their own mark.

No transaction or row lock is held while storage is called. A stalled storage request would otherwise leave a transaction idle until the database ended the session.

Deleting the objects before the rows is safe because a plan that step 1 found past its window can never be live again:

- `deleted_at` is written only by delete and restore.
- A restore locks the plan row and then checks the window. Step 1 takes the same lock (`FOR UPDATE SKIP LOCKED`) for its check. So a restore that began inside the window and hasn't committed holds the row, and step 1 skips the plan; a restore that comes later gets the row after step 1 and is refused.
- Nothing can add a file to a deleted plan, so the files read in step 1 are all of them.

Failure handling:

- A storage failure leaves every row of the plan for the next run. Objects already deleted stay deleted; deleting a missing object is not an error.
- Several API instances can run the job at once. They may delete the same objects, which is harmless; each plan row is removed by one of them.
- The job never waits for the plan's row or its owner's user row. A plan is counted as `skipped` and left for the next run when its row is held (a restore, a key copy being added, replaced or removed, another instance) or its owner's user row is (a device key being deleted, a profile update from Clerk, the account being deleted, another instance removing one of the owner's plans). Its stored objects may already be gone by then, which the next run doesn't mind.
- Removing the plan's rows in step 3 can still wait briefly for another transaction that holds one of them: a device key being deleted or deactivated (it removes key copies), or a trusted contact's account being deleted (see Known gaps). Such a wait lasts as long as that one request.
- One plan failing doesn't stop the others.
- Each run logs `deleted_plans_purged` with `purged`, `skipped` and `failed` counts. A failed plan logs `deleted_plan_purge_failed` with the plan id and the error, which also goes to Sentry.

A restore can't bring back a plan the purge has started on, and the purge never starts on a plan a restore holds: the two take the same row lock before they check the window. A plan past its window is not restorable, whether or not its purge has finished or failed.

Nothing is emailed at purge time.

After a purge, a few things still name the plan's id and now point at nothing: older `key_recovery_events.details.planId` values, invitation links (they answer `404`), and download links issued before the delete (they fail once the object is gone).

**Monitoring.** The job checks in with the Sentry cron monitor `plan-purge` on every run, so a job that stops running, overruns, or fails as a whole (the due plans can't be listed) raises an alert.

**Turning it off.** Set `PLAN_PURGE_ENABLED=false` (default on). The daily run then does nothing and logs `deleted_plans_purge_disabled`. Plans past their window stay hidden and unrestorable; they are removed once the job is turned on again.

### Rolling back

If this release is rolled back after someone has deleted a plan, the older code doesn't know `deleted_at`: it shows the plan as live again, and people may add to it. Rolled forward again as it is, the plan would be hidden once more and later purged, along with what was added in between.

Before rolling forward again:

1. Set `PLAN_PURGE_ENABLED=false`.
2. Find the plans deleted before the rollback (`deleted_at IS NOT NULL`). If there are none, skip to step 4.
3. Clear `deleted_at` on those plans, so they stay live. Their owners can delete them again.
4. Deploy, check that no plan has a `deleted_at` from before the rollback, then remove `PLAN_PURGE_ENABLED` (or set it to `true`).

---

## 7. Emails

| When          | To                            | Template                                                                          |
| ------------- | ----------------------------- | --------------------------------------------------------------------------------- |
| Plan deleted  | Owner                         | `plan-deleted-owner.tsx`: what was deleted, and the date it can be restored until |
| Plan deleted  | Each accepted trusted contact | `plan-deleted-contact.tsx`                                                        |
| Plan restored | Each accepted trusted contact | `plan-restored-contact.tsx`                                                       |

- Sent after the change is committed. The delete or restore answers without waiting for the email provider.
  - One email at a time, with a short pause between two (`PLAN_NOTICE_EMAIL_GAP_MS`), so a plan with many contacts doesn't reach the provider as a burst.
  - Each send gives up after `EMAIL_SEND_TIMEOUT_MS`.
  - A failed email never changes the answer and never undoes the delete or restore. It is not retried.
  - One log line per round: `plan_notice_emails_sent`, or `plan_notice_emails_failed` (an error, so it reaches Sentry) with the plan id, how many failed, and who they were for as `owner` or `contact:<trusted contact id>`. No log line holds an email address.
  - The emails are sent from memory. A process that stops mid-round (a deploy, a crash) drops the ones not sent yet.
  - One plan's rounds go out in the order the changes were made: the emails for a restore wait for those of the delete before it. Other plans don't wait. The order is kept inside one API process, not between two.
- Contacts who get one: `access_status = 'accepted'` on that plan, with an account (`clerk_user_id` set).
- Pending, declined and revoked contacts get nothing. Neither does a contact who accepted and later deleted their account: their row stays `accepted` with `clerk_user_id` null.
- The contact emails are worded to be true for both kinds of contact: one who could open the plan (`immediate`) and one named to get access later (`upon_passing`). They say the whole plan was removed by its owner, never that the contact was removed from it.
- An owner whose account has no name is "the plan's owner" in the contact emails.
- A dependent plan's private name for its subject (`for_called_name`, such as "Mom") appears only in the email to the owner. Contacts see the subject's first name.
- The restore-by date in the owner's email is in the owner's time zone (`user_preferences.timezone`, UTC when unset).
- A repeated delete or restore sends nothing, so two requests at once produce one round of emails.

---

## 8. Schema

Migration `0024_plan_delete.sql`:

- `plans.deleted_at` (nullable timestamp). Null means live.
- `users.plans_me_retired_at` (nullable timestamp). See section 5.
- The one-self-plan-per-account unique index now covers live plans only (`WHERE plan_type = 'self' AND deleted_at IS NULL`), so a user can delete their own plan and start a new one. Restore checks for the conflict before the index would.

`DbService` checks the index definition after each boot, without holding up the start, and logs an error if it is missing or is the old one.

---

## 9. Known gaps

- **Emails are not retried.** A notice that fails, or is dropped because the process stopped mid-round, is not sent again (section 7).
- **Rate-limit counts live in memory** (section 2).
- **A key change can deadlock with its owner's account being deleted.** `POST`, `PUT` and `DELETE /encryption/deks` take the plan's row first and the key copies after; deleting the account reaches the same rows through the user (cascade), in another order. If they lock each other out, Postgres ends one of them: the key change answers `500` for an account that is going away, or the account-deletion webhook answers `500` and Clerk sends it again.
- **A recovery copy replaced during a restore can answer `404` once.** A `PUT` of a deleted plan's recovery copies that arrives while the plan is being restored first sees it as deleted, waits for the restore, and then finds a live plan where it looked for a deleted one. Nothing is changed; the same call sent again works on the live plan. (A `DELETE` in the same spot waits and then removes the live plan's recovery copies. A `POST` adds its copy to the live plan, or answers `409` where the live plan already holds a copy for that key, which it would have replaced had it arrived a moment later. The copy it leaves is for the same key.)
- **A purge can deadlock with a trusted contact's account being deleted.** The lock order in section 6 covers the owner's account, not a contact's. Removing a plan and deleting a contact's account both reach the plan's activity log, trusted-contact rows and key copies, and the entries, wishes and messages the contact last changed (`modified_by` is cleared), in different orders. Most often one just waits for the other. If they lock each other out, Postgres ends one of them: the purge counts the plan as `failed` and the next run removes it, or the account-deletion webhook answers `500` and Clerk sends it again. Nothing is left half done, because each runs in one transaction.
