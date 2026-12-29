# Security review, 5 December 2026

Scope: the khanaconnect API (this repo), the dashboard / marketing site (api-service-nexus), the
client-site boilerplate (PR #1) and client cPanel sites. It builds on `AUDIT-2026-11.md` (8 Nov).

> **This repository is public.** Anything committed here, including old commits, can be read by
> anyone. The most urgent items are in the to-do list at the end: rotate the secrets that were
> once committed. Details that would help an attacker (which commit, which values) are kept out
> of this file on purpose and were handed to Jason privately.

## 1. What attackers are doing in 2026, and what applies to Khana

| Trend (2026) | Why it matters here | Where we stand |
|---|---|---|
| **npm supply-chain worms** (Shai-Hulud successors, "Mini Shai-Hulud", ChainDrop: 868+ packages, 2 billion monthly downloads) steal npm / GitHub / CI tokens from developer machines and republish packages with install-time payloads. | Render installs packages on every deploy; one poisoned dependency runs with every API secret in its environment. Developer laptops hold GitHub and Render access. | Lockfile committed. To-do: `npm ci` on Render, review lockfile diffs, turn on Dependabot alerts, 2FA everywhere, and keep the GitHub token used for uploads off this repo (C2). |
| **MongoDB exposure** (MongoBleed CVE-2025-14847: unauthenticated memory leak, ~75k exposed servers; ransom-and-wipe bots). | All tenant data lives in one Atlas cluster. | Atlas is patched by MongoDB. The connection string **was committed to this public repo** (C1): rotate the DB user and restrict Atlas network access. |
| **NoSQL injection** (`{"$gt": ""}` operator injection). | Every route reads JSON into Mongo queries. | Global `$`-key stripping (`middleware/mongoSanitize.js`) is in place; search text is regex-escaped (Nov audit). Mongoose 8.24.1 has advisories about `sanitizeFilter`; we don't rely on it, but upgrade (to-do 10). |
| **Session / JWT theft** (infostealer dumps full of unexpired JWTs and cookies; Okta found 1,843 live tokens in one dump) and credential stuffing. | Storefront tokens live a year, customer tokens 7 days, team tokens 1 day. | Dashboard can use an HttpOnly cookie. Fixed today: forged-token risk from the leaked legacy secret (C1), rate limits on reset / verify. To-do: 2FA for dashboard owners, shorter storefront-token life. |
| **Meta / WhatsApp business account takeover** (phishing through genuine Business Manager emails, then ad-budget drain and impersonation). | Khana holds clients' Meta and WhatsApp tokens (`ads_management` approved). | Tokens encrypted at rest (AES-256, key from env). Webhooks check `X-Hub-Signature-256`. To-do: 2FA and System User tokens in Business Manager, token rotation. |
| **Payment fraud** (forged ITNs, amount tampering, tampered checkout forms). | Orders are marked paid by PayFast ITN. | ITN confirmed with PayFast's validate endpoint, merchant and amount checked (Nov audit). Fixed today: a public token could read any client's PayFast passphrase (C3). |
| **Web skimming / Magecart** (obfuscated skimmers on checkout pages, rotating 70+ domains, still active in 2026). | Client shops send shoppers to PayFast; a skimmer could swap the redirect or capture details. | Fixed in the boilerplate: strict CSP, PayFast-only form target, product HTML sanitised, no third-party scripts. |
| **SSRF** (making the server fetch internal URLs). | The API fetches product images and email logos from URLs tenants save. | Fixed today (H4). |
| **File-upload abuse** (SVG / HTML with script, oversized files). | Uploads are served from the API's own origin and committed to this repo. | Fixed today: sandbox CSP on uploads, image-only product uploads (M3). Storing uploads by committing to GitHub is itself a risk (C2). |
| **Ransomware and data extortion in South Africa**: 788 breach notifications to the Information Regulator in Q1 2026 alone; Stats SA extortion (154 GB claimed); insurers and a Durban hospital hit. | A small SaaS holding many businesses' customer data is a good target; one breach hits every client. | Backups and an incident plan are to-dos (section 4). |
| **POPIA**: s19 appropriate safeguards; s21 operators need a written contract and must tell the responsible party at once; s22 notify the Regulator and data subjects as soon as reasonably possible. The Regulator issued enforcement notices for late notification in 2026. | Khana is an *operator* for each client (the *responsible party*) and a responsible party for its own leads. | To-dos: operator clause in client terms, breach runbook, record of where personal data lives. |

### Do we need post-quantum cryptography?

Not as an urgent switch, but plan for it:

- **What quantum computers threaten** is public-key crypto (RSA, ECDH, ECDSA), mainly in TLS. The
  risk today is "harvest now, decrypt later": traffic recorded now and decrypted years later.
- **TLS is handled by our hosts, not our code.** Render, Cloudflare-fronted sites and modern
  browsers already negotiate the hybrid `X25519MLKEM768` key exchange where both sides support it
  (standardised as RFC 10024 in August 2026; OpenSSL 3.5 offers it by default). Nothing to change in
  the app. Ask the cPanel host whether their Apache/OpenSSL supports it; if not, putting client
  sites behind Cloudflare gets it for free.
- **What our code uses is already quantum-safe enough**: AES-256 for stored tokens, HMAC-SHA256 for
  JWTs (HS256), webhooks and unsubscribe links, bcrypt for passwords, SHA-256 for token hashes.
  Grover's algorithm roughly halves effective strength, so 256-bit keys stay strong.
- **What will need attention later**: the Google service-account key (RSA) and TLS certificates are
  managed by Google and the certificate authorities, who will move to ML-DSA on their own schedule.
  NIST's draft transition plan (IR 8547) deprecates RSA/ECC around 2030 and disallows them by 2035.
- **Action now**: none in code. Review again in 2027. Long (32+ random bytes), rotatable secrets
  matter far more today.

## 2. Findings

Severity: **Critical** = exploitable now with public information; **High** = cross-tenant or
account takeover with a low bar; **Medium** = needs a foothold or limited impact; **Low** = hardening.

### Critical

| # | Finding | Where | Impact | Status |
|---|---|---|---|---|
| C1 | **Secrets in the public git history.** A `.env` and a Google service-account key file were committed in early 2026 and later deleted, but remain in history: database, GitHub, SMTP and signing secrets. At least one of those values was still trusted by the API. | git history; `helpers/jwtSecret.js:31` | Depending on which values are still live: database access, code pushes, forged sessions, mail sent as Khana. | **Code fixed**: the legacy `secret` is no longer trusted for sessions (`JWT_ACCEPT_LEGACY_SECRET=true` is an emergency bridge only); newsletter links prefer `NEWSLETTER_HMAC_SECRET`. **Rotation is on you** (to-do 1-6). |
| C2 | **GitHub write token used for image uploads, on the repo Render deploys.** `GITHUB_TOKEN` commits uploads to this repo. Whoever gets it (from history, from Render, or through a poisoned dependency) can push code that Render deploys. | `helpers/githubUpload.js:15`, `helpers/publicAssetUpload.js` | Code execution on the API with every secret. | **To-do 7**: configure Cloudinary (already supported and preferred by the code), then remove `GITHUB_TOKEN` from Render, or limit it to a separate assets repo. |
| C3 | **Khana's public website token unlocked every client's record.** The admin client's storefront token ships in the marketing site's public JavaScript. Several checks treated *any* token of the admin client as platform admin, so that public token could read other businesses' records (including payment settings) and use some admin endpoints. | `routes/client.js:1599`, `routes/partnershipPricing.js:76`, `routes/partnershipQuote.js:84`, `middleware/requireSelfOrAdmin.js` | Payment-setting exposure and admin-only changes by anyone. | **Fixed**: all use `resolvePlatformAdmin` (a real admin dashboard session). To-do 9: set `PAYFAST_LEGACY_STOREFRONT_PASSPHRASE=false` and have clients regenerate their PayFast passphrases. |

### High

| # | Finding | Where | Impact | Status |
|---|---|---|---|---|
| H1 | **Cross-tenant reads and writes on `/client/:clientId/...`.** `checkDashboardPermission` never compared `:clientId` with the caller's business; `tracking-settings` and `event-logs` had no ownership check at all. | `routes/client.js:101`, `:2351`, `:2606` | A team member of one business could read another's Google Analytics data and tracking event logs (IP, user agent) and change its tracking settings. | **Fixed**: ownership check in `checkDashboardPermission`; `requireSelfOrAdmin` on both routes; event-log paging capped at 500. |
| H2 | **Stored XSS in dashboard print windows.** The order and booking printers wrote customer-supplied fields (name, address, notes) unescaped with `document.write` into a same-origin window. Guest checkout lets anyone fill those fields. | api-service-nexus `src/utils/printing/orderPrinter.ts`, `bookingsPrinter.ts` | A crafted order could run script with the dashboard session when staff print it. The live CSP blocks inline script, which limited this. | **Fixed** (dashboard PR): every string is HTML-escaped first. |
| H3 | **Customer password-reset and verification emails were unlimited and enumerable.** No rate limit; "Customer not found" revealed which emails have accounts; reset tokens stored in plain text. | `routes/customer.js:1364`, `:1432`, `:1499` | Inbox flooding from the client's own mailbox, account discovery, working reset links from a DB leak. | **Fixed**: 5 per 15 min per IP, the same reply either way, tokens stored as SHA-256. |
| H4 | **SSRF.** The API fetched tenant-saved URLs (product images sent over WhatsApp; email logo and signature images) with no host checks; the URL filters could be met with `http://<internal-ip>/public/uploads/...`. The fetched bytes went back out in a WhatsApp message or email. | `services/saas/WhatsAppInboxService.js:1345`, `helpers/mailer.js:82`, `helpers/inlineEmailBannerLogo.js:64` | Reading internal services or cloud metadata from the API's network. | **Fixed**: `helpers/safeOutboundUrl.js` allows http(s) on default ports to public IPs only, checked at connect time (so DNS rebinding fails), and follows no redirects. |
| H5 | **Team invite and password-reset tokens stored in plain text.** | `helpers/teamInvite.js`, `helpers/teamPasswordReset.js` | A database read (e.g. through C1) gives working owner-reset links. | **Fixed**: stored as `sha256:` hashes; links already sent keep working until they expire. |

### Medium

| # | Finding | Where | Status |
|---|---|---|---|
| M1 | `ENCRYPTION_KEY` doubles as a JWT secret, and signs tokens when `JWT_SECRET` is missing. One leak breaks both encryption and sessions. | `helpers/jwtSecret.js` | Partly fixed: a warning when it signs; `JWT_SECRET_PREVIOUS` added for clean rotation. To-do 3: set a separate `JWT_SECRET`. |
| M2 | Stored credentials use AES-256-CBC without an integrity check; the legacy key derivation uses a fixed salt. PayFast `merchant_key` / `passphrase` are stored in plain text. | `helpers/encryption.js:44`, `models/client.js:63-64` | Recommended: AES-256-GCM with a versioned prefix, and encrypt the PayFast passphrase. Needs a data migration, so not done blind. |
| M3 | Uploads are served from the API origin, so an SVG / HTML upload could run script if opened directly. Product uploads accepted any file type. | `app.js:233`, `routes/product.js:39` | **Fixed**: sandboxing CSP on `/public/uploads` and `/uploads`; product uploads PNG/JPEG only. |
| M4 | Public guest checkout can reserve stock without paying (inventory exhaustion). | PR #1 `routes/storefront.js` | **Fixed** in the boilerplate PR: 20 orders per 15 min per IP. Unpaid orders already expire. |
| M5 | Product descriptions rendered as raw HTML on client shops: a skimmer injection point for anyone with product access. | PR #1 `boilerplate/src/pages/Product.tsx` | **Fixed**: allow-list sanitizer plus strict CSP. |
| M6 | Dependencies (`npm audit --omit=dev`): mongoose 8.24.1 (critical advisory, `sanitizeFilter` not applied), socket.io / engine.io / ws DoS (socket.io is unused), cross-spawn, glob, minimatch; multer 1.4.5-lts has 2026 DoS CVEs fixed in 2.2+. Dashboard: react-router open-redirect advisories, lodash, zod. | `package.json` | To-do 10 (needs your OK to install or upgrade). |
| M7 | The platform admin can sign in with Client ID + password, no email and no second factor; logout does not revoke the JWT. | `helpers/teamLogin.js:95`, `routes/client.js:1957` | To-do 11: 2FA for the platform admin and owners. |
| M8 | Storefront tokens live a year and can't be revoked one by one (Khana's own expires June 2027). | `routes/client.js:64`, `helpers/clientCreate.js:18` | Recommended: shorter life plus a per-client token version so a leaked token can be killed. |

### Low

| # | Finding | Where | Status |
|---|---|---|---|
| L1 | Customer passwords: minimum 6 characters, bcrypt cost 10. | `routes/customer.js:1521` | Recommended: 8+ characters and cost 12 for new hashes. |
| L2 | `ALLOWED_ORIGINS` includes `localhost` origins in production with `credentials: true`. | `app.js:53` | Recommended: only outside production. |
| L3 | The API CSP allows `'unsafe-inline'` scripts (Swagger UI needs it). | `app.js:182` | Acceptable for a JSON API. |
| L4 | The Socket.IO server is started but unused. | `app.js:538` | Remove with the package (to-do 10). |
| L5 | Admin debug routes return stack traces; one log line printed the first characters of a Meta token. | `routes/trackingEvents.js` | Token log **fixed**; debug routes are admin-only. |
| L6 | `GET /storefront/orders/:id` shows items and totals (no address or contact) to anyone holding the order id and the public token. | PR #1 | Accepted: ids are hard to guess and no personal data is returned. |
| L7 | Dashboard: storefront token hardcoded in source (public by design), console logging of API requests (`debugApiRequest`), `.htaccess` lacked dotfile / source-map denial and COOP; the Meta Ads printable report opens with `noopener`, so it never renders. | api-service-nexus | `.htaccess` **fixed**; the rest is noted. |
| L8 | Booking deposit amount comes from the browser; no PayFast ITN for booking deposits (from the boilerplate notes). | PR #1 | Recommended: compute the deposit on the server. |
| L9 | The order ITN relies on PayFast's validate call (the strongest check) but does not also verify the signature or source IP. | `routes/payments.js:83` | Optional defence in depth. |

### Checked and fine

- Global JWT gate, HS256 pinning, team session re-checked on every request (`middleware/saasTenant.js`).
- `/saas` services scope queries by `client_id` (spot-checked Billing, WhatsApp inbox / flows / conversions, Meta ads).
- Meta / WhatsApp webhook HMAC over the raw body with a timing-safe compare.
- PayFast ITN: merchant ↔ order tenant match, amount match, PayFast validate; credit top-ups idempotent.
- No secrets in the current tree; `.env` and the service-account file are git-ignored; uploads in the repo are images only.
- Dashboard: no `dangerouslySetInnerHTML` except the chart library; inbound email shown in a script-less sandboxed iframe; session in an HttpOnly cookie on the API subdomain; admin pages are backed by server-side admin checks.

## 3. What changed

- **khanaconnect (this PR)**: C1 code part, C3, H1, H3, H4, H5, M1 part, M3, L5. Tests:
  `node tests/securitySweep.test.js` (12 checks).
- **khanaconnect boilerplate PR (into PR #1's branch)**: M4, M5, PayFast-only redirect, CSP
  `.htaccess`, no source maps, `boilerplate/SECURITY-CHECKLIST.md` for cPanel sites.
- **api-service-nexus PR**: H2, email-preview iframe sandboxed, `.htaccess` hardening.

**Deploy notes**

- Tokens signed with the old `secret` stop working. Tokens issued since `ENCRYPTION_KEY` / `JWT_SECRET`
  became the signing key are unaffected. If a client site gets 401s after deploy, set
  `JWT_ACCEPT_LEGACY_SECRET=true` for a day, re-issue that client's website token, then remove the flag.
- Customer reset links issued before the deploy (1-hour life) stop working; customers request a new one.

## 4. To-do for Jason (in order)

1. **MongoDB Atlas**: create a new database user and password, update `CONNECTION_STRING` on Render,
   delete the old user. Network Access: remove `0.0.0.0/0` if present and allow only Render's outbound IPs.
2. **GitHub**: revoke the leaked token (Settings → Developer settings → tokens) and review commits and
   Actions since January for anything you didn't push.
3. **Render env**: add a new random `JWT_SECRET` (64 hex chars); set `JWT_SECRET_PREVIOUS` to the current
   signing key for a week, then remove it. Remove `secret` once the encryption-key migration
   (`POST /client/migrate/rotate-encryption-key`) reports nothing left on the old key. Add separate random
   `NEWSLETTER_HMAC_SECRET` and `BOOKING_MANAGE_SECRET`.
4. **SMTP**: change the mailbox password that was in the old `.env` and update Render.
5. **Google Cloud**: delete the committed service-account key (IAM → Service accounts → Keys) and create a
   new one stored only on Render.
6. **History**: rotating makes the old values useless. Rewriting history (`git filter-repo`) is optional;
   consider making this repo private, since nothing in it needs to be public.
7. **Uploads**: set `CLOUDINARY_CLOUD_NAME` / `API_KEY` / `API_SECRET` on Render, confirm uploads work,
   then remove `GITHUB_TOKEN` (C2).
8. **2FA** on GitHub, Render, MongoDB Atlas, Meta Business Manager (use System User tokens), PayFast,
   Google, cPanel accounts and the domain registrar.
9. **PayFast**: set `PAYFAST_LEGACY_STOREFRONT_PASSPHRASE=false` once storefronts use the server checkout,
   and ask clients to regenerate their PayFast passphrase (C3).
10. **Packages (needs your OK)**: upgrade mongoose (≥ 8.25) and multer (2.x), remove socket.io; dashboard:
    react-router-dom, lodash, zod. Turn on Dependabot alerts in both repos.
11. **Dashboard 2FA** (TOTP) for the platform admin and business owners.
12. **Backups**: confirm Atlas snapshots / continuous backup are on and test a restore; keep a monthly export
    outside Atlas. Extortion crews delete or encrypt the backups they can reach.
13. **POPIA**: add an operator clause to client terms (security measures, breach notice to the client
    without delay, sub-operators Render, MongoDB Atlas, Meta, PayFast, Cloudinary), write a one-page breach
    runbook (who decides, the Regulator's form, a client notice template), and keep a list of where
    personal data is stored. *Runbook: done, see `SECURITY-RUNBOOK.md`.*
14. **Client sites**: run `boilerplate/SECURITY-CHECKLIST.md` for each live client site.

## 5. Re-check for AI-driven attackers (26 December 2026)

### What changed out there

Late-2026 reporting describes attackers handing the routine work to AI agents. Google's threat intelligence
group saw LLM frameworks automating vulnerability discovery and exploitation without a human in the loop.
One operator used a set of agents to breach at least 27 companies within hours. Another campaign tried
about 1,200 websites and got into roughly 100. Researchers who studied these attacks say the agents mostly
used **stolen credentials, exposed API keys, missing access checks and known CVEs**, not new techniques.
So the basics matter more, because they are now tested on every site, all the time:

- **Speed:** a known CVE or a leaked key gets used within hours, not weeks.
- **Scale:** credential stuffing and password spraying spread over thousands of addresses, so per-IP limits
  alone don't stop them.
- **Access-control probing:** agents walk every route, swapping ids and tenant ids (IDOR, cross-tenant).
- **Prompt injection:** any AI that reads customer text (WhatsApp, email, reviews) can be told to do things.

### Re-ranked open findings

| # | Was | Now | Why |
|---|---|---|---|
| M7 second factor for admin logins | Medium | **High** | Automated credential attacks make a second factor on the most powerful login the top item. Added now: a per-account limit on failed logins, events for admin and new-network logins, and a sign-everyone-out control. Still needed: TOTP (to-do 11). |
| M6 dependencies | Medium | **High** | Automated exploitation of known CVEs is the norm now, so upgrades should land within days. Upgrades need your OK (to-do 10). |
| L1 shopper passwords | Low | **Medium** | Stuffing with reused passwords targets shoppers too. Rate-limited customer logins are now logged. Recommended: 8+ characters, and refuse known-breached passwords. |
| M8 storefront tokens can't be killed | Medium | **Low** (mostly fixed) | A per-client storefront revocation now exists, and *Delete client token* really revokes. The tokens still live a year. |
| M2 encryption mode | Medium | Medium | Only matters after a database compromise; AI doesn't change that. |
| L2 localhost CORS origins | Low | Low | The API refuses unknown origins (checked live). |
| L9 ITN defence in depth | Low | Low | Failed ITN validations are now logged as `webhook.signature_failed`. |

### What was re-checked

- **PRs merged since the sweep:** khanaconnect #3, #4, #8, #9 and api-service-nexus #5, #6, #9, #10, #11.
  New routes use the same tenant and role gates (`requireRoles`, `adminOnly` → `resolvePlatformAdmin`),
  and the Team page change (#11) is enforced by the API, not just the page.
- **Cross-tenant:** routes taking an id were grep-checked for queries without the tenant's `clientID`. None were
  found outside admin-only routes; a request body can't pick the tenant once a token names one.
- **Prompt injection:** the API itself runs no LLM. Deskmate does (sales inbox, web research), so its
  session is treating inbox and page text as untrusted and keeping every send or post behind Jason's click.
- **Live sites (passive):** headers, TLS, CORS and common exposed-file paths were checked; the results and
  follow-ups went to Jason privately.

### Detection and response added

- **Security events** (`helpers/securityEvents.js`, kept 90 days): failed and successful logins,
  platform-admin logins, logins from a new network, rate-limit hits, team invites, additions, role, status,
  password and permission changes, admin changes, cross-tenant attempts, bursts of 401/403/429 from one
  source, webhook and ITN signature failures, and every emergency control. No passwords, tokens,
  emails, phone numbers, names or message text are stored: emails as a keyed hash, IPs as `a.b.c.x`
  plus a keyed hash. A flood guard caps writes so an attack can't fill the database. (There are no
  refresh tokens to log: sessions are one-day JWTs.)
- **Read-only feed for Deskmate:** `GET /api/v1/security/{health,events,summary}` with its own
  `X-Security-Feed-Key`. It is made and revoked by the platform admin, stored only as a sha256 hash, and can
  only read the feed.
- **Emergency controls** (platform admin only, typed confirmation, each one logged): sign everyone out (all
  or one client), disable a team member, revoke a client's storefront tokens. Enforced in
  `verifyJwtWithAnySecret`, so every route honours them within 30 seconds on every server.
- **Alarm that doesn't need this PC:** high-severity events also email the error inbox (one per type per
  15 minutes). Recommended: a free external uptime monitor on the API and the main site, so an outage alerts
  too.
- **Runbook:** `SECURITY-RUNBOOK.md` covers contain, keep evidence, rotate, restore, and the POPIA notices
  (checked against ss 21–22 and the Regulator's August 2025 fact sheet).

## Sources

- npm worms: [Unit 42](https://unit42.paloaltonetworks.com/monitoring-npm-supply-chain-attacks/), [TechRadar on ChainDrop](https://techradar.com/pro/security/new-chaindrop-worm-poisons-over-1-300-npm-packages-keyv-and-cacheable-among-those-hit), [The Hacker News](https://thehackernews.com/2026/04/self-propagating-supply-chain-worm.html?m=1), [SC Media](https://www.scworld.com/news/sandwormmode-shai-hulud-with-an-ai-twist)
- MongoDB: [BankInfoSecurity on MongoBleed](https://www.bankinfosecurity.com/75000-mongodbs-exposed-as-attackers-exploit-mangobleed-a-30414), [Sophos](https://www.sophos.com/en-us/blog/mongodb-ransom-threats-step-up-from-blackmail-to-full-on-wiping)
- Token theft: [Okta](https://www.okta.com/blog/threat-intelligence/signing_in_without_actually_signing_in/), [Huntress](https://www.huntress.com/blog/why-hackers-don't-need-passwords-anymore?setlocale=en), [Trend Micro](https://www.trendmicro.com/vinfo/br/security/news/cybercrime-and-digital-threats/from-stealers-to-systems-the-new-model-of-credential-theft)
- Meta: [Huntress on Business Manager phishing](https://www.huntress.com/blog/meta-business-manager-phishing)
- Skimming: [Malwarebytes](https://www.malwarebytes.com/blog/news/2026/01/online-shoppers-at-risk-as-magecart-skimming-hits-major-payment-networks), [HUMAN Satori](https://www.humansecurity.com/learn/blog/when-the-ad-is-real-but-the-checkout-is-a-trap-a-magecart-style-campaign-skimming-live-storefronts/)
- Express / multer: [Express security releases](https://expressjs.com/2026/02/27/security-releases.html)
- South Africa / POPIA: [ITWeb on Q1 breach notifications](https://www.itweb.co.za/article/inforeg-raises-alarm-as-data-breaches-hit-788-in-q1/Pero3MZ3wzoqQb6m), [Polity on breach reporting](https://www.polity.org.za/article/data-breach-reporting-responsibilities-and-penalties-in-south-africa-what-businesses-need-to-know-2026-01-28), [Werksmans on the TVET enforcement notice](https://werksmans.com/when-a-misdirected-email-becomes-a-data-breach-the-information-regulator-issues-an-enforcement-notice-on-internal-and-accidental-security-compromises/page/7/), [IOL](https://iol.co.za/ios/2026-04-24-rising-cyber-breaches-put-millions-at-risk/)
- Post-quantum: [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html), [DigiCert](https://www.digicert.com/articles/pqc/recommendations-for-post-quantum-tls-migration)
- AI-driven attacks: [BleepingComputer on Google's warning](https://bleepingcomputer.com/news/security/google-warns-that-fully-automated-ai-attacks-are-coming-soon), [Fortune](https://fortune.com/2026/10/21/powerful-new-ai-models-are-powering-a-growing-wave-of-cyber-attacks-experts-say/), [Axios](https://www.axios.com/2026/10/03/rogue-ai-agents-internet-defenses), [The Hacker News](https://thehackernews.com/2026/12/5-ai-attacks-of-2026-what-to-test-on.html)
- Breach notices: [Information Regulator fact sheet](https://inforegulator.org.za/2025/08/19/fact-sheet-handling-of-security-compromises/), [POPIA s22](https://popia.co.za/section-22-notification-of-security-compromises/), [POPIA s21](https://popia.co.za/section-21-security-measures-regarding-information-processed-by-operator/)
