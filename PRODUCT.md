# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Deputies and staff of the Cleburne County Sheriff's Office.** They sign in to fill out and sign 14-day pay-period timesheets, request time off and comp time, check the office calendar, request off-duty jobs, get case numbers and order uniforms.
- **Shift supervisors (A and B shift)** approve vacation, sick and comp-time-used requests for their shift.
- **Managers (the sheriff and chief deputy):** approvals, payroll printouts and CSV export, people and roles, special duties, uniforms, announcements and settings.
- **Site owner:** a manager who also has the audit log and backups.

Devices: phones and office computers are used about equally. Deputies often work from a phone in the field (the portal installs as an app); managers and payroll work mostly at office computers. Both layouts are first-class.

## Product Purpose

Replace the office's paper timekeeping and request forms with one invite-only portal, without losing what the paper gave: a signed record that prints like the official form. Success means every deputy submits a signed timesheet each pay period, managers approve and export payroll without re-keying, and requests stop getting lost.

## Positioning

Built for this one office's paperwork: timesheets laid out like the Deputies Daily Report, special duties (K9, DEA, Traffic OT, Supervisor) on the lines payroll expects, signed records locked once approved, and the database (not just the page) enforcing who sees and changes what. It runs at almost no cost on GitHub Pages and Supabase.

## Operating Context

- 14-day pay periods; reminder banners and emails near the end of each.
- Printed or PDF timesheets, time-off forms and uniform order forms (one letter-size page per deputy) are official records handed to payroll.
- Email alerts for requests and decisions. Calendar events can be added to phone calendars.
- Uniforms are ordered from Galls against a yearly allowance.

## Capabilities and Constraints

- Static site: `index.html`, `app.js`, `style.css`, `theme.css` (the screen design system, loaded after `style.css`), served from GitHub Pages; Supabase for auth, database and Edge Functions.
- Invite-only accounts; no public sign-up.
- Printed output keeps its paper layout. Screen styling must not change print.
- Signed timesheets are electronic signatures (drawn + typed, certification, server timestamp) and can't be changed after submission except by the employee re-signing.
- Patrol stats exist but are turned off.
- The `jail/` portal is defunct and out of scope for design work.

## Brand Commitments

Cleburne County Sheriff's Office name, seal (`seal.png`) and logos (`logo.png`, `logo-dark.png`, `logo.jpg`). Printed header text comes from `COMPANY_NAME` and `REPORT_TITLE` in `config.js`.

## Evidence on Hand

Real product: the features above are built and in use. No testimonials, usage numbers or outside proof are on hand; don't invent any.

## Product Principles

1. The record is the point: anything printed or signed must stay accurate, complete and faithful to the paper form.
2. Clear for every deputy, whatever their comfort with technology: plain words, obvious next steps.
3. Show people only what's waiting on them: approvals, unsigned timesheets, pending requests.
4. Trust comes from enforcement: what the page shows matches what the database allows.

## Accessibility & Inclusion

No formal standard is required (confirmed). Respect reduced motion and keep text readable in both the dark default and light themes.
