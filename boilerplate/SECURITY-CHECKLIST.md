# Client website security checklist (cPanel)

Use this for every client site built from this boilerplate or the template gallery, before go-live
and again every 6 months. Tick each line in the client's job card.

## What the boilerplate already does

- `public/.htaccess` (copied into `dist/`): HTTPS redirect, HSTS, a strict Content Security Policy
  (no inline or third-party scripts; API calls only to the Khana API; forms only to PayFast),
  `X-Frame-Options: DENY`, `nosniff`, no directory listings, dotfiles / source maps / archives denied.
- No source maps in the build. No inline scripts, so the CSP can stay strict.
- The only credential in the bundle is the storefront token, which is public by design: it can read
  the catalogue and place unpaid orders, nothing else. Never put any other key in a `VITE_*` variable:
  everything in `VITE_*` ends up in the public JavaScript.
- PayFast: the API builds and signs the checkout form; the site refuses to post anywhere except
  `www.payfast.co.za` / `sandbox.payfast.co.za` (`src/api/payfast.ts`).
- Product descriptions are cleaned to formatting tags before display (`src/sanitizeHtml.ts`).

## Before go-live

1. **Domain in the CSP and redirect.** If the site calls the API on a different host than
   `khanaconnect.onrender.com` / `api.khanatechnologies.co.za`, add it to `connect-src`. Set the
   www/bare redirect in `.htaccess` to the client's chosen host.
2. **API allow-list.** Add `https://<domain>` and `https://www.<domain>` to `ALLOWED_ORIGINS` in the
   API's `app.js` (CORS). Nothing else in the API needs to change per client.
3. **PayFast.** In the dashboard, set the client's `return_url` / `cancel_url` to
   `https://<domain>/checkout/success` and `/checkout/cancel`. Run one sandbox payment end to end.
4. **SSL.** cPanel → SSL/TLS Status → AutoSSL issued for the bare domain *and* www. Check
   <https://www.ssllabs.com/ssltest/> shows A or better (TLS 1.2+ only).
5. **Headers check.** Open the live site, then <https://securityheaders.com> → expect A. Browser
   console must show no CSP errors on Home, Shop, Product, Checkout, Book, Contact.
6. **Upload only `dist/`.** Never upload `src/`, `.env*`, `node_modules/`, `.git/` or a zip of the
   project to `public_html`. Delete any `*.zip` left over from uploads.

## cPanel account

7. **Unique, strong cPanel password** stored in the password manager; **2FA on** (cPanel → Two-Factor
   Authentication). Same for the domain registrar and the client's email accounts.
8. **FTP**: disable plain FTP accounts you don't need; use SFTP or the File Manager. Remove accounts
   of former contractors.
9. **PHP / software**: if the account has old WordPress, Joomla or phpMyAdmin installs that are not
   used, remove them (they are the usual way cPanel sites get defaced or used for phishing). Keep
   MultiPHP on a supported PHP version if any PHP remains.
10. **Directory privacy**: nothing sensitive in `public_html`. Backups, exports and spreadsheets of
    customers never go in the web root.
11. **Email**: SPF, DKIM and DMARC records set (cPanel → Email Deliverability shows all green). Start
    DMARC at `p=quarantine` once mail flows are confirmed. This stops spoofed "order" emails in the
    client's name.
12. **Backups**: cPanel → Backup (or JetBackup) daily, with at least one copy kept off the server
    (download monthly, or the host's remote backup). Test a restore once.

## Ongoing

13. **Monthly**: look at the site for unexpected scripts or pages (view source of the checkout page;
    compare `index.html` and the `assets/` file list with the last build you uploaded).
14. **After any staff change at the client**: remove their dashboard team login, cPanel / email access,
    and rotate shared passwords.
15. **Rebuilds**: when the boilerplate gets a security update, rebuild and re-upload each client site.
16. **Incident**: if a site is defaced, card skimming is suspected, or customer data leaks, take the
    site offline (rename `index.html`), tell Khana immediately, and keep the files for investigation.
    Under POPIA section 22 the client (the responsible party) must notify the Information Regulator and
    affected customers "as soon as reasonably possible"; Khana, as operator, must tell the client at once.
