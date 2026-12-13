# Go Viral Ads — Categories & Plan Content (DRAFT — NOT PUBLISHED)

Prepared from the approved price list. This file is content only: **no plan has been created, edited or published**, in production or locally.

**Approved commercial decisions**
- **ABC-01 (final) — Integration Plans 11 and 12: fixed-price, directly purchasable (`purchaseMode = DIRECT`).** Payment Gateway Integration is ₹1,500 and Other Tool Integration is ₹600. Both are normal checkout prices, payable by UPI or Credits through the existing cart, and both Plans are visible to every eligible client. There is no enquiry gate, no negotiated price and no separate quotation system.
- **ABC-02 — Maintenance Plans 9 and 10: monthly billing outside the app (`purchaseMode = EXTERNAL_BILLING`).** There is no online UPI or Credits checkout, no subscription, no automatic renewal and no recurring wallet deduction. The monthly prices are informational only and are never treated as one-time prices.

**Rules applied**
- INR prices are copied exactly as supplied. No rounding, no conversion.
- No Credits price has been invented. Every plan therefore has `Credits = —` and `showCreditsToClient = false`.
- Plans with a `purchaseMode` other than `DIRECT` keep `upiPrice = null`. Both cart endpoints refuse them even if a price is entered later, so the rule cannot be undone by a price edit.
- "GMB Combo Offers" is a group inside **Google Business Profile**, not a sixth category. Grouping is done with the `GMB Combo —` title prefix (the plan schema has no sub-category field; adding one would be a code change).

---

## 1. Categories (5)

| # | Name | slug | Icon | Color | Description |
|---|---|---|---|---|---|
| 1 | Video Editing | `video-editing` | 🎬 | `#6366f1` | Professional editing and AI-assisted video production for social and business use. |
| 2 | Instagram Promotion | `instagram-promotion` | 📈 | `#e1306c` | View-based Instagram promotion campaigns delivered over a fixed window. |
| 3 | Website Development | `website-development` | 🌐 | `#0ea5e9` | Website creation, business sites and ongoing site maintenance. |
| 4 | Integration Services | `integration-services` | 🔌 | `#8b5cf6` | Payment gateway and third-party tool integrations for your website or workflow. |
| 5 | Google Business Profile | `google-business-profile` | 📍 | `#16a34a` | Google Business Profile posts, publishing, citations and local listing management. |

---

## 2. Shared terms (apply to every plan unless a plan overrides them)

- Scope is limited to what is listed under **Included**. Anything under **Excluded** is billable separately.
- Delivery starts only after payment is confirmed and all required inputs (links, logos, text, access) are received.
- Working days exclude Sundays, public holidays and the day the order is approved.
- Client-supplied content must be owned by the client or properly licensed. Go Viral Ads is not liable for third-party claims on supplied assets.
- Delivered work is deemed accepted if no revision request is received within 7 days of delivery.
- Platform results (views, reach, rankings, listing approval) depend on third-party platforms and cannot be guaranteed beyond the stated shortfall policy.
- Revisions cover adjustments to the agreed scope; new scope is a new order.

---

## 3. Plans (17)

### VIDEO EDITING

#### 1. Raw Video Editing — ₹600 (INR)
- **Category:** Video Editing
- **upiPrice:** `600`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `3` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Professional editing of footage you provide: trimming, sequencing, transitions, colour balance and clean audio. Delivered ready to upload, sized for the platform you specify.
- **Included:**
  - Editing of raw footage up to 3 minutes final runtime
  - Cut, sequence, transitions and basic colour correction
  - Audio clean-up and background music from licensed library
  - One aspect ratio as specified (16:9, 1:1 or 9:16)
  - One revision
- **Excluded:** Shooting or filming, scriptwriting, voice-over recording, motion graphics, subtitles, licensed stock footage and premium plugins.
- **Service conditions:** Footage must be supplied within 7 days of order. Source files must be playable without conversion. Additional runtime is billed per finished minute.
- **Public notes:** Send your footage and target platform in the order notes.
- **Media slots:** 1 cover image (16:9) · 1 sample still · optional 1 short GIF preview

#### 2. Fully AI Video Creation — ₹999 (INR)
- **Category:** Video Editing
- **upiPrice:** `999`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `4` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** A complete short video created with AI: concept, script, AI visuals, AI voice-over, captions and music. No filming required from you.
- **Included:**
  - Concept and script for one video up to 60 seconds
  - AI-generated visuals and AI voice-over
  - On-screen captions and licensed background music
  - One aspect ratio as specified (16:9, 1:1 or 9:16)
  - One revision
- **Excluded:** Real filming, human presenters, brand mascot animation, custom music composition, translations into more than one language.
- **Service conditions:** Client supplies brand name, offer and any mandatory wording. AI voice-over language must be chosen at order time. Final runtime beyond 60 seconds is billed separately.
- **Public notes:** Include your brand details, offer and preferred language in the order notes.
- **Media slots:** 1 cover image (16:9) · 1 sample still · optional 1 GIF of a scene

---

### INSTAGRAM PROMOTION

> Views are delivered over a fixed campaign window. No follower, like, comment or sales outcome is promised. All four plans below carry the owner-approved **shortfall policy**.

#### 3. Instagram Promotion — 2,500 Views — ₹600 (INR)
- **Category:** Instagram Promotion
- **upiPrice:** `600`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `7` working days
- **campaignDurationDays:** `7`
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** `2,500 Instagram views`
- **Description:** Entry-level view campaign for a single Instagram post or Reel, run over 7 days to build initial reach.
- **Included:** 2,500 views on one Instagram post or Reel; 7-day campaign window; basic audience targeting; one post link.
- **Excluded:** Followers, likes, comments, saves, shares, sales or leads; multiple posts; content creation.
- **Service conditions:** The post must be public for the full campaign window. Private, deleted or restricted posts stop delivery. Boosting starts within 24 hours of approval.
- **Shortfall policy (approved):** If the agreed view target is not achieved, the shortfall will be assessed proportionately. Depending on the case review, the customer will receive a proportionate refund or equivalent wallet credit for the shortfall.
- **Public notes:** Share the exact post or Reel link after purchase.
- **Media slots:** 1 cover image · 1 screenshot of a sample campaign

#### 4. Instagram Promotion — 20,000 Views — ₹2,500 (INR)
- **Category:** Instagram Promotion
- **upiPrice:** `2500`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `14` working days
- **campaignDurationDays:** `14`
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** `20,000 Instagram views`
- **Description:** Mid-tier view campaign for one Instagram post or Reel, run over 14 days with broader targeting.
- **Included:** 20,000 views on one post or Reel; 14-day campaign window; broader audience targeting; one post link; campaign summary on request.
- **Excluded:** Followers, likes, comments, saves, shares, sales or leads; multiple posts; content creation.
- **Service conditions:** The post must remain public for the full window. Delivery pauses if the post is removed or restricted. Boosting starts within 24 hours of approval.
- **Shortfall policy (approved):** If the agreed view target is not achieved, the shortfall will be assessed proportionately. Depending on the case review, the customer will receive a proportionate refund or equivalent wallet credit for the shortfall.
- **Public notes:** Share the exact post or Reel link after purchase.
- **Media slots:** 1 cover image · 1 sample result screenshot

#### 5. Instagram Promotion — 1 Lakh Views — ₹6,000 (INR)
- **Category:** Instagram Promotion
- **upiPrice:** `6000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `21` working days
- **campaignDurationDays:** `21`
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** `100,000 Instagram views`
- **Description:** Large-scale view campaign for a single Instagram post or Reel, run over 21 days for strong reach.
- **Included:** 100,000 views on one post or Reel; 21-day campaign window; optimised audience targeting; one post link; delivery progress on request.
- **Excluded:** Followers, likes, comments, saves, shares, sales or leads; multiple posts; content creation.
- **Service conditions:** The post must remain public for the full window. Delivery pauses if the post is removed or restricted. Boosting starts within 24 hours of approval.
- **Shortfall policy (approved):** If the agreed view target is not achieved, the shortfall will be assessed proportionately. Depending on the case review, the customer will receive a proportionate refund or equivalent wallet credit for the shortfall.
- **Public notes:** Share the exact post or Reel link after purchase.
- **Media slots:** 1 cover image · 1 sample result screenshot · optional 1 GIF of dashboard growth

#### 6. Instagram Promotion — 10 Lakh Views — ₹40,000 (INR)
- **Category:** Instagram Promotion
- **upiPrice:** `40000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `30` working days
- **campaignDurationDays:** `30`
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** `1,000,000 Instagram views`
- **Description:** Maximum-reach view campaign for a single Instagram post or Reel, run over 30 days with priority optimisation.
- **Included:** 1,000,000 views on one post or Reel; 30-day campaign window; priority audience optimisation; one post link; scheduled progress updates.
- **Excluded:** Followers, likes, comments, saves, shares, sales or leads; multiple posts; content creation.
- **Service conditions:** The post must remain public for the full window. Delivery pauses if the post is removed or restricted. Boosting starts within 24 hours of approval. Campaign performance is reconciled weekly.
- **Shortfall policy (approved):** If the agreed view target is not achieved, the shortfall will be assessed proportionately. Depending on the case review, the customer will receive a proportionate refund or equivalent wallet credit for the shortfall.
- **Public notes:** Share the exact post or Reel link after purchase.
- **Media slots:** 1 cover image · 1 sample result screenshot · optional 1 GIF of campaign growth

---

### WEBSITE DEVELOPMENT

#### 7. Basic Website Creation — ₹5,000 (INR)
- **Category:** Website Development
- **upiPrice:** `5000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `10` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** A clean, mobile-friendly starter website for a small business, delivered ready to publish on your own domain.
- **Included:**
  - Up to 5 pages (Home, About, Services, Gallery, Contact)
  - Mobile-responsive layout using your logo and brand colours
  - Contact form and WhatsApp click-to-chat
  - Basic on-page SEO (titles, descriptions, headings)
  - One revision round
- **Excluded:** Domain and hosting fees, content and copywriting, photographs, e-commerce, booking systems, paid integrations, ongoing maintenance.
- **Service conditions:** Client supplies logo, text and images before work starts. Delays in supplying content extend the delivery date. Final handover is via published site or source files as agreed at order time.
- **Public notes:** Keep your logo, text and images ready to speed up delivery.
- **Media slots:** 1 cover image (16:9) · 2 screenshots (desktop and mobile) · optional 1 GIF walkthrough

#### 8. Business Website Creation — ₹10,000 (INR)
- **Category:** Website Development
- **upiPrice:** `10000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `15` working days
- **campaignDurationDays:** —
- **planRevisions:** `2`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** A larger business website with a content-managed structure, service pages and lead capture, suited to established businesses.
- **Included:**
  - Up to 10 pages with a content-managed structure
  - Blog or news section
  - Lead forms, WhatsApp and click-to-call
  - Service-level on-page SEO and sitemap
  - Google Analytics setup
  - Two revision rounds
- **Excluded:** Domain and hosting fees, professional copywriting, photo or video shoots, e-commerce, custom web applications, paid ads, ongoing maintenance.
- **Service conditions:** Client supplies content per the agreed page plan. Work starts after the page plan is confirmed. Additional pages are billed separately. Two revision rounds apply to the agreed scope only.
- **Public notes:** A short brief call is scheduled after purchase to confirm the page plan.
- **Media slots:** 1 cover image (16:9) · 2 screenshots · optional 1 GIF walkthrough

#### 9. Basic Maintenance — ₹600 / month (INR)
- **Category:** Website Development
- **upiPrice:** — *(monthly fee billed outside the app; no online checkout)*
- **purchaseMode:** `EXTERNAL_BILLING` *(no subscription, renewal or wallet deduction)*
- **Credits:** — *(not offered; no online checkout for this Plan)* · **showCreditsToClient:** `false`
- **deliveryDuration:** — *(recurring service; no single completion date)*
- **campaignDurationDays:** —
- **planRevisions:** —
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Monthly upkeep for an existing website: updates, backups and small content changes.
- **Included:**
  - Core and plugin updates
  - Weekly backup with 30-day retention
  - Uptime monitoring
  - Up to 2 hours of small content edits per month
  - Email support with a 24–48 hour response target
- **Excluded:** Redesign, new pages, new features, bug fixes caused by third-party changes beyond the current platform version, emergency out-of-hours work.
- **Service conditions:** The monthly fee is ₹600, billed monthly in advance outside the app. There is no online checkout, subscription or automatic renewal. Requires administrator access or a hosting account in good standing. Unused edit hours do not carry forward.
- **Public notes:** Contact us to start monthly maintenance. The ₹600 monthly fee is invoiced outside the app.
- **Media slots:** 1 cover image · 1 screenshot of a maintenance report

#### 10. Business Maintenance — ₹1,000 / month (INR)
- **Category:** Website Development
- **upiPrice:** — *(monthly fee billed outside the app; no online checkout)*
- **purchaseMode:** `EXTERNAL_BILLING` *(no subscription, renewal or wallet deduction)*
- **Credits:** — *(not offered; no online checkout for this Plan)* · **showCreditsToClient:** `false`
- **deliveryDuration:** — *(recurring service; no single completion date)*
- **campaignDurationDays:** —
- **planRevisions:** —
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Priority monthly maintenance for a business website, including updates, security checks and a monthly performance summary.
- **Included:**
  - Core and plugin updates with staging check
  - Daily backup with 30-day retention
  - Security scan and malware check
  - Up to 5 hours of content and layout edits per month
  - Priority email support with a 12–24 hour response target
  - Monthly performance and uptime summary
- **Excluded:** Redesign, new features or pages, custom development, third-party licence fees, out-of-hours emergency work.
- **Service conditions:** The monthly fee is ₹1,000, billed monthly in advance outside the app. There is no online checkout, subscription or automatic renewal. Requires administrator access. Unused edit hours do not carry forward. Security incidents caused by client-side credentials are out of scope.
- **Public notes:** Contact us to start monthly maintenance. The ₹1,000 monthly fee is invoiced outside the app. Priority response applies during business hours.
- **Media slots:** 1 cover image · 1 screenshot of a monthly summary

---

### INTEGRATION SERVICES

> **Approved (ABC-01, final): fixed price, directly purchasable.** ₹1,500 and ₹600 are the real checkout prices. Both Plans are `purchaseMode = DIRECT` and can be bought through the normal cart, by UPI or Credits.

#### 11. Payment Gateway Integration — ₹1,500 (INR)
- **Category:** Integration Services
- **upiPrice:** `1500` *(fixed checkout price)*
- **purchaseMode:** `DIRECT` *(normal cart checkout; no enquiry gate)*
- **Credits:** — *(no Credits price has been supplied)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `5` working days *(typical, from gateway approval)*
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Integration of an Indian payment gateway into your existing website, including test-mode verification and live configuration.
- **Included:**
  - Integration of one gateway (Razorpay, PayU, Cashfree or Stripe)
  - Test-mode setup and end-to-end test payment
  - Live key configuration
  - Success, failure and callback handling
  - One revision
- **Excluded:** Merchant account approval and KYC, gateway subscription fees, multi-currency setup, subscriptions or EMI customisation, PCI compliance certification, custom checkout design.
- **Service conditions:** The price covers integration of one payment gateway into an existing website, including test mode, live keys and callback handling. Gateway account approval and KYC are handled by the gateway and the client; if approval is delayed, we will pause the integration and resume once it is confirmed. Includes one revision.
- **Public notes:** Share your website URL and the gateway you want connected in the Task chat after purchase so integration can begin.
- **Media slots:** 1 cover image · 1 screenshot of a test payment · optional 1 GIF of checkout

#### 12. Other Tool Integration — ₹600 (INR)
- **Category:** Integration Services
- **upiPrice:** `600` *(fixed checkout price)*
- **purchaseMode:** `DIRECT` *(normal cart checkout; no enquiry gate)*
- **Credits:** — *(no Credits price has been supplied)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `3` working days *(typical, single tool)*
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Connection of a third-party tool to your website or workflow, such as analytics, chat, forms, CRM or marketing pixels.
- **Included:**
  - Integration of one third-party tool
  - Installation, configuration and verification
  - Basic event or form mapping
  - One revision
- **Excluded:** Tool subscription fees, custom API development, data migration, multi-tool pipelines, ongoing monitoring.
- **Service conditions:** The price covers installation and configuration of one third-party tool, including basic event or form mapping and one revision. You must already hold a valid account with the tool and the access needed for setup. If access or tool approval is delayed, we will pause the integration and resume once it is available.
- **Public notes:** Tell us in the Task chat after purchase which tool you want connected and share the access we need to set it up.
- **Media slots:** 1 cover image · 1 screenshot of a working integration

---

### GOOGLE BUSINESS PROFILE

#### 13. GMB — 4 Post Creation — ₹600 (INR)
- **Category:** Google Business Profile
- **upiPrice:** `600`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `3` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Four ready-to-publish Google Business Profile posts, written and designed to your offer and brand.
- **Included:**
  - 4 post graphics in GMB-recommended sizes
  - 4 matching captions with a clear call to action
  - One revision round across the set
  - Files delivered for publishing by you
- **Excluded:** Publishing or scheduling (available separately), photography, video posts, landing pages, keyword research beyond the supplied offer.
- **Service conditions:** Client supplies brand colours, logo and offer details. Posts are delivered as files; publishing is a separate service.
- **Public notes:** Add this and GMB Publishing together as a combo to save.
- **Media slots:** 4 images (one per post) or 1 cover + 2 samples

#### 14. GMB — 4 Post Publishing — ₹600 (INR)
- **Category:** Google Business Profile
- **upiPrice:** `600`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `2` working days
- **campaignDurationDays:** —
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Publishing of four client-supplied posts to your Google Business Profile, scheduled for consistent activity.
- **Included:**
  - Publishing of 4 supplied posts
  - Scheduling across an agreed 4-week window (or as instructed)
  - Verification that each post is live
- **Excluded:** Content creation, graphic design, review responses, profile verification, changes to business details.
- **Service conditions:** Client supplies final images and captions. Administrator access to the profile (or an invitation) is required. Posts rejected by Google for policy reasons must be revised by the client.
- **Public notes:** Share profile access and the four posts after purchase.
- **Media slots:** 1 cover image · 1 screenshot of published posts

#### 15. GMB — 1 Business Listing / Citation — ₹600 (INR)
- **Category:** Google Business Profile
- **upiPrice:** `600`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `2` working days
- **campaignDurationDays:** —
- **planRevisions:** `0`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Creation or correction of one business listing or citation with consistent name, address, phone and category details.
- **Included:**
  - One listing or citation submission per order
  - Consistent NAP details (name, address, phone)
  - Category and description setup
  - Submission confirmation
- **Excluded:** Google Business Profile verification, duplicate removal, review management, multiple directories, paid directory fees.
- **Service conditions:** One listing per order. Client supplies verified business details. The directory's own approval timeline is outside our control.
- **Public notes:** Order a second unit for each additional listing.
- **Media slots:** 1 cover image · 1 screenshot of a listing

#### 16. GMB Combo — 4 Posts (Creation + Publishing) — ₹1,000 (INR)
- **Category:** Google Business Profile *(GMB Combo group)*
- **upiPrice:** `1000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `4` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Four Google Business Profile posts created and published for you — a complete monthly posting package at a lower combined price.
- **Included:**
  - 4 post graphics and captions
  - Publishing and scheduling across an agreed 4-week window
  - Live verification of each post
  - One revision round before publishing
- **Excluded:** Video posts, photography, review responses, profile verification, paid promotion.
- **Service conditions:** Client supplies brand assets and offers, and grants profile access. Posts must be approved before the publishing window opens.
- **Public notes:** Saves ₹200 compared with ordering Creation and Publishing separately.
- **Media slots:** 1 cover image · 4 post images or 3 samples

#### 17. GMB Combo — 4 Posts + 4 Citations — ₹2,000 (INR)
- **Category:** Google Business Profile *(GMB Combo group)*
- **upiPrice:** `2000`
- **Credits:** — *(awaiting decision)* · **showCreditsToClient:** `false`
- **deliveryDuration:** `5` working days
- **campaignDurationDays:** —
- **planRevisions:** `1`
- **allInclusive:** `false`
- **estimatedResults:** —
- **Description:** Four created and published Google Business Profile posts plus four business citations, strengthening local visibility and listing consistency.
- **Included:**
  - 4 post graphics and captions, published and verified
  - 4 business listing / citation submissions with consistent NAP details
  - One revision round on the posts
  - Submission confirmations
- **Excluded:** Google Business Profile verification, review management, paid directories, duplicate cleanup, video posts.
- **Service conditions:** Client supplies verified business details and profile access. Directory approval timelines are outside our control. Citation sites are chosen from a standard set agreed at order time.
- **Public notes:** Best value for local businesses starting out on Google.
- **Media slots:** 1 cover image · 2 screenshots (posts and citations)

---

## 4. Approved decisions and remaining inputs

**Resolved — do not re-open**

1. **Integration Plans 11 and 12 — fixed price, directly purchasable (ABC-01 final).** Payment Gateway Integration is ₹1,500 and Other Tool Integration is ₹600. Both carry `purchaseMode = DIRECT` and are bought through the existing cart, by UPI or Credits, like every other fixed-price Plan. They are visible under the normal Plan visibility rules and have no enquiry requirement, negotiated price or separate quotation flow.
2. **Maintenance Plans 9 and 10 — monthly billing outside the app (ABC-02 approved).** ₹600 / ₹1,000 per month are informational content. There is no online UPI or Credits checkout, no subscription, no automatic renewal and no recurring wallet deduction. The monthly price is never converted into a one-time price and no prepaid package is offered. The plan carries `purchaseMode = EXTERNAL_BILLING`.
3. **Instagram shortfall policy (Plans 3–6) — approved.** The wording in each plan is final and is the only shortfall policy present in the catalogue.

**Still required before any further commercial change**

4. **Credits prices for all 17 plans.** None has been invented and none will be, so `Credits = —` and `showCreditsToClient = false`. The credits checkout guard now rejects any Plan without a positive credit price (`PLAN_CREDITS_PRICE_MISSING`), so a zero-credit checkout is no longer possible. Credits stay optional: the 13 fixed-price Plans sell by UPI.
5. **Instagram deliverable.** Confirm the views apply to a public Reel/Post (not Stories), and that no follower/like/comment outcome is promised.
6. **Revisions.** I assumed 1 for video, editing and combos; 2 for Business Website; 0 for publishing, citations and view campaigns. Confirm.
7. **Page counts.** Basic Website = 5 pages, Business Website = 10 pages. Confirm.
8. **Delivery durations.** Video 3–4 days, websites 10/15 days, integration 3/5 days, GMB 2–5 days. Confirm against your capacity.
9. **Tax treatment.** The approval flow already warns that invoice/tax treatment needs review. Confirm whether the listed INR prices are GST-inclusive, and the SAC codes to use on invoices.
10. **GMB Combo grouping.** Grouping is by the `GMB Combo —` title prefix inside Google Business Profile. A separate sub-group section would require a schema/UI change and is not proposed here.

---

## 5. Media placeholders

Every plan above lists its media slots. Uploads go to `planMedia` (max 4 per plan: `image`, `video` or `gif`, each with a URL) and `featureImage` for the card cover. Suggested sizes: cover 1200×675 (16:9), card 800×600, sample GIF ≤ 3 seconds and ≤ 5 MB. Nothing has been uploaded.
