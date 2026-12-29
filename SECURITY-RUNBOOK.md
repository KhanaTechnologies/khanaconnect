# If we get breached: one-page runbook

For Khana Technologies (KhanaConnect API, the dashboard, client websites). Keep a printed copy.
Time matters, but **don't wipe anything**: the evidence decides who we have to tell.

**Who:** Jason (Information Officer) decides and does the steps. Deskmate watches the security
feed and points to the step, but it can't press any control.

---

## 0. Signs that start this runbook

- An email titled **[Khana security] …** reaches the error inbox. The API sends it for every high-severity
  event, at most one per type every 15 minutes, even when this PC is off.
- Deskmate or the feed shows `auth.platform_admin_login` or `auth.login_new_network` that wasn't you, a
  `team.member_added` / `team.member_role_changed` nobody asked for, `tenant.cross_access_denied`
  (someone probing other clients), `control.*` you didn't press, or a burst of `http.denied_burst` /
  `webhook.signature_failed`.
- A client reports orders, emails or WhatsApp messages they didn't send, odd PayFast payouts, or a
  changed website.
- GitHub, Render, MongoDB Atlas, Meta or Google warns about a leaked key or a new login.

Write down **when you noticed and what you saw** (screenshot it). POPIA's clock is "as soon as reasonably
possible" from the moment we have reasonable grounds to believe personal information was accessed.

## 1. Contain (first 30 minutes)

In the dashboard, **Admin > Security** (platform-admin login), or the API under `/api/v1/security`:

| Situation | Control |
|---|---|
| A dashboard login is stolen, or you're not sure | **Sign everyone out** (all clients, or one client). Every dashboard session issued before now is refused, including yours. |
| One team member's account is misused | **Disable member** (stops them at once, on every server). Then check *Team > Activity*. |
| A client's storefront token leaked (it's in their website code) | **Revoke storefront token** for that client, then *Admin > Clients > Generate client token* and put the new one in their site. Their site's catalogue and checkout calls fail until then. |
| The Deskmate feed key leaked | **Security > Feed keys > Revoke**, then make a new one. |
| This PC (Deskmate) may be compromised | Disable Deskmate's Manager team login and revoke its feed key. Change that login's password **from a different device**. |
| A platform secret leaked (JWT_SECRET, ENCRYPTION_KEY, DB password, Meta/PayFast/SMTP keys) | Go to step 3 now. |

If the attacker is still active and nothing else works: on Render, **suspend the service** (the API goes
offline for everyone; the websites still load but can't take orders).

## 2. Keep evidence (before you change more)

- Export the security feed for the period: `GET /api/v1/security/events?since=<ISO time>` (keep the JSON).
- Save Render logs (Dashboard > Logs > download) for the same window, and the MongoDB Atlas
  *Activity Feed / Access History*.
- Note GitHub *Security log* entries, Meta Business *security center* and cPanel *Raw Access* logs
  for affected client sites.
- Don't delete rogue team members, posts or files yet: disable them and screenshot. Write down who did
  what and when, in a single file kept off the affected systems.

## 3. Rotate what may be known to the attacker

In this order, one at a time, checking the site still works after each:

1. **MongoDB Atlas** database user password, then `CONNECTION_STRING` on Render. Check the Atlas
   *Network Access* list holds only Render's addresses.
2. **JWT_SECRET** on Render (new 64-char random). This signs out everyone and breaks client storefront
   tokens. Put the old value in `JWT_SECRET_PREVIOUS` for a day if client sites need time, then remove it.
3. **Do not change `ENCRYPTION_KEY`** unless it leaked. It decrypts stored client credentials; changing it
   without re-encrypting locks them. If it did leak, change it as a planned job with a re-encryption step.
4. Meta app secret and WhatsApp tokens, PayFast passphrases (ours and affected clients'), SMTP / mailbox
   passwords, the GitHub token used for uploads, the Google service-account key, `SAAS_ADMIN_API_KEY`.
5. Our own logins: GitHub, Render, Atlas, Cloudflare, cPanel, Google, Meta. Use new passwords and check
   that 2FA is on and that no unknown recovery email, phone or OAuth app was added.

## 4. Restore

- Fix the hole first (patch, revert or close the route), then deploy from `main` on Render.
- Restore changed data from Atlas backups (point-in-time if enabled). Restore a client website from
  the build in Git, not from the server copy.
- Re-enable team members one by one after their owner confirms them. Lift a client's storefront
  revocation only by giving their site a fresh token.

## 5. Tell the right people (POPIA)

Checked on 26 Dec 2026 against POPIA ss 21–22 and the Information Regulator's fact sheet *Handling of
Security Compromises* (19 Aug 2025, updated 29 Aug 2025). There is **no risk threshold**: every compromise of
personal information must be reported.

**Whose data?**
- *A client's shoppers, bookings, WhatsApp chats, newsletter lists:* the client is the **responsible party**
  and Khana is their **operator**. We must tell the client **immediately** (s21(2)), in writing, with what we
  know. The client then reports to the Regulator and tells their customers. Offer them the facts and a draft.
- *Our own data (client accounts, team members, our leads and contacts):* Khana is the responsible party and
  reports itself.

**Regulator:** report through the **eServices portal** (https://eservices.inforegulator.org.za). The
Regulator's guidance says to report once you're reasonably sure a compromise happened, without waiting to
confirm it or finish investigating. Report what you know, explain any delay, and update the notification later.

**People affected (s22(4)–(5)):** in writing, by at least one of: post, email, a prominent notice on the
website, news media, or as the Regulator directs. It must say:
1. what the possible consequences are;
2. what we've done or will do about it;
3. what they should do to protect themselves (for example change their password or watch for fake messages);
4. who got the information, if we know.

A website notice should stay up 30–90 days. Telling people may be delayed **only** if a public body
investigating crime, or the Regulator, decides that telling them would hamper a criminal investigation
(s22(3)).

Also consider: report to SAPS (cybercrime) if there's theft or extortion. Tell PayFast if payments were
involved, and Meta if WhatsApp or Ads accounts were abused. If an attacker demands payment, don't pay
before getting advice.

## 6. Afterwards (within two weeks)

Write a short note covering what happened, how they got in, what was exposed, who was told and when, and
what changed. Add a test or a check so it can't happen the same way again, and update this page.
