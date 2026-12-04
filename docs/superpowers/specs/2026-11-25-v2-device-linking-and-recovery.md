# v2 device linking, removal and recovery under the hub chain

**Date:** 2026-11-25 · **Base:** `origin/main` @ `417d525ac` · **Epic:** #2975 stages 2–3 (with #2974 stage 2)
**Issues:** #1972 (linking with fresh keys), #2496 (key binding and possession), #1295 and #1032 (recovery), #2963 addendum (the recovery link)
**Builds on:**
- the device-link protocol decision (`2026-10-10-device-link-protocol-decision.md`, #1027): roles, QR, rooms, the claim step, SAS, the §6.12 target payload, and "no private key ever leaves its origin";
- the v2 wire format (#2996): grants (§2.8), D13, D14 and D16;
- reader groups (#2961).

**Status:** SIGNED OFF by the operator, 2026-11-25: L1–L7 as recommended. §2 and §4 were then changed in
place by #3349, which amends decisions L1 and L3 (device keys): the new device's long-term keys are bound
to the QR (§4.1), not taken from a claim.

The 2026-10-10 decision fixed *how* a device links. This spec fixes what changes once records are
sealed to groups. It also settles the two questions the wire spec handed to #1972: how pilot
devices get an X-Wing encryption key, and what the provisioning channel seals with (D16).

---

## 0. Decisions at a glance

| # | Decision | Recommendation | § |
|---|---|---|---|
| L1 | What the payload adds | **Per-hub anchors.** The PUK is wrapped to the new device's X-Wing key, the one the QR's `d` binds (§4.1). Grants are not in the payload; they are rows the primary writes once `device_add` lands | 2 |
| L2 | Who may grant a user's new device | **The user's own linked device may grant any group epoch it holds legitimately, to its own user's devices.** This amends wire §2.8 check 3. No admin needs to be online for linking | 3 |
| L3 | The provisioning channel and D16 | **Keep the X25519 ECDH + SAS channel for authentication, and bind the new device's long-term keys to the QR.** Every secret inside it is wrapped to the new device's X-Wing key | 4 |
| L4 | Pilot devices' X-Wing key | **A new user-sigchain link, `device_kem`**, signed by the device itself and naming its X-Wing key. It comes before the hub's migration genesis | 5 |
| L5 | Key binding (#2496) | **Uniqueness, plus a possession signature in `device_add`.** No KEM challenge, because grants bind the owner (§6) | 6 |
| L6 | Removing a device | **Always rotate every group the user belongs to**, in every hub, whether the device was lost or retired | 7 |
| L7 | Recovery onto a new device | **Self-sealed data at once, through PUK grants.** Role groups follow from a pending grant by an online admin, shown as "waiting for an admin" | 8 |

---

## 1. What changes from v1

In v1, a linked device needed the PUK (#1972) and per-device hub-key envelopes (#1106). Under v2 it
needs:
- the PUK, for user-group epochs (rkind 2 grants, #2961 Model 1);
- **a grant for every group epoch the user is in, in every hub**: user groups, role groups and permission groups (#3025 E2);
- a **trusted anchor for each hub chain** (wire §5.7: "carried in the provisioning payload (#1972)").

Without the anchors, the new device would take its first hub head from the server, which is the
trust-on-first-use that #2963 §3 forbids.

---

## 2. L1: the payload — decided

*Amended by #3349 (§2, §4, device keys bound to the QR), effective once the K-E PR (#2975) merges.*

This section amends decisions L1 and L3 (device keys). The QR and the SAS authenticate only the new
device's **ephemeral** ECDH key. Its long-term Ed25519 signing key and X-Wing key had no authenticated
path to the primary, yet the primary signs `device_add` for them and wraps the PUK to the X-Wing key. A
relay that substituted them would have gone unnoticed. They now come from the room's `deviceKeys`, and
the primary uses them only after they match the QR's `d` (§4.1).

The §6.12 target bundle (decision §4.4) gains one field, and its PUK wraps change suite:

| Field | Content |
|---|---|
| `pukWraps` | the user's PUK, HPKE-wrapped under **X-Wing** to the X-Wing key in the room's `deviceKeys`, which matched the QR's `d` (§4.1), one per PUK generation still in use |
| `deviceAdd` | the mandatory, primary-signed user-sigchain `device_add`: the signing key and X-Wing encryption key from `deviceKeys` (matched to the QR's `d`), `format: 2`, and the new device's possession signature (L5), which the primary has verified first (§4.1) |
| `anchors` | **new:** `[{hub, seq, hash}]`, one per hub the user belongs to, taken from the primary's *verified* chain state |
| `userHead` | the user-sigchain head after `deviceAdd` |

**Grants are not in the payload.** After the SAS matches and the primary has verified the new device's
`pop` (§4.1), the primary appends `device_add` to the user chain. It then writes grant rows (wire §2.8) for every group epoch it
holds, addressed to the new device's key, under L2. The new device verifies each grant against its
anchors (checks 1–4). The payload stays small, whatever the number of hubs, and grants are audited
like all other grants.

**Never in the payload,** unchanged from the decision: any device's private key or seed, the PUK
unwrapped, or an optional authorisation proof.

---

## 3. L2: self-grants — decided

Wire §2.8 check 3 requires the granter's user to be able to *manage* the group. For a volunteer's
new phone, that means an admin must be online before the phone can read anything beyond the user's
own group, which is the availability regression #2961 §5 warns about.

**Amendment.** A grant is also valid when **all** of the following hold:
- `owner_user` equals the granter's user;
- `granter_device` is active in that user's chain at `granter_head`;
- the granter itself holds a valid grant for the same `(group, epoch)`;
- the recipient key is a device of that same user, so rkind = 1.

**Why it's safe.** The reader set doesn't change. Membership is per user (check 2), and the user
is already in the group. The new device is authorised by the user's own chain (check 1). The
granter can only pass on what it legitimately holds, and verifiers check that by finding the
granter's own valid grant. A compromised device could do this anyway, because it holds the secret.

**What it does not allow:** granting to another user, granting an epoch the granter doesn't hold,
or granting to the PUK or escrow.

---

## 4. L3: the provisioning channel and D16 — decided

*Amended by #3349 (§2, §4, device keys bound to the QR), effective once the K-E PR (#2975) merges.*

This section amends decisions L1 and L3 (device keys): §4.1 is new, and the bullets below say "the new
device's X-Wing key" where they used to say "claimed".

D16 says the room that carries device secrets "seals with X-Wing too".

**Recommended:**
- **Keep** the decision's X25519 ECDH + SAS for authenticating the two screens. The SAS is a human comparison of the ECDH transcript, and a KEM has no symmetric transcript to compare.
- **Every secret inside the bundle is wrapped separately** to the new device's X-Wing key, the one in `deviceKeys` that matched the QR's `d` (§4.1). That covers the PUK wraps, and anything secret added later.
- The outer AEAD carries `deviceAdd`, `anchors` and `userHead`, which are integrity-critical but not secret. They are signed or chain-verifiable anyway.
- A future quantum attacker who recorded the room learns the anchors and the link, both public-ish, and not the PUK.

**Alternative:** replace the ECDH with an X-Wing encapsulation and derive the SAS from the
encapsulation transcript. That is stronger on paper, but it is a new ceremony on four platforms for
data that isn't secret.

### 4.1 Binding the device's long-term keys to the QR

The QR and the SAS authenticate `ePK_n`, the new device's ephemeral ECDH key, and nothing else. The
long-term keys that `device_add` names and the PUK is wrapped to have to reach the primary through the
QR as well, because the QR is the only channel between the two devices that the relay cannot write to
(§6.4 of the protocol).

**Label.** `LABEL_DEVICE_LINK_KEYS = "llamenos:device-link-keys:v1"`, appended to the end of the label
registry (never inserted, never reusing a tombstone) with its wire snapshot regenerated.

**QR.** The target profile adds a REQUIRED parameter:

```
llamenos-link://provision?r=<roomId>&t=<token>&k=<b64url(ePK_n)>&d=<b64url(H(lp(utf8(L_DEVICE_LINK_KEYS)) ‖ lp(signingPk) ‖ lp(kemPk)))>
```

`H` is SHA-256 and `lp` is the wire spec's `u16be` length prefix. `signingPk` is the raw 32-byte Ed25519
key and `kemPk` the raw 1216-byte X-Wing key. `d` is unpadded base64url, 43 characters. A QR without a
well-formed `d` is a parse error. Manual entry transcribes `d` as well as `t` and `k`, and treats it
exactly as the QR's.

**Room.** The new device creates the room with `deviceKeys = {signingPk, kemPk, format: 2}` (hex) next
to `ephemeralPubkey`. The room message is called "device keys", never "claim": the claim stays the
primary's signed ephemeral key (§6.3.1 of the protocol).

**The primary, in order:**
1. Scan the QR and take `ePK_n` and `d` from it, never from the relay.
2. Fetch the room. Abort with **`link_device_keys_mismatch`** unless `H(…)` over the room's
   `deviceKeys` equals `d`. This happens **before any SAS is shown**. On abort nothing is posted,
   nothing is appended, and the room is abandoned.
3. Run the SAS ceremony as before.
4. After the SAS matches, the new device signs `pop` over `(user, signingPk, kemPk, format)` (L5) and
   posts it to the room. It takes `user` from the target-profile claim, which names it under the claim
   signature.
5. The primary verifies `pop` against the `deviceKeys` it already matched to `d`, failing with
   `chain_device_pop`, and only then appends `device_add` and posts the payload.

The new device, for its part, accepts the payload only if the `deviceAdd` in it names exactly the keys
it created.

**Rejected, and not to be built:** sealing the keys under a key derived from the SAS-attested secret,
after the SAS.

**Never:** a fallback to the relay's copy of `deviceKeys` or `ePK_n`; a link without `d`; a SAS shown
before the `d` check; a `device_add` before `pop` verifies.

**What this does not change:** the SAS length (6 digits vs. the 80-bit emoji SAS) is a separate
decision.

---

## 5. L4: giving pilot devices an X-Wing key — decided

> **Conditional on real data (operator, 2026-11-26).** `device_kem` exists only for devices that predate v2,
> ahead of a migration genesis (wire §3). With no real data before M2, the deployment is reset and
> **`device_kem` is not built, and is deleted where K-A already built it.** Its replacement:
> - **The first device's key comes from genesis.** `user_init` carries the device's X-Wing
>   `encryptionPubkey`, `format: 2` and `pop` (L5), exactly as `device_add` does for later devices.
>   No `device_add` can name the first device, so without this a single-device user's chain names
>   no X-Wing key and L1 has nothing to wrap the PUK to (wire §1.4, revised).
> - **A device's X-Wing key is fixed for its life.** It's created once, with the device, named in
>   `user_init` or by the primary's `device_add` from the device's `deviceKeys` (§2, §4.1), and the device stores
>   it; it's never redrawn at unlock. A linked device that drew a fresh key would hold a key the chain
>   doesn't name. Rotating a device key means removing the device and linking it again (L6). There is
>   no in-place replacement link, so the alternating-overwrite failure found in K-A's review can't
>   occur. Don't fix it by carrying a seed in the provisioning bundle.
>   **The device's backup carries its X-Wing seed** (#3053), next to the signing and X25519 seeds it
>   already holds. The backup is user-held and PIN-protected, and already holds this device's secrets,
>   so this changes nothing about what it's trusted with. A restore reconstitutes the same key the
>   chain names. **A backup without the X-Wing seed is refused** by name. It's never half-restored to
>   a device that authenticates but can't decrypt. Recovery then goes through L7 onto a new device
>   identity. Older backup versions hold only test data after the reset, so they aren't read.
>
> If real data exists when stage 1 lands, this section applies as written.

Pilot devices hold X25519 encryption keys (D16). Before their hub's migration genesis (wire §3.2),
each needs an X-Wing key that grants and headers can be sealed to.

```json
{ "type": "device_kem", "devicePubkey": "<ed25519, unchanged>", "format": 2,
  "encryptionPubkey": "<X-Wing pk hex>", "pop": "<ed25519 sig by this device>" }
```

- **Signed by the device itself,** not by the primary, because it is the device's own key rotation. It is valid only if that device is active in the user chain.
- The old X25519 key stays readable for format-1 data until the wire spec's cutover (§3.5), then is deleted on the device.
- A device that never comes online before genesis is left out of the genesis member's device set. It links again afterwards.
- The name `device_kem` matches the underscore style of the existing link types (`device_add`, `puk_epoch`).

---

## 6. L5: binding keys to their owner (#2496) — decided

#2496: a member can register another user's encryption key as their own device.

- **Possession signature.** `device_add` and `device_kem` carry `pop = Ed25519(newDeviceSigningKey, L_DEVICE_POP ‖ 0x00 ‖ H(lp(user) ‖ lp(signingPk) ‖ lp(encryptionPk) ‖ u16(format)))`. This proves possession of the signing key, and binds the encryption key to it and to the user.
- **Uniqueness.** The server enforces UNIQUE on signing keys and on encryption keys across all users. Clients refuse a user chain that reuses a key seen in another user's chain.
- **No KEM challenge.** A possession proof for the KEM key would need an extra round trip. It isn't needed. Suppose an attacker registers a victim's encryption key as one of the attacker's own devices.
  - Grants for the **attacker's** groups are then sealed to that key, with `owner_user` = the attacker (wire §2.8 binds the owner).
  - Only the victim holds the matching secret, so only the victim could open them. They would get the attacker's own access, which the attacker could share anyway.
  - The victim's grants still name the victim, and are sealed to the victim's devices.

  The attacker gains nothing, and uniqueness refuses the registration in any case.

---

## 7. L6: removing a device — decided

*Amended by #3352 (§7, §8, PUK rotation on removal), effective once the K-E PR (#2975) merges.*

A removed device holds every epoch secret its user had. That includes the user's PUK, which is the
recipient key of every rkind-2 grant of the user's user-group epochs (wire §2.8). Removing it is
therefore a removal from every group the user is in, and a rotation of the PUK before any group
epoch is created.

*This amends decision L6 (and L7): step order.* The first version had the remaining device append
`device_remove` and then a user-group `group_epoch`, and never rotated the PUK. The new epoch's rkind-2
grant would then have been sealed to a PUK that the removed device still holds, so the removed device
could open it (#3350).

1. The user's remaining device does these three things, **in this order**:
   1. It appends `device_remove` to the user chain.
   2. It appends `puk_epoch`: a new PUK generation, wrapped only to the remaining devices. Nothing is wrapped to the removed device.
   3. Then, **in each hub**, it appends a user-group `group_epoch` (`reason: device`), which it may sign as the subject user (wire §5.4). Its rkind-2 grant names the new `puk_generation`.

   If one removal flow removes several devices, all the `device_remove` links come first, then **one** `puk_epoch`. No user-group epoch is created between a `device_remove` and the `puk_epoch` that follows it. This holds for every removal path: a single removal, L7's "remove every other device" (§8), and the emergency lockdown that runs this removal.

   Verifiers enforce the order. A grant whose epoch was created after a removal, and which names a PUK generation from before it, is refused as `grant_stale_puk` (wire §2.8, rkind-2 freshness). An epoch created between a removal and the PUK rotation can never carry a valid PUK grant, so the order above is the only one that works.
2. **Role and permission groups** that the user belongs to get a new epoch, created by an admin client as an automatic pending job (#2961 §6). The hub shows "rotation pending" until it is done. Declared-sensitive tiers refuse writes to the stale epoch.
3. The user's next hub action references the post-removal user head, which closes D13's stale-signer window for that hub.

**Recommended: always rotate**, whether the device is reported lost or retired. Separating "retired
and wiped" from "lost" would rest on the user's word about a device nobody can inspect.

**Cost, stated (D16's estimate):** about 6 groups per hub per removal, run by admin clients. To that, add one `puk_epoch` per removal flow (not per hub) and one user-group epoch per hub, created by the user's own remaining device.

**Supersedes the revocation and lockdown cascade of EP02** (`2026-05-11-EP02-device-management-design.md`,
status `specced`, #3065). EP02 specifies removal as an orchestrated server transaction that rotates the
PUK and every per-hub hub key, with partial failure retried on next launch. That is the pre-v2 model;
this section governs. EP02's emergency lockdown (its D3) keeps its global scope and session
termination, and runs this removal for each of the user's other devices. EP02's other items (the
`/security/*` routes, device list and rename, sessions, passkeys, `security_events`, admin device
oversight, the user-role picker) are not affected. *Effective: on this spec's sign-off, 2026-11-25.*

---

## 8. L7: recovery onto a new device — decided

*Amended by #3352 (§7, §8, PUK rotation on removal), effective once the K-E PR (#2975) merges.*

The recovery link is wire D14: K-of-N approvals, a delay, and the emergency floor. After it lands:

- **Self-sealed data opens at once.** The recovered PUK opens rkind-2 grants for the user's user groups (#2961 Model 1).
- **Role and permission groups:** there is no surviving device to self-grant (L2), so an online admin client performs the pending grants automatically (#2961 §5). The user sees "waiting for an admin to finish setup", as a new member does.
- **Until the approvals are verified,** clients refuse to seal PUK or user-group epochs to the recovered device (wire addendum, unchanged).
- **Lost devices.** The recovery flow ends by offering to remove every other device of the user. Removal runs L6 in the same order: every `device_remove`, then one `puk_epoch`, then the user-group `group_epoch` in each hub. This is the default when the reason is "lost or stolen". *This amends decision L7: it names the step order, which the first version left to L6.*
  - **Who signs.** In L7 the removal is signed by the recovered device, including the `puk_epoch`. Its new PUK generation counts only in the hubs where that device is active (wire §2.8, as amended by #3348). It becomes usable in another hub when that hub approves the device, or when a `device_add` from an unscoped device widens it.
  - **Where the user-group epoch follows.** In each hub where the recovered device is active, the user-group `group_epoch` that follows names the new generation, and that link is also the hub's acknowledgement of the recovery (#3347).
  - **Where it does not yet.** In a hub where the device is not yet active, the user-group rotation waits for that hub's approval. Until then the stale generation stays refused there by `grant_stale_puk`, and nothing is sealed to the new one. An rkind-2 grant naming the new generation in such a hub is refused as `grant_puk_out_of_scope` (the PUK-scope check, built by the K-E PR in the same rkind-2 arm).
- **#1295 and #1032:** recovery is reachable from the login screen on every client, and the mobile recovery-group models come from the schema. Neither changes the protocol.

---

## 9. Contract surface and gates

**Full-stack PRs** (crate, protocol, worker, vectors, bindings **and every client**, in each PR; the
split by dependency is in the briefs on #2975). The contract they carry:
- the bundle schema with `anchors` and the X-Wing PUK wraps;
- `deviceKeys`, bound by the QR's `d` (§4.1), and the `pop` the new device posts after the SAS;
- the self-grant rule in the grant verifier;
- `device_kem`;
- the `pop` field and key uniqueness;
- the removal job (`device_remove`, then `puk_epoch`, then a user-group epoch per hub that names the new PUK generation, plus role-group pending rotation);
- the rkind-2 freshness check in the grant verifier (`grant_stale_puk`, wire §2.8), enforced by the server's grant verification and by every client's grant open;
- the recovery pending-grant path.

**Vectors:**
- a bundle, with the QR's `d` for fixed seeds (43 characters);
- a QR without `d`, and one with a 42-character `d`, both parse errors;
- a room whose `deviceKeys` were substituted by a different valid pair, refused with `link_device_keys_mismatch` even with the SAS forced to match;
- a valid `d` with a `pop` signed by another key, refused with `chain_device_pop`;
- a valid self-grant;
- a refused self-grant to another user, and a refused self-grant of an epoch the granter lacks;
- `device_kem`;
- a refused reused key;
- a removal that yields a new `puk_epoch` and then a new user-group epoch. Over a user chain of `user_init` (seq 1), `puk_epoch` generation 1 (2), `device_add` D (3), `puk_epoch` generation 2 (4), `device_remove` D (5) and `puk_epoch` generation 3 (6), the `group-grant.json` cases are:
  - `puk-grant-stale-after-removal`: an epoch created with `signerUserHead.seq = 6`, a grant naming generation 2. Refused, `grant_stale_puk`.
  - `puk-grant-between-removal-and-rotation`: an epoch created with `signerUserHead.seq = 5`, a grant naming generation 2 (the newest at that head). Refused, `grant_stale_puk`.
  - `puk-grant-fresh-after-removal` (positive): an epoch at head 6, a grant naming generation 3. Accepted, and it opens with generation 3's PUK.
  - `puk-grant-no-removal` (positive): an epoch at head 4, a grant naming generation 2. Accepted.

*Revised 2026-11-25 by operator decision.* The original heading said "Contract PR (one: crate, protocol,
worker and vectors)", with clients following. L1–L7 are unchanged.

**Gates (#2975):**
- **Stage 2:** a second device, linked end to end, reads data the first wrote, in every hub the user belongs to, **with no admin online**. A relay that substitutes the new device's keys is refused before any SAS is shown, on desktop, iOS and Android, and with no chain or payload change. A captured payload contains no private key and no seed, and putting one back turns the test red.
- **Stage 3:** recovery onto a new device works on all three clients. Other devices accept it from the chain alone. Its role-group access arrives from an admin's pending grant.
- **Shared with #2961:** a removed device can't read anything written after the removal.
- **Removal order, end to end** (worker, desktop, iOS and Android each run it):
  - `removal_rotates_puk_before_user_group_epoch`: remove device D from a user who belongs to two hubs, then assert:
    1. in the user's chain a `puk_epoch` follows the `device_remove`, and in each hub's chain the user-group `group_epoch` references a user head at or above that `puk_epoch`;
    2. D's PUK generation fails to open the new epoch's rkind-2 grant (`decryption_failed`);
    3. a grant naming D's generation for that epoch is refused (`grant_stale_puk`) by the server's grant verification and by the client's grant open.
  - `recovery_removal_rotates_puk_before_user_group_epoch`: the same three assertions after L7's "remove every other device", signed by the recovered device in its approving hub. Also assert (4): in a second hub that has not approved the recovered device, no user-group `group_epoch` names the new generation, and an rkind-2 grant naming it there gets `grant_puk_out_of_scope`.

---

## 10. Sign-off

The operator signed off L1–L7 on #2975 on 2026-11-25, every decision as recommended. Build briefs are on #2975.
