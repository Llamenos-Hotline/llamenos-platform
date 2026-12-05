---
title: Data Deletion
subtitle: How to request deletion of your Llámenos data and what happens when you do.
---

**Last updated: December 4, 2026**

Llámenos is developed by an EU-based organization. Under GDPR Article 17, you have the right to request erasure of your personal data. This page explains how to make that request and what is deleted, changed, or kept. It describes what the software does today.

---

## How to Request Data Deletion

You can request deletion of your account through any of the following methods:

### 1. In-app (self-service)

Go to **Settings → Account → Delete Account** within the Llámenos app. Your request starts a waiting period before erasure completes. The default is 72 hours; your hub administrator can set it between 24 hours and 7 days. You can cancel during that period.

### 2. Via your hub administrator

Hub administrators can start erasure of volunteer accounts from the admin panel. Contact the administrator of the hub you belong to and ask them to do this.

### 3. By email

Send a request to [privacy@llamenos-platform.com](mailto:privacy@llamenos-platform.com) with the following information:

- Your display name in the app
- The name of the hub you belong to (e.g., the organization running the hotline)

We respond to requests within **30 days** per GDPR Article 17.

---

## What Happens to Your Data

| Data | What happens |
|------|--------------|
| Sessions, device registrations, and push token | Deleted |
| Your name, personal phone number, roles, hub memberships, languages, and preferences | Removed from your account record |
| Your public key | **Kept** on a stripped-down account record, because other records and the audit chain refer to it. In some cases the record is removed completely |
| Notes and reports you authored | **Kept.** They stay in the hub and stay readable by its administrators. Your own access is removed. They are deleted when your hub's retention period ends or an administrator deletes them |
| Case records and contact records you created | **Kept**, on the same terms as notes |
| Call recordings and transcripts | Kept by the server, readable by the server, until your hub's retention period ends. A telephony provider's own copy of a recording is deleted after the server has downloaded it |
| Audit log entries about you | Your identifier is replaced with the text `[erased]` in your own entries. See below |

---

## What Is Retained (and Why)

### Audit log entries

Llámenos uses a tamper-evident hash-chained audit log to detect unauthorized modifications to activity records. Deleting individual entries would break the chain and undermine the integrity guarantee.

**What happens instead:** In audit entries that record your own actions, your identifier is replaced with the text `[erased]` and the key that protected the entry details is destroyed. The event itself (e.g., "call answered at 14:32") is retained. Entries made by other people can still contain your public key or a name they typed — for example, an entry recording that an administrator invited you — and those are not changed.

**Retention period:** The hub's audit log retention period, set by the hub administrator within the platform's limits (2 years at the time of writing).

### Content you wrote

Notes and reports you authored are not deleted when your account is erased, and erasure does not make them unreadable to the hub's administrators. Nothing is re-encrypted.

### References in other users' content

If another user's encrypted notes reference you as a call participant, that content is theirs and is not changed.

---

## Retention Periods Summary

| Data type | After your request is carried out |
|-----------|-----------------------------------|
| Sessions, device registrations, push token | Deleted |
| Name, personal phone number, roles, hub memberships | Removed from the account record |
| Public key | Kept |
| Notes, reports, case and contact records, call recordings, transcripts | Kept until your hub's retention period ends or an administrator deletes them |
| Audit log entries | Your own entries keep the event, with your identifier replaced by `[erased]`, until the audit log retention period ends |

---

## Data Export

Llámenos does not currently provide a way to export your data.

---

## Questions

For privacy-related questions, contact us at [privacy@llamenos-platform.com](mailto:privacy@llamenos-platform.com).

For more information about what data Llámenos collects and how it is protected, see our [Privacy Policy](/privacy).
