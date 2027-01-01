# Legacy Made — Security & Encryption Reference

_Internal Reference Document — Backend/API Focus_

---

> **Purpose:** This document defines Legacy Made's security architecture and end-to-end encryption implementation. Part One covers the strategic context. Part Two is the authoritative technical reference for the backend implementation, reflecting the current state of the codebase.

---

# PART ONE — Strategic Overview

---

## 1. Why Security Is Central to Legacy Made

Legacy Made asks people to share the most sensitive information of their lives — financial accounts, legal documents, digital access details, and personal messages intended for people they love. This is not productivity data or social content. It is irreplaceable, deeply personal, and consequential in ways that extend beyond the user's own lifetime.

As an early-stage startup with a small team and no established reputation, Legacy Made cannot rely on brand trust or institutional credibility to reassure users. The security architecture itself must carry that weight. Users need to know — not just believe — that their data is truly theirs.

The decision to implement end-to-end encryption from the outset, rather than retrofitting it later, reflects both a product conviction and a practical reality: it is far simpler to build correctly now than to migrate thousands of users' data to an encrypted architecture later.

---

## 2. Core Security Principles

| Principle                        | Description                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Data belongs to the user**     | Legacy Made's servers store encrypted ciphertext. Without the user's key, the data is meaningless — including to Legacy Made.    |
| **Encryption covers everything** | All personal data — text fields, images, documents, and video — is encrypted before it leaves the user's device.                 |
| **Transparency over trust**      | Where Legacy Made does hold keys (account recovery), users are given a clear, plain-language explanation before opting in.       |
| **No passwords stored**          | Users are guided to record where and how to find passwords, not the passwords themselves. Legacy Made is not a password manager. |
| **Architecture over promises**   | Security guarantees are built into the system design, not asserted in marketing copy.                                            |

---

## 3. What Is Encrypted

All personal user data is end-to-end encrypted. This includes:

- Text fields — names, account details, personal notes, wishes, and messages
- Documents — PDFs, scans, and any uploaded files
- Images — photographs and other image uploads
- Video — personal legacy messages and recordings

Encryption happens on the user's device before data is transmitted. Legacy Made's servers and storage infrastructure (Cloudflare R2, Neon) receive and store only encrypted bytes. No plaintext personal data ever resides on Legacy Made's servers.

Files carry an `isEncrypted` boolean flag in the database so the client knows whether decryption is required before rendering.

---

## 4. Media Storage

All media — images, documents, and video — is stored in Cloudflare R2. Video is stored as standard MP4 files and played back natively on device. No third-party video platform is used.

This decision was deliberate. Managed video platforms require server-side transcoding, which means decrypting video before processing — fundamentally incompatible with end-to-end encryption. Storing MP4 files directly in R2 preserves the encryption guarantee, eliminates a vendor dependency, and reduces ongoing cost.

---

## 5. Account Recovery

End-to-end encryption presents an inherent tension: if only the user holds the key, a lost key means permanently lost data. For a product whose purpose is ensuring critical information survives difficult circumstances, this would be an unacceptable failure mode.

Legacy Made addresses this through an optional, transparent account recovery program. Users who opt in allow Legacy Made to hold a securely stored recovery key that can be used to restore access to their plan if their device is lost and no other backup exists.

> **Important:** Opting into account recovery necessarily gives Legacy Made the technical ability to decrypt a user's data. This is explained clearly at the point of opt-in. Users who do not opt in retain complete zero-knowledge encryption — Legacy Made cannot access their data under any circumstances.

Users who do not opt into Legacy Made recovery are given two alternative backup options:

- **Downloadable key file** — a file the user saves somewhere safe, such as a password manager or secure physical location.
- **Recovery phrase** — a human-readable sequence of words (similar to a crypto wallet) that can be used to restore access.

---

## 6. Multi-Device Access

Users may access Legacy Made across multiple devices. Each device generates its own key pair — keys are not copied between devices.

- **If account recovery is enabled** — the new device retrieves and decrypts the user's DEK via the KMS recovery mechanism. The process is seamless and requires no action from the user beyond authenticating.
- **If account recovery is not enabled** — the user links devices via a QR code scan. The existing device and the new device exchange identifiers through a time-limited server-side session. The new device then generates its own key pair, registers it, and the existing device re-encrypts DEK copies for the new key.

**A lost or stolen device.** From another device, the user can report a device lost. Legacy Made then removes the copies of the plan keys it holds for the lost device. When the app has told the user so and they agreed, it also signs the user's other devices out, the lost one included, so that only the device the report was sent from stays signed in.

---

## 7. Trusted Contact Sharing

Legacy Made allows users to share selected information with trusted contacts — family members or designated individuals who should have access to some or all of the user's plan.

Sharing requires that the trusted contact has an active Legacy Made account. This is a deliberate design decision: sharing encrypted data requires an exchange of cryptographic keys, and that exchange requires both parties to be registered.

Once both parties have accounts, the key exchange happens automatically. The trusted contact does not need to be online at the same time — the encrypted access key waits on the server until the contact next opens the app.

If a trusted contact's access is revoked, their server-side DEK copies for that plan are deleted immediately. They can no longer decrypt any new or updated data. Data already accessed and cached on their device before revocation is outside Legacy Made's technical control — an inherent limitation of any sharing system.

---

## 8. Access Upon Passing _(Future Feature)_

The ability to deliver a user's plan to designated contacts after the user has passed is a planned future capability. It is not included in the current release.

When this feature is introduced, it will require Legacy Made to hold an escrow key for delivery — similar to the account recovery mechanism. The cryptographic architecture already supports this via the per-plan escrow DEK type.

---

## 9. What Legacy Made Does Not Do

- Store passwords — users are guided to record locations and retrieval instructions instead
- Read user data — all content is encrypted before it reaches Legacy Made's infrastructure
- Use managed video platforms that require server-side decryption
- Offer SOC 2 certification at this stage — this is a future milestone tied to enterprise expansion

---

---

# PART TWO — Technical Implementation Reference

---

## T1. Stack Context

| Component          | Detail                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| **Database**       | Neon (PostgreSQL) with Drizzle ORM and Row Level Security                                                                   |
| **API**            | NestJS — all key management and DEK operations handled here; encryption/decryption happens on-device                        |
| **Auth**           | Clerk — OTP-based, passwordless. No stable secret for key derivation.                                                       |
| **Storage**        | Cloudflare R2 — images, documents, video (MP4). Presigned URLs for access control.                                          |
| **Mobile**         | Expo (React Native) — iOS Keychain / Android Keystore for secure enclave storage                                            |
| **Key Management** | AWS KMS (RSA_4096 asymmetric key for escrow, symmetric CMK retained for other uses) — holds Legacy Made's recovery key only |
| **Video**          | No managed platform. MP4 stored in R2, played natively on device.                                                           |

---

## T2. Encryption Primitives

### Symmetric Encryption — Content

All content (text, files, video) is encrypted with AES-256-GCM using a per-plan Data Encryption Key (DEK). AES-256-GCM provides both confidentiality and integrity — tampered ciphertext will fail to decrypt.

### Asymmetric Encryption — Key Exchange

Each user has one or more ECDH key pairs (P-256 curve). Public keys are stored server-side in Neon. Private keys live exclusively in the device secure enclave (iOS Keychain / Android Keystore) and never leave the device.

### Envelope Encryption — The Core Pattern

1. **Generate DEK** — a random 256-bit symmetric key, created client-side on first use, one per plan
2. **Encrypt content** — all user data encrypted with the plan's DEK using AES-256-GCM
3. **Encrypt the DEK** — DEK encrypted with recipients' public keys. Multiple encrypted copies exist per plan (see T5).
4. **Store** — encrypted content in R2 / Neon; encrypted DEK copies in Neon. Nothing plaintext.
5. **Decrypt** — device fetches encrypted DEK copy for the relevant plan, decrypts with private key from secure enclave, decrypts content with DEK.

---

## T3. Key Architecture

### Multi-Key Model

Each user can register multiple public keys. Each key has a server-assigned `keyVersion` and a `keyType`. A deleted key's version is never given to another key: the next version is one more than the highest among the user's current keys and the versions they have deleted (`users.key_version_floor` records the highest deleted version; deletes from before that column existed are not recorded). Setup, key registration and key deletion each lock the user's row first, so the rule holds when those requests run at the same time. Device linking names the new device by its key version, so a reused version would let another session put its own key where a deleted device's key was.

| Key Type   | Purpose                                                                   |
| ---------- | ------------------------------------------------------------------------- |
| `device`   | Generated on a specific device, stored in that device's secure enclave    |
| `recovery` | Offline backup key (downloadable file, recovery phrase, password manager) |

Keys also carry an optional `deviceLabel` (e.g. "iPhone 15") for user-facing identification.

### Per-Plan DEK Isolation

Each plan has its own DEK. Encrypted DEK copies are scoped to `(planId, ownerId, recipientId, keyVersion, dekType)`. This means:

- Revoking a contact from Plan A does not affect their DEK copies for Plan B
- A device key version has its own DEK copy for each plan that device has unlocked
- A device has no copy for a plan until it has received that plan's DEK: a plan created on one device has a copy for that device only, and the owner's other devices get theirs by device linking or a recovery method

### Plans After the First

A user can own several plans: at most one of their own (`plan_type = 'self'`) and plans they manage for other people (`plan_type = 'dependent'`). Each has its own DEK.

- `POST /plans` creates a plan. When the account has active device keys, the request must carry `deks`: the new plan's DEK wrapped for at least one of them (`{ encryptedDek, keyVersion }`), in practice the creating device's own key. Each copy must be for a different active device key. The plan and its copies are inserted in one transaction and the plan starts with `e2ee_enabled = true`, so no plan exists whose key lives only on one device's local store.
- The app sends a copy for the creating device only. The list of an account's device keys is not proof that each key belongs to the owner: any signed-in session can register one (device linking registers the new device's key before the code is confirmed). A device therefore wraps a plan's DEK only for its own key, and the owner's other devices get a new plan's key the way they get any plan's key: device linking confirmed with the code, Legacy Made recovery, or the recovery document. The recovery document needs something only the owner holds (the 12 words). Device linking needs a device that already has the key and the code shown on the new one; its limits are listed under T6. Legacy Made recovery is different by design: when the owner has turned it on for a plan, a signed-in session is enough to get that plan's key back (`POST /encryption/recovery`), and each use sends the owner a security email.
- When the account has no active device key, the request carries no `deks` (an empty array counts as none; sending copies is a `400`). The plan is created without a key and the client sets one up afterwards:
  - Run the First Launch Flow below for that plan. It works whether the account has no keys at all (the first plan) or keys but no active device key (for example only a recovery key, or every device key deactivated).
- `POST /encryption/deks` lets a signed-in session store a `device` copy under any positive `keyVersion`, whether or not the account has a key at that version, and the server can't tell which key a copy wraps. A copy on the server is therefore not proof of who made it:
  - The app checks a key it didn't already hold against the plan's encrypted items before keeping it, and refuses one that opens none of them. This protects a device upgrading from a version before multi-plan: the key it already holds wins over a different server copy as long as it opens one of the plan's items.
  - The check is not authentication. Item `metadata` is opaque to the server, so the same signed-in session can also add an item encrypted under its own key, and a device with no key of its own for the plan would then accept that key. A plan with nothing encrypted yet can't be checked at all.
  - Closing this needs devices to confirm each other (a copy signed by a device the owner already trusts). That is not built.
- A create that races a device being deactivated can leave a plan whose only copy is for the deactivated key. The owner then restores the plan with a recovery method, like any plan no active device holds.
- That is the whole guarantee: a plan created without `deks` has no key until the client adds one, and a device key registered later gets its copy through the usual `POST /encryption/deks` flow.
- Recovery-document and escrow copies for the new plan are added afterwards with `POST /encryption/deks` and `POST /encryption/escrow`. A recovery document made before the plan existed doesn't cover it.
- `GET /plans/me` (app versions before multi-plan) always returns the user's **oldest** plan. Those versions keep one DEK per device, so the plan they see must not change when the user adds a plan from a newer app.
- It never changes when that plan is deleted either. `GET /plans/me` then answers `426` (`app_update_required`) instead of handing over a plan the device has no key for, and every plan returned to its owner carries `isOriginalPlan`, true only for that oldest plan. An app upgraded from a single-plan version tries its old key on that plan and no other. See Deleted Plans below.

### Deleted Plans

An owner can delete a plan. It then has a 30-day recovery window before it is removed for good. The full rules are in [`plan-deletion.md`](plan-deletion.md); this is what matters for keys.

- **During the window the copies stay.** Every DEK copy of the plan (device, contact, recovery, escrow) stays stored, so a restore brings the plan back with the same keys. The owner's `recovery` copies are the exception: they follow the recovery document (below).
- **The plan is invisible.** No route returns its key copies: `GET /encryption/deks` and `GET /encryption/deks/mine/:ownerId` leave them out, and setup, escrow, recovery and the plan status routes answer as they do for a plan that isn't there. Legacy Made recovery can't be run on a deleted plan. `POST`, `PUT` and `DELETE /encryption/deks` are refused the same way, with the two exceptions below.
- **The owner can add their own copy, and only add.** While the window is open, `POST /encryption/deks` stores a `device` or `recovery` copy the owner sends for themselves (`recipientId` is the owner).
  - A copy already stored for that key (same type and key version) is never replaced: the call answers `409`. On a live plan the same call replaces the copy.
  - The copy's `keyVersion` must be one of the owner's active device keys (a recovery copy carries the key version of the device that saved it). Any other version answers `400`.
  - A `contact` copy, a copy for another recipient, a caller who isn't the owner, and a plan past its window all answer `404 Plan not found`, as for a plan that doesn't exist.
  - No read returns the added copy until the plan is restored. The response is the row the call inserted, never one that was already stored.
  - `POST /encryption/escrow` stays refused, and re-checks the plan in the transaction that stores the copy, so a plan deleted while KMS verifies the ciphertext gets no escrow copy.
- **The owner's recovery copies follow the recovery document.** While the window is open, `PUT /encryption/deks` replaces the plan's `recovery` copies and `DELETE /encryption/deks?dekType=recovery` removes them.
  - Why: a recovery copy opens with one recovery document only. Without this, a document made or removed during the window would leave the old copy in place, and a restore would bring it back as if the plan were covered.
  - `recovery` only, with the owner as recipient, and each `keyVersion` one of the owner's active device keys (`400` otherwise). A `PUT` naming any other type or recipient, and a `DELETE` of any other type, answer `404 Plan not found`. Device, contact and escrow copies are never replaced or removed this way.
  - A caller who isn't the owner, and a plan past its window, get no change.
  - No read returns the new copy until the plan is restored.
- **A plan can't be deleted in the middle of a key change.** `POST`, `PUT` and `DELETE /encryption/deks` hold the plan's row (`FOR SHARE`) from their check of the plan until the copies are changed. A delete that got there first is waited for, and the plan is then treated as deleted. The purge job skips a plan whose row is held. A `POST` for a deleted plan that meets a restore waits for it and adds its copy to the restored plan (see `docs/plan-deletion.md`).
- **The gate is in the services, not in RLS.** RLS policies are unchanged and don't look at `plans.deleted_at`; the owner (and an accepted contact) could still read the rows at the database layer. Every service query that decides what a request may see filters on `deleted_at`.
- **Key changes during the window skip the plan, unless the client sends them for it.** A device linked, a recovery document saved, or recovery turned on or off while the plan is deleted doesn't touch its copies on its own. The server can't make the missing copy: only a device that holds the plan's DEK can wrap it for the new key.
  - So a client that links a device should add the copy for each plan in `GET /plans/deleted` as well, with the add-only `POST /encryption/deks` above, while a device holding the DEK is at hand.
  - A client that saves a recovery document should send each deleted plan's new `recovery` copy with `PUT /encryption/deks`, and remove the `recovery` copies of any deleted plan it can't cover (it has no DEK for it) with `DELETE /encryption/deks`. A client that removes the document removes them for every deleted plan.
  - If it doesn't, the restored plan has only the copies it had when it was deleted. Adding the missing one afterward with `POST /encryption/deks` needs a device that still holds the DEK. If none is left, the plan can be opened only through a recovery copy made before the delete (recovery document or Legacy Made recovery).
  - Deleting or deactivating a device key removes the copies wrapped for that key for every plan, deleted ones included: the owner's `device` copies, and for a contact's key the `contact` copies shared with it. A recovery copy saved from that device stays: it is wrapped with the document's words, not the device key.
- **After the window** the purge job deletes the plan's stored files, then the plan row; its DEK copies go with it (cascade). If the plan had an escrow copy, an `escrow_revoked` event is recorded with `{ planId, reason: 'plan_purged' }`.
- **The original plan.** `GET /plans/me` and `isOriginalPlan` are pinned to the account's oldest plan, counting deleted ones. Once a purge removes that plan, `users.plans_me_retired_at` is set: `GET /plans/me` answers `426` from then on and no plan has `isOriginalPlan`. A single-plan app's key belonged to a plan that no longer exists, so it must never be tried on another.

### First Launch Flow

1. Client calls `POST /encryption/setup` with `{ publicKey, planId, encryptedDek, deviceLabel? }`
2. Server verifies the plan has no key yet: `409 Conflict` when it has any DEK copy or is already marked `e2ee_enabled`. Two devices racing to set up the same plan are serialized (setup locks the user's row first), so exactly one wins; the other gets the `409` and must obtain the plan's DEK through recovery or device linking instead of uploading its own.
3. Server atomically stores the owner's DEK copy and, unless this public key is already registered as an active device key, inserts the key (`keyType: 'device'`, next `keyVersion`: `1` for the account's first key, or the next unused version when the account deleted every key it had). A registered key is reused, so one device never gets two key rows.
4. Client is walked through backup options (escrow, downloadable file, or recovery phrase)

### Adding Subsequent Keys

1. Client calls `POST /encryption/keys` with `{ publicKey, keyType, deviceLabel? }`
2. Server locks the user's row (`SELECT ... FOR NO KEY UPDATE`), then reads the user's keys and `key_version_floor` to determine the next version
3. Server inserts the new key with the next `keyVersion` (see Multi-Key Model above; a deleted key's version is not reused)
4. Client is responsible for re-encrypting DEK copies for the new key version

### A First Key Without a Plan

A user can have an account and no plan: someone who was only invited as a trusted contact, or who deleted every plan. A plan's owner can only share the plan's DEK with a user who has a registered key, so such a user registers a device key on its own.

1. Client calls `POST /encryption/keys` with `keyType: 'device'`
2. Server waits for the user row (it can lag sign-up) with no transaction open, then locks the user's row and inserts the key as `keyVersion: 1` (or the next unused version when the account deleted every key it had). Every key registration for a user takes that lock, so two registrations can't pick the same version.
3. A recovery key as the first key is refused (`404`)
4. When that user later starts a plan from an app with multi-plan support, the account has an active device key, so `POST /plans` must carry `deks` (see Plans After the First).
5. An app version from before multi-plan gets its plan from `GET /plans/me` (no DEK) and calls `POST /encryption/setup`. Setup is allowed for a plan that has no DEK copy and isn't marked encrypted, even when the account already has keys. A device whose public key is already registered keeps its key version; any other device gets the next one. The plan gets its first DEK copy. Setup answers `409` for a plan that is already set up.

### Key Deletion

`DELETE /encryption/keys/:keyVersion` removes a **device** key, retires its version (it raises `users.key_version_floor` in the same transaction, under the user's row lock that key registration also takes) and removes the DEK copies wrapped for it: the user's own `device` copies in the same transaction, then the `contact` copies other plan owners shared with that key. A recovery-document copy saved from that device is kept (it is wrapped with the document's words, not the device key). `PATCH /encryption/keys/:keyVersion/deactivate` removes the same copies and keeps the key row, marked inactive. Only `keyType: 'device'` keys can be deleted via this endpoint — recovery keys are managed through the DEK endpoints (`DELETE /encryption/deks`). Returns 404 if the key version does not exist or is not a device key.

### Key Rotation

There is no server-side "rotate" operation. Rotation is a client-side workflow: delete old key, register new key, re-encrypt DEK copies. This keeps the server stateless with respect to rotation semantics.

### Reporting a Device Lost

`PATCH /encryption/keys/:keyVersion/deactivate` is what the app's "Report Lost" calls, from a device other than the lost one. It is rate-limited like key registration (3 per second, 10 per minute).

The body decides how far it goes:

| Body | What happens |
|---|---|
| `{}` or none (app versions before 1.5.0) | The key is deactivated and its DEK copies are removed. Nobody is signed out. |
| `{ "signOutOtherDevices": true }` | The user's other devices are signed out first, then the same. |

The app may send `signOutOtherDevices: true` only after it has told the user that their other devices will be signed out, and the user agreed. Anything but a boolean in that field is refused with a 400.

With `signOutOtherDevices: true`, `LostDeviceService.reportLost` runs three steps:

1. **Check the key.** It must be one of the caller's active device keys. Otherwise the request is refused (404, 400, or 409 for a key already deactivated) and nobody is signed out.
2. **End the other sessions.** Every `active` or `pending` Clerk session of the user is revoked, except the one the request came from (the session token's `sid` claim, which `AuthGuard` puts in CLS as `sessionId`). If that session is itself no longer live, the request is refused with a 401 and nothing is changed.
3. **Deactivate the key** and remove the DEK copies wrapped for it (see Key Deletion).

Things to know when sessions are ended:

- **Every other device is signed out, not only the lost one.** Nothing ties a Clerk session to a device key: the app does not send its key version with a request. A third device keeps its key and its DEK copies, and has to sign in again.
- **Signing in again on a signed-out device can fail until the app is restarted.** Seen in December 2026 on Android with `@clerk/expo` 3.1.5 (app versions up to 1.4.x): the sign-in succeeds at Clerk, then the app returns to the welcome screen. Clerk's native SDK still holds the ended session, and the Clerk provider makes it the active session again, which clears the new one. Closing and reopening the app fixes it. iOS was not checked.
- **A signed-out device can still call the API for about a minute.** `AuthGuard` verifies session tokens without calling Clerk, and a token lives for 60 seconds (plus Clerk's 5 seconds of clock allowance). After that the device cannot get a new token, and the app returns to the sign-in screen.
- **Report Lost itself does ask Clerk.** Step 2 refuses a caller whose session has ended. Without that, a device that was just reported lost could use its last token to report the owner's device in return, and stay the one signed in.
- **What the lost device keeps.** Deactivating the key removes the server's copies of the plan keys. A plan key the device had already unwrapped is still in its secure storage. Once signed out it cannot fetch any data to decrypt with it.
- **A device that is offline** is signed out the next time it reaches Clerk. While it is offline it cannot reach the API either, so it can show only what it had already loaded.
- **If Clerk cannot end the sessions** (an error, or no answer within 10 seconds), the request fails with a 503 and the key stays active, so sending it again does both steps. Some of the other sessions may already have been ended, and a revocation still on its way to Clerk when the 10 seconds run out can still finish. Sessions are ended before the key is deactivated for this reason: the other order could leave a deactivated key, which a second try refuses with a 409, and a lost device still signed in.
- **An account with more than 10,000 sessions on record** (ended ones included) gets the 503 every time. The listing reads until Clerk returns an empty page and gives up after 21 requests, which is 10,000 sessions at Clerk's 500 a page, instead of guessing which sessions are live.
- **If the request carries no session id**, no session is ended (there would be no telling which one to keep), the key is still deactivated, and an error is logged.
- **Two reports at the same moment.** The key check and the deactivation are separate transactions. Two reports of the same key can both end sessions. The second usually gets the 409; when both pass the deactivation's own check before either commits, both answer 200, with the same result. Two devices that report each other at the same moment can sign each other out.
- **A sign-in that lands while a report runs** (after the sessions were listed) is not ended by it.
- **Not covered:** a key deactivated before this shipped, or without `signOutOtherDevices` (its session was not ended then), and the lost device's push token, which stays registered until it stops working.
- **Either device can report the other.** Whoever holds a signed-in device can report the owner's other devices lost, which now also signs the owner out of them. The owner signs in again with their credentials; getting the plan keys back onto a reported device needs device linking, escrow or the recovery document.

Clerk facts this relies on, checked against the development instance in December 2026 (`@clerk/backend` 3.36.2):

- `sessions.getSessionList({ userId })` returns the user's sessions in every status, ended ones included.
- Its `status` filter has no `pending` value. Sent one, Clerk ignores the filter and returns every session, so the live sessions are picked in code.
- `sessions.revokeSession` on a session that is already revoked succeeds.
- `revokeSession(id, { resetDeviceTrust: true })` would also make Clerk treat the device as new at its next sign-in. It is not used: the lost device's session cannot be told from a third device's, so every device the user owns would be challenged.

---

## T4. Key Backup & Account Recovery

Three backup mechanisms are available, presented to the user during onboarding:

### Option A — Legacy Made Escrow (Optional Opt-In)

The client fetches the KMS RSA_4096 public key via `GET /encryption/escrow/public-key`, encrypts the DEK locally using RSA-OAEP-SHA256, and sends the ciphertext to the server via `POST /encryption/escrow`. The server stores the ciphertext directly in Neon as a DEK copy with `dekType: 'escrow'` and `keyVersion: 0`. The server never sees the plaintext DEK during enrollment — only during recovery (when KMS decrypts with the private key that never leaves hardware).

**Disclosure shown to user at opt-in:**

> _"Enabling Legacy Made account recovery allows us to decrypt and retrieve your plan data if you lose access to all your devices. Your data is protected by industry-standard security practices and our recovery key is stored in a dedicated hardware security system. This is optional — you can use a personal backup instead."_

**Revocation:** Users can revoke escrow at any time via `DELETE /encryption/escrow?planId=<uuid>`. This deletes the escrow DEK copy and logs an `escrow_revoked` audit event. Once revoked, Legacy Made can no longer decrypt the user's data for that plan via KMS. The user is notified by email.

**Recovery flow:**

1. Client calls `POST /encryption/recovery` with `{ planId, newPublicKey }`
2. Server logs an `escrow_recovery_initiated` event (IP, user agent)
3. Server fetches the escrow DEK copy for the plan, decrypts via KMS
4. Server returns the DEK plaintext over TLS
5. Server logs an `escrow_recovery_completed` event and sends an email notification to the user
6. Client re-encrypts the DEK with the new public key and stores it via `POST /encryption/deks`

All recovery events are auditable via `GET /encryption/recovery/events`.

### Option B — Downloadable Key File

The private key is exported (wrapped / encrypted with a user-chosen PIN) and saved as a file. The user stores this file somewhere safe. Legacy Made never receives or stores this file. The key is registered server-side with `keyType: 'recovery'`.

### Option C — Recovery Phrase

The private key is encoded as a BIP-39 compatible word list (12-24 words). The user writes this down and stores it physically. On recovery, the phrase is entered into the app to reconstruct the private key. The key is registered server-side with `keyType: 'recovery'`.

---

## T5. Multi-Recipient Encryption & Trusted Contacts

The DEK architecture naturally supports multiple recipients. For each party who should have access to a plan's content, encrypted copies of the plan's DEK are created — one per recipient key version.

### What Is Stored Server-Side

| Data                                        | Stored Server-Side? | Encrypted?                                |
| ------------------------------------------- | ------------------- | ----------------------------------------- |
| Content (text, files, video)                | Yes — R2 / Neon     | Yes — AES-256-GCM with plan DEK           |
| DEK (owner's copy, per key version)         | Yes — Neon          | Yes — with owner's public key             |
| DEK (trusted contact copy, per key version) | Yes — Neon          | Yes — with contact's public key           |
| DEK (escrow copy)                           | Yes — Neon          | Yes — with KMS recovery key               |
| User's public keys                          | Yes — Neon          | No — intentionally public                 |
| User's private keys                         | No                  | Device secure enclave only                |
| File `isEncrypted` flag                     | Yes — Neon          | No — metadata needed for client rendering |

### DEK Types

| `dekType`  | Description                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `device`   | Plan DEK encrypted with one of the owner's device public keys. One per device key version.                                   |
| `recovery` | Plan DEK wrapped with a key derived from the recovery document's words. Carries the key version of the device that saved it. |
| `contact`  | Plan DEK encrypted with a trusted contact's public key. One per key version per contact.                                     |
| `escrow`   | Plan DEK encrypted with KMS. `keyVersion: 0`. One per plan (if opted in). Created only via `POST /encryption/escrow`.        |

> **Note:** The `POST /encryption/deks` endpoint accepts `device`, `recovery`, and `contact` types only. Escrow DEKs are exclusively managed through the `POST /encryption/escrow` endpoint to enforce KMS encryption.

### Sharing Flow

1. Plan owner's client fetches the contact's public keys via `GET /encryption/keys/:userId`
2. Client decrypts its own DEK using the private key from secure enclave
3. Client re-encrypts the DEK with each of the contact's public keys
4. Client stores each copy via `POST /encryption/deks` with `dekType: 'contact'`
5. Contact's device fetches its DEK copies via `GET /encryption/deks/mine/:ownerId?planId=...`

### Access Revocation

When a plan owner revokes a trusted contact:

- The server deletes the `contact`-type DEK copies for that recipient **scoped to the specific plan** (`deleteDekCopyForContact` in `encryption.service.ts`, used by revoke, delete and decline)
- The copy is kept when the same account still has accepted access to the plan through another invitation: the copy belongs to the account, not to one invitation
- This covers an invitation that is still pending: the owner may have shared a copy with the invitee's existing account when sending it, and that account is found by the invitation's email
- The contact immediately loses the ability to decrypt any data for that plan
- DEK copies for other plans (if any) are unaffected
- DEK rotation on revocation is intentionally deferred as disproportionate to the risk at current scale

When a trusted contact self-revokes access:

- The server deletes their own `contact`-type DEK copies for that plan
- Same isolation guarantees apply

---

## T6. Multi-Device Linking

### Path A — Escrow Enabled

If the user has opted into Legacy Made recovery, the new device authenticates via Clerk, initiates recovery via `POST /encryption/recovery`, and receives the DEK plaintext. The new device generates its own key pair, registers it via `POST /encryption/keys`, and encrypts DEK copies for the new key.

### Path B — Escrow Not Enabled (QR Code Session)

Device linking uses a server-side signaling channel. No key material passes through the server.

1. New device registers its public key (`POST /encryption/keys`) and receives its `keyVersion`
2. New device creates a session: `POST /encryption/device-link/session` — returns a `sessionCode` (random 16-byte base64url, expires in 5 minutes)
3. New device deposits its identity (`userId` and `keyVersion`, not secret) into the session: `POST /encryption/device-link/deposit`, and shows the code
4. The user types the code into the existing device, which claims the session: `POST /encryption/device-link/claim`
5. Existing device looks up the public key at that `keyVersion` among the account's own active device keys, wraps each plan's DEK for it and stores the copies with `POST /encryption/deks`
6. New device polls `GET /encryption/deks` for copies at its key version and unwraps them

What the code does and doesn't prove:

- The code ties the existing device to a session of the same account and to a key version. It does not carry the new device's public key, so the existing device wraps for whatever key the server lists at that version.
- Key versions are never reused, so deleting the new device's key and registering another can't put a different key at the version the code names. The existing device then finds no key and links nothing.
- The new device accepts a `device` copy that appears at its key version. The server doesn't record who stored a copy, so this relies on the app's check against the plan's encrypted items (see Plans After the First) and has the same limit.
- Both remaining gaps close when devices confirm each other: the code or QR carries a fingerprint of the new device's public key, and copies are signed by the sending device. That is not built.

Expired sessions are cleaned up by a scheduled cron job (hourly).

---

## T7. AWS KMS Configuration

### Asymmetric Key (Escrow — RSA_4096)

| Setting            | Value                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| **Key type**       | Asymmetric RSA_4096, key usage ENCRYPT_DECRYPT                                                                 |
| **Algorithm**      | RSAES_OAEP_SHA_256                                                                                             |
| **Region**         | Configurable via `AWS_KMS_REGION` (default: `us-east-1`)                                                       |
| **Access control** | Dedicated IAM credentials scoped to the NestJS API only (`AWS_ACCESS_KEY_ID_KMS`, `AWS_SECRET_ACCESS_KEY_KMS`) |
| **Audit logging**  | All KMS operations logged to AWS CloudTrail                                                                    |

The public key is served to clients via `GET /encryption/escrow/public-key` (cached server-side for 24 hours). Clients encrypt DEKs locally with RSA-OAEP-SHA256. The private key never leaves KMS hardware — only used for recovery decryption.

### Symmetric Key (Retained)

| Setting          | Value                            |
| ---------------- | -------------------------------- |
| **Key type**     | Symmetric AES-256 CMK            |
| **Key rotation** | Enable automatic annual rotation |

The symmetric key (`AWS_KMS_KEY_ARN`) is retained for potential future uses but is no longer used for escrow operations.

### IAM Permissions

```json
{
  "Effect": "Allow",
  "Action": ["kms:Decrypt", "kms:GetPublicKey", "kms:DescribeKey"],
  "Resource": "<AWS_KMS_ASYMMETRIC_KEY_ARN>"
}
```

### Required Environment Variables

```
AWS_KMS_REGION=us-east-1
AWS_KMS_KEY_ARN=arn:aws:kms:us-east-1:ACCOUNT_ID:key/SYMMETRIC_KEY_ID
AWS_KMS_ASYMMETRIC_KEY_ARN=arn:aws:kms:us-east-1:ACCOUNT_ID:key/RSA_4096_KEY_ID
AWS_ACCESS_KEY_ID_KMS=...
AWS_SECRET_ACCESS_KEY_KMS=...
```

The RSA private key never exists in application code or the Neon database. All decrypt operations are API calls to KMS — the key material stays in AWS hardware.

### Development Key

A development environment can set `KMS_LOCAL_PRIVATE_KEY` (an RSA-4096 private key, base64 PKCS#8 DER) to run escrow and recovery without AWS. The API then encrypts and decrypts with that key in process, using the same algorithm, and logs a warning at startup.

- The key sits in the environment, so it protects nothing. Use it with made-up data only.
- With `NODE_ENV=production` the API refuses to start while it is set.
- `npm run stack -- up` generates one per environment (see `stack/README.md`).

---

## T8. Database Schema

### `user_keys` Table

Stores ECDH P-256 public keys. Each user can have multiple keys (one per device + recovery keys).

| Column         | Type            | Notes                                                                                       |
| -------------- | --------------- | ------------------------------------------------------------------------------------------- |
| `id`           | UUID PK         | Auto-generated                                                                              |
| `user_id`      | TEXT FK → users | Not unique (multi-key)                                                                      |
| `public_key`   | TEXT            | Base64-encoded SPKI public key                                                              |
| `key_version`  | INTEGER         | Server-assigned. A deleted key's version is not given out again (`users.key_version_floor`) |
| `key_type`     | TEXT            | `'device'` or `'recovery'`                                                                  |
| `device_label` | TEXT            | Nullable. e.g. "iPhone 15"                                                                  |
| `created_at`   | TIMESTAMPTZ     |                                                                                             |
| `updated_at`   | TIMESTAMPTZ     |                                                                                             |

**Indexes:**

- `UNIQUE(user_id, key_version)`
- `INDEX(user_id)`

**RLS policies:**

- Any authenticated user can SELECT (public keys are public by definition)
- Only the key owner can INSERT/UPDATE/DELETE

### `encrypted_deks` Table

Stores encrypted DEK copies. Per-plan isolation with multi-key support.

| Column          | Type            | Notes                                                |
| --------------- | --------------- | ---------------------------------------------------- |
| `id`            | UUID PK         | Auto-generated                                       |
| `plan_id`       | UUID FK → plans | Cascade delete                                       |
| `owner_id`      | TEXT FK → users | The plan owner                                       |
| `recipient_id`  | TEXT FK → users | Who this copy is for                                 |
| `dek_type`      | TEXT            | `'device'`, `'recovery'`, `'contact'`, or `'escrow'` |
| `encrypted_dek` | TEXT            | Base64-encoded ciphertext                            |
| `key_version`   | INTEGER         | Matches recipient's key version used to encrypt      |
| `created_at`    | TIMESTAMPTZ     |                                                      |
| `updated_at`    | TIMESTAMPTZ     |                                                      |

**Indexes:**

- `UNIQUE(plan_id, owner_id, recipient_id, key_version, dek_type)`
- `INDEX(plan_id)`
- `INDEX(owner_id)`
- `INDEX(recipient_id)`

**RLS policies:**

- Owner can manage all DEK copies (full CRUD); INSERT requires plan ownership (`userOwnsPlan`) to prevent orphaned DEKs for non-owned plans
- Recipients can SELECT their own copies

### `key_recovery_events` Table

Audit trail for all KMS recovery operations.

| Column       | Type            | Notes                                                                                                                                                                    |
| ------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`         | UUID PK         |                                                                                                                                                                          |
| `user_id`    | TEXT FK → users |                                                                                                                                                                          |
| `event_type` | TEXT            | `'recovery_key_registered'`, `'recovery_key_deregistered'`, `'escrow_recovery_initiated'`, `'escrow_recovery_completed'`, `'escrow_recovery_failed'`, `'escrow_revoked'` |
| `ip_address` | TEXT            | Nullable                                                                                                                                                                 |
| `user_agent` | TEXT            | Nullable                                                                                                                                                                 |
| `details`    | JSONB           | Nullable — e.g. `{ newPublicKey }`, `{ error }`, or `{ planId, reason: 'plan_purged' }` when a deleted plan with an escrow copy is removed for good                      |
| `created_at` | TIMESTAMPTZ     |                                                                                                                                                                          |

**RLS policies:**

- Users can SELECT and INSERT their own events only

### `device_linking_sessions` Table

Ephemeral sessions for QR-based device linking.

| Column         | Type            | Notes                                                   |
| -------------- | --------------- | ------------------------------------------------------- |
| `id`           | UUID PK         |                                                         |
| `user_id`      | TEXT FK → users |                                                         |
| `session_code` | TEXT UNIQUE     | Random 16-byte base64url                                |
| `payload`      | TEXT            | Nullable — encrypted payload deposited by source device |
| `status`       | TEXT            | `'pending'` → `'claimed'` → `'completed'` / `'expired'` |
| `expires_at`   | TIMESTAMPTZ     | 5 minutes from creation                                 |
| `created_at`   | TIMESTAMPTZ     |                                                         |

**RLS policies:**

- Users can only access their own sessions

### `files` Table — E2EE Addition

The existing `files` table includes an `is_encrypted` boolean (`default: false`) so the client knows whether a file's content requires decryption before rendering.

### `plans` Table — E2EE Addition

The existing `plans` table includes an `e2ee_enabled` boolean (`default: false`) that tracks whether E2EE has been activated for the plan.

`plans.deleted_at` (nullable) marks a plan its owner deleted. It is not part of any RLS policy; see Deleted Plans in T3.

---

## T9. API Reference

All endpoints are under the `/encryption` controller and require Clerk authentication.

### Setup & Keys

| Method   | Path                           | Body / Params                                       | Description                                                                                                                                                                                                             |
| -------- | ------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/encryption/setup`            | `{ publicKey, planId, encryptedDek, deviceLabel? }` | Atomic setup of a plan with no key. Stores the owner's DEK copy and registers the device key (or reuses it when already registered and active). 409 if the plan already has a DEK copy or `e2ee_enabled`. Rate-limited. |
| `POST`   | `/encryption/keys`             | `{ publicKey, keyType, deviceLabel? }`              | Register a key. A first key must be a `device` key (see A First Key Without a Plan). Server assigns next `keyVersion`. Rate-limited.                                                                                    |
| `DELETE` | `/encryption/keys/:keyVersion` |                                                     | Delete a device key and the `device` and `contact` DEK copies wrapped for it. A recovery-document copy saved from that device is kept. Recovery keys cannot be deleted here.                                            |
| `GET`    | `/encryption/keys/me`          |                                                     | Get all keys for current user. Returns array (empty if none).                                                                                                                                                           |
| `GET`    | `/encryption/keys/:userId`     |                                                     | Get another user's public keys. Returns array with `keyType` and `deviceLabel`.                                                                                                                                         |

### Encrypted DEKs

| Method   | Path                                            | Body / Query                                                                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ----------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/encryption/deks`                              | `{ planId, recipientId, dekType, encryptedDek, keyVersion }`                | Store/upsert a DEK copy. `dekType` must be `device`, `recovery`, or `contact`. On a deleted plan: add only, the owner's own `device` or `recovery` copy for one of their active device keys (see Deleted Plans).                                                                                                                                                                                                                                                                                                     |
| `PUT`    | `/encryption/deks`                              | `{ planId, newDeks: [{ recipientId, dekType, encryptedDek, keyVersion }] }` | Replaces the plan's DEK copies of the types sent, atomically: copies of each `dekType` in `newDeks` are deleted, then the new set is inserted. Copies of other types, and escrow copies, are kept. Every copy of a type sent is replaced, whatever its recipient or key version, so a caller that sends a type must send the full set for it. The app saves a recovery document this way, sending only the `recovery` copy. Rate-limited. On a deleted plan: the owner's `recovery` copies only (see Deleted Plans). |
| `GET`    | `/encryption/deks/mine/:ownerId`                | `?planId=<uuid>` (required)                                                 | Get my DEK copies from a specific owner for a plan. Returns array.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET`    | `/encryption/deks`                              | `?planId=<uuid>` (optional)                                                 | List all DEK copies I own. Optional plan filter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DELETE` | `/encryption/deks`                              | `?planId=<uuid>&dekType=<type>&recipientId=<string>&keyVersion=<int>`       | Delete DEK copies by type and plan. `recipientId` and `keyVersion` optional. On a deleted plan: `dekType=recovery` only (see Deleted Plans).                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`    | `/encryption/deks/status/:ownerId/:recipientId` | `?planId=<uuid>` (required)                                                 | Check DEK status. Returns `{ exists, deks: [{ dekType, keyVersion }] }`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### Escrow & Recovery

| Method   | Path                               | Body                       | Description                                                                                               |
| -------- | ---------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET`    | `/encryption/escrow/public-key`    |                            | Get KMS RSA_4096 public key (base64 SPKI/DER). Client uses this to encrypt the DEK locally. Rate-limited. |
| `POST`   | `/encryption/escrow`               | `{ planId, encryptedDek }` | Enable KMS escrow for a plan. Client sends RSA-OAEP ciphertext; server stores directly. Rate-limited.     |
| `DELETE` | `/encryption/escrow?planId=<uuid>` |                            | Revoke KMS escrow for a plan. Deletes escrow DEK copy. Logs event, sends email. Rate-limited.             |
| `POST`   | `/encryption/recovery`             | `{ planId, newPublicKey }` | Initiate recovery. Returns DEK plaintext. Logs event, sends email. Rate-limited.                          |
| `GET`    | `/encryption/recovery/events`      |                            | Get recovery audit history.                                                                               |

The three per-plan routes above (`POST` and `DELETE /encryption/escrow`, `POST /encryption/recovery`) and `PUT /encryption/deks` are called once per owned plan. Their rate limits are sized from the most plans an account can own (`MAX_PLANS_PER_ACCOUNT`), so one pass over every plan fits; raise them together if a tier ever allows more plans.

### Device Linking

| Method | Path                              | Body                                | Description                                                                 |
| ------ | --------------------------------- | ----------------------------------- | --------------------------------------------------------------------------- |
| `POST` | `/encryption/device-link/session` |                                     | Create linking session. Returns `{ sessionCode, expiresAt }`. Rate-limited. |
| `POST` | `/encryption/device-link/deposit` | `{ sessionCode, encryptedPayload }` | Deposit payload into pending session.                                       |
| `POST` | `/encryption/device-link/claim`   | `{ sessionCode }`                   | Claim session payload. Returns `{ payload }`.                               |

### Plan E2EE Status

| Method | Path                               | Description                 |
| ------ | ---------------------------------- | --------------------------- |
| `POST` | `/encryption/plans/:planId/enable` | Enable E2EE for a plan.     |
| `GET`  | `/encryption/plans/:planId/status` | Get E2EE status for a plan. |

### Rate Limits

| Endpoint Group                 | Short (per second) | Medium (per minute) |
| ------------------------------ | ------------------ | ------------------- |
| Setup, key registration        | 3 / 1s             | 10 / 60s            |
| Escrow public key              | 3 / 1s             | 10 / 60s            |
| Escrow enable/revoke, recovery | 1 / 10s            | 3 / 60s             |
| Device link session            | 3 / 1s             | 10 / 60s            |

---

## T10. Access Control — Layered Approach

Security is enforced at multiple independent layers. Bypassing one does not compromise the others.

| Layer                     | Description                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Layer 1 — Clerk Auth**  | All API requests require a valid Clerk JWT. No unauthenticated access to any endpoint.                                                                                               |
| **Layer 2 — RLS in Neon** | PostgreSQL Row Level Security restricts database reads to rows the authenticated user owns or has been granted access to. `app.user_id` is set via `SET LOCAL` in every transaction. |
| **Layer 3 — Signed URLs** | R2 media is never publicly accessible. All reads require a time-limited presigned URL generated by the NestJS API after auth checks pass.                                            |
| **Layer 4 — E2EE**        | Even if all prior layers were bypassed, all content is encrypted. Without the DEK, ciphertext is useless.                                                                            |
| **Layer 5 — KMS**         | The recovery key is held in AWS KMS hardware. It cannot be extracted — only used via authenticated API calls, all of which are logged to CloudTrail.                                 |

A deleted plan (see Deleted Plans in T3) is hidden by the API services, between layers 2 and 3. RLS does not hide it. New code that reads `plans`, or reads a plan's rows without going through `PlanAccessGuard`, must filter with `planIsLive()` (`src/plans/plans.constants.ts`) or ask `PlanAccessService`.

---

## T11. Module Structure

```
src/encryption/
  encryption.module.ts          # NestJS module (providers, controllers, exports)
  encryption.controller.ts      # All /encryption/* routes
  encryption.service.ts         # Key management, DEK operations, escrow, recovery
  kms.service.ts                # AWS KMS client wrapper (encrypt/decrypt only)
  local-kms.service.ts          # Stand-in for KMS in development
  device-linking.service.ts     # QR session management + cron cleanup
  lost-device.service.ts        # Report Lost: end other sign-in sessions, deactivate the key
  dto/
    setup-encryption.dto.ts     # First-launch setup
    register-public-key.dto.ts  # Additional key registration
    store-encrypted-dek.dto.ts  # DEK storage/upsert
    enable-escrow.dto.ts        # KMS escrow opt-in
    initiate-recovery.dto.ts    # Recovery initiation
    deposit-payload.dto.ts      # Device linking deposit
    claim-session.dto.ts        # Device linking claim
    index.ts                    # Barrel exports
```

`EncryptionModule` exports `EncryptionService` for use by other modules (e.g., trusted contacts DEK cleanup on revocation).

---

## T12. Known Limitations

### JavaScript String Immutability

During recovery operations, DEK plaintext is transiently present in server memory as JavaScript strings (from the KMS decrypt response and the HTTP response body). While `Buffer` instances are explicitly zeroed after use (`buffer.fill(0)`), JavaScript strings are immutable and cannot be deterministically overwritten — they persist in memory until garbage collected.

With the asymmetric escrow model, the server never sees plaintext during escrow enrollment (the client encrypts locally). Plaintext exposure is limited to recovery operations only.

This is a fundamental runtime limitation, not a code defect. The risk is mitigated by:

- TLS transport encryption for all request/response data
- Short-lived request contexts (strings are scoped to handler functions)
- Key material is only transiently present during recovery operations (not enrollment)
- Node.js GC typically reclaims short-lived strings quickly

### Trusted Contact Re-Invitation

When a previously revoked trusted contact is re-invited, their `clerkUserId` is preserved (not reset to null). This is intentional: it allows the plan owner's client to immediately set up an encrypted DEK copy for the contact without waiting for them to re-accept. The contact's `accessStatus` is reset to `'pending'`, so RLS policies (which check `access_status = 'accepted'`) still block data access until the contact formally re-accepts the invitation.

---

## T13. Deliberately Deferred

| Item                       | Notes                                                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **SOC 2 Certification**    | Deferred until product matures and enterprise expansion is prioritized.                                                       |
| **Password Storage**       | Not supported. Users guided to store location/hint only.                                                                      |
| **Access Upon Passing**    | Future feature. Architecture supports it via per-plan escrow DEK.                                                             |
| **DEK Rotation on Revoke** | Accepted limitation. Server-side DEK deletion is sufficient. Rotation adds significant complexity for marginal security gain. |
| **Video DRM**              | Not applicable — no managed video platform. MP4 in R2 with E2EE.                                                              |
