/**
 * Canonical default content for the public legal pages.
 *
 * This module is the SINGLE SOURCE OF TRUTH for legal page defaults. It is
 * consumed by:
 *   - src/models/LegalPage.js        (ensureDefaults / getDefaults - seed only, $setOnInsert)
 *   - src/scripts/refreshLegalPages.js (force-update migration, $set)
 *
 * Content rules applied here:
 *   - All branding is "Go Viral Ads" (goviralads.com). No legacy brand names.
 *   - Every statement that could be proven from this codebase was verified
 *     against the implementation before being written (see PROVEN notes).
 *   - Anything that is genuinely a business decision and could NOT be proven
 *     from code is left as an explicit "[CONFIRM REQUIRED: ...]" marker.
 *     Those markers are stripped from the public server-rendered HTML by
 *     src/services/legalContentService.js so they never reach an end user,
 *     while remaining visible to the business owner in the Admin Panel.
 */

const SUPPORT_EMAIL = 'support@goviralads.com';
const BUSINESS_EMAIL = 'info@goviralads.com';
const SITE = 'goviralads.com';
const API_SITE = 'api.goviralads.com';

/**
 * Public, JavaScript-free URLs.
 *
 * Both are served by the backend as complete server-rendered HTML documents
 * (GET /public/legal/:slug/view), so they load for Google reviewers, crawlers
 * and users with JavaScript disabled. The React client app requires JavaScript
 * and therefore cannot be the published Play Console URL.
 */
const PRIVACY_POLICY_URL = `https://${API_SITE}/public/legal/privacy-policy/view`;
const ACCOUNT_DELETION_URL = `https://${API_SITE}/public/legal/account-deletion/view`;

function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * @returns {Array<{slug:string,title:string,content:string,metaDescription:string}>}
 */
function buildLegalDefaults() {
  const privacyPolicy = `<h2>Privacy Policy</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>
<p>Last updated: ${today()}</p>

<h3>1. Introduction</h3>
<p>This Privacy Policy explains what personal data Go Viral Ads ("we", "our", or "us") collects, why we collect it, who we share it with, how long we keep it, and the rights you have over it. It applies to the Go Viral Ads website (${SITE}), the Go Viral Ads mobile application, and the Go Viral Ads API (${API_SITE}).</p>
<p>By creating an account or using the service you confirm that you have read this Privacy Policy.</p>

<h3>2. Information We Collect</h3>
<p>The service processes the account, payment, campaign and technical information described below to operate advertising services.</p>
<ul>
<li><strong>Account data you provide:</strong> full name, email address, phone number, company name, and a password. Passwords are stored only as a one-way bcrypt hash and can never be read back.</li>
<li><strong>Billing data you provide (optional):</strong> billing name, address, city, state, PIN code, country and GSTIN. This is used only to generate your invoices.</li>
<li><strong>Financial records:</strong> wallet credit balance, wallet transaction history, recharge requests including the payment reference you submit, subscription and credit-plan purchases, orders, invoices and receipts.</li>
<li><strong>Content you upload:</strong> files, images, video and audio (including voice recordings) that you attach to orders, tasks or support tickets, and the text of support messages you send.</li>
<li><strong>Technical data:</strong> push-notification registration tokens, your browser/app user-agent string, device platform, and IP addresses recorded in server request logs.</li>
<li><strong>Usage data:</strong> the pages and features you use, task and order progress events, and timestamps. This is used for service operation and support, not for advertising.</li>
</ul>
<p><strong>Application permissions and tracking:</strong> the website does not request location, contacts, SMS or call-log access. You choose the files you upload. The inspected application source does not integrate advertising identifiers or a Meta Pixel. Hosting services, external media and advertising platforms may separately process technical information. [CONFIRM REQUIRED: verify the deployed website, mobile build and externally configured tracking before publication.]</p>

<h3>3. How We Use Your Information</h3>
<ul>
<li>To create and operate your account and authenticate you securely.</li>
<li>To process wallet recharges, credit-plan purchases, orders and refunds.</li>
<li>To deliver the advertising services you purchase and to track their progress.</li>
<li>To generate invoices, receipts and applicable tax records.</li>
<li>To send transactional notifications about your account, orders, subscriptions and support tickets.</li>
<li>To respond to your support requests.</li>
<li>To detect and prevent fraud, abuse and unauthorised access.</li>
<li>To comply with legal, tax and accounting obligations.</li>
</ul>
<p>We do not use your personal data for automated decision-making that produces legal effects, and we do not sell or rent it.</p>

<h3>4. Cookies and Local Storage</h3>
<p>The service uses browser <strong>local storage</strong> to keep your signed-in session token and to remember your cookie-consent choice. These are strictly necessary for the app to function.</p>
<p>The application source does not integrate a Meta Pixel or advertising analytics SDK. External media and linked platforms may process connection information under their own policies. Clearing local storage removes locally stored session and preference data; signing out removes the sign-in session. [CONFIRM REQUIRED: owner to verify any externally configured analytics, Pixel, server-side events and retention settings before publication.]</p>

<h3>5. Third-Party Processors We Use</h3>
<p>The application supports the following service providers. Data handling depends on the enabled integrations and each provider's role and terms. [CONFIRM REQUIRED: verify which providers are enabled and their processing locations and retention settings.]</p>
<ul>
<li><strong>MongoDB Atlas</strong> (MongoDB, Inc.) &mdash; managed database hosting for account, order, wallet and support records.</li>
<li><strong>Render</strong> (Render Services Inc.) &mdash; hosting of the Go Viral Ads backend API; receives server request logs including IP addresses.</li>
<li><strong>Vercel</strong> (Vercel Inc.) &mdash; hosting of the Go Viral Ads client web application.</li>
<li><strong>Cloudflare</strong> (Cloudflare, Inc.) &mdash; DNS, content delivery, and Cloudflare R2 object storage for media you upload.</li>
<li><strong>Cloudinary</strong> (Cloudinary Ltd.) &mdash; storage and delivery optimisation of images and video you upload.</li>
<li><strong>Resend</strong> (Resend Inc.) &mdash; delivery of transactional email (account, order, invoice and support messages).</li>
<li><strong>Google Firebase Cloud Messaging</strong> (Google LLC) &mdash; delivery of push notifications; receives your device push registration token.</li>
<li><strong>Google Fonts</strong> (Google LLC) &mdash; delivery of web fonts used in the interface.</li>
</ul>
<p>Campaign delivery may require sharing the creative, destination/profile link and campaign instructions with the advertising platform selected for your order, such as Meta. Those platforms process campaign interactions under their own privacy policies. This differs from tracking visitors to our website. We disclose data where required by applicable law.</p>

<h3>6. Data Sharing Within the Service</h3>
<p>Orders, tasks and progress data you create are visible to the Go Viral Ads staff and to the employees assigned to deliver your work, strictly to the extent needed to fulfil your order. Access is role-restricted: a client account can only ever read and modify its own data.</p>

<h3>7. Data Retention and Deletion</h3>
<p>We keep personal data only as long as it is needed for the purpose it was collected, or as required by law.</p>
<ul>
<li><strong>While your account is active:</strong> account, wallet, order, task and support data is retained so the service can operate.</li>
<li><strong>When you delete your account:</strong> the self-service flow removes the account record and listed nonfinancial records, including push tokens, notifications, support tickets, reminder logs and team assignments. Further authenticated requests are rejected once the account no longer exists. Purchase requests, subscription entitlements, tasks, orders, payment references and issued invoice billing snapshots remain unchanged and may contain identifying information. Account deletion is not complete erasure or anonymization.</li>
<li><strong>Financial records:</strong> transaction, invoice, receipt and order records may be retained to meet legal, accounting and dispute-resolution obligations. Retention periods and the extent of identification retained require confirmation by the business and its advisers.</li>
<li><strong>Server logs:</strong> hosting providers process request logs for security and operation. Their retention depends on the configured service.</li>
<li><strong>Backups and uploaded media:</strong> provider-held copies and files may remain after application records are removed. Their deletion and retention depend on the provider and configured processes.</li>
</ul>
<p><strong>[CONFIRM REQUIRED: approve record-specific retention periods, legal holds, retained identifying information, external-media deletion and backup handling. No automatic financial-record purge is established by the inspected code. Review these disclosures before publication.]</strong></p>
<p><strong>How to delete your account:</strong></p>
<ol>
<li>In the app or website, open <strong>Profile &rarr; Delete Account</strong>, enter your current password and type the confirmation phrase shown on screen.</li>
<li>Or visit our public deletion page, which explains every option: <a href="${ACCOUNT_DELETION_URL}">${ACCOUNT_DELETION_URL}</a>.</li>
<li>Or email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> from the address registered on your account.</li>
</ol>
<p>Email deletion requests require ownership verification. Support will confirm the handling and completion of the request. You cannot recover an account once deletion is complete.</p>

<h3>8. Data Security</h3>
<p>We apply: bcrypt password hashing, JSON Web Token authentication with role-based authorisation, TLS/HTTPS for all traffic, per-client data isolation enforced server-side, and least-privilege access for our own staff. No payment card data is stored by us &mdash; recharge verification uses a payment reference you supply.</p>
<p>No system is perfectly secure. If a breach affecting your personal data occurs, we will notify you and the applicable regulator as required by law.</p>

<h3>9. Your Rights</h3>
<p>Subject to applicable law (including the Digital Personal Data Protection Act, 2023), you may:</p>
<ul>
<li>Access the personal data we hold about you (most of it is visible directly in your account).</li>
<li>Correct inaccurate or incomplete data (Profile and billing details are editable in-app).</li>
<li>Delete your account and personal data.</li>
<li>Withdraw consent for push notifications and marketing-style communications at any time.</li>
<li>Grieve any data-protection concern.</li>
</ul>
<p>To exercise a right or raise a privacy concern, email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>. [CONFIRM REQUIRED: owner to approve the privacy-request process, responsible contact and response period.]</p>
<p><strong>Privacy contact:</strong> ${SUPPORT_EMAIL} (${SITE})</p>

<h3>10. Children's Privacy</h3>
<p>Go Viral Ads is a business-to-business advertising service intended solely for users who are <strong>18 years of age or older</strong>. It is not directed at children and we do not knowingly collect personal data from anyone under 18.</p>
<p>Account registration requires you to confirm that you are at least 18. If we learn that personal data has been provided by a person under 18, we will delete that account and its personal data promptly. A parent or guardian who believes a child has provided us personal data should contact <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>

<h3>11. International Data Transfers</h3>
<p>Our service providers operate data centres in multiple countries, so some personal data may be processed outside India. Where that happens we rely on our processors' contractual and security commitments, and we transfer only the data technically required to run the service.</p>

<h3>12. Changes to This Policy</h3>
<p>Policy changes are reviewed before publication. Review the published revision date for updates. [CONFIRM REQUIRED: approve how material changes will be communicated and any consent requirements.]</p>

<h3>13. Contact Us</h3>
<p>Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
<p>Business enquiries: <a href="mailto:${BUSINESS_EMAIL}">${BUSINESS_EMAIL}</a></p>
<p>Website: ${SITE}</p>
<p>Privacy Policy (no-JavaScript version): <a href="${PRIVACY_POLICY_URL}">${PRIVACY_POLICY_URL}</a></p>`;

  const termsOfService = `<h2>Terms of Service</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>
<p>Last updated: ${today()}</p>

<h3>1. Acceptance of Terms</h3>
<p>By accessing or using Go Viral Ads (${SITE}), including the mobile application and the API, you agree to be bound by these Terms of Service and by our Privacy Policy. If you do not agree, you must not use the service.</p>

<h3>2. Description of Service</h3>
<p>Go Viral Ads is an online platform through which clients purchase advertising and marketing promotion services, submit the content to be promoted, and track delivery progress. Services are fulfilled by Go Viral Ads staff and assigned employees.</p>
<p>Numerical campaign outcomes are estimates, not guarantees. Campaign performance may vary based on audience, market conditions and campaign strategy. We do not guarantee followers, likes, engagement, leads or sales. See each plan's service conditions and shortfall policy before purchasing.</p>

<h3>3. User Accounts</h3>
<p>To use the service you must create an account. New registrations are reviewed by our team before access is enabled; you can sign in and purchase once your account has been approved. Accounts that breach these Terms, applicable law or platform policies may be suspended or terminated.</p>
<p>You agree to:</p>
<ul>
<li>Be at least 18 years of age. The service is not available to anyone under 18.</li>
<li>Provide accurate and complete registration information and keep it current.</li>
<li>Maintain the confidentiality of your credentials and accept responsibility for activity under your account.</li>
<li>Notify us immediately at ${SUPPORT_EMAIL} of any unauthorised access.</li>
<li>Operate a single account. Multiple accounts used to abuse promotions or systems may be terminated.</li>
</ul>
<p>You may delete your account at any time from <strong>Profile &rarr; Delete Account</strong>, from our public deletion page at <a href="${ACCOUNT_DELETION_URL}">${ACCOUNT_DELETION_URL}</a>, or by emailing ${SUPPORT_EMAIL}. Deletion is permanent and is governed by the retention rules in our Privacy Policy.</p>

<h3>4. Plans, Credits and Subscriptions</h3>
<p>Subscription purchases grant the stated base and bonus credits for the configured validity displayed at purchase. Subscription credits are separate from non-expiring wallet recharge credits. Check the credit source and validity before paying.</p>
<ul>
<li><strong>No auto-renewal.</strong> Purchases are one-time. There is no automatic renewal and no recurring charge. When the validity period ends the subscription is deactivated automatically and any unused subscription credits lapse.</li>
<li><strong>Spend order.</strong> Subscription credits are consumed before your wallet balance.</li>
<li><strong>Renewal.</strong> To continue, you purchase a new plan. We send reminder notifications before and after expiry; a reminder is not a charge.</li>
<li><strong>Cancellation.</strong> You cancel simply by not renewing. There is no cancellation fee.</li>
</ul>

<h3>5. Wallet and Credits</h3>
<ul>
<li><strong>Wallet credits do not expire</strong> and remain available until spent.</li>
<li><strong>Value.</strong> Credits are service entitlements, not a fixed INR exchange rate. The purchase shows the money payable and total credits issued, including any bonus. Direct UPI service prices are independently configured; a 5,000-credit service does not necessarily cost &#8377;5,000.</li>
<li><strong>Service scope.</strong> Equivalent UPI and credit purchases include the same stated deliverables. An all-inclusive package includes its stated campaign promotion; no additional recharge payment is required for that scope. Separately excluded work requires agreement before any additional purchase.</li>
<li><strong>Recharge is a request-and-verify process.</strong> You submit a recharge amount together with a payment reference for a payment you have already made through the payment channel we specify. An administrator verifies the payment and then approves the request, at which point the credits are added to your wallet. Credits are not added before verification.</li>
<li><strong>Nature of credits.</strong> Credits are prepaid service entitlements for this platform. Unused purchased credits are normally non-refundable. An exceptional refund requires Admin approval and a recorded reason, subject to applicable law.</li>
<li><strong>Platform.</strong> Credits purchased on one platform are usable across the Go Viral Ads service. Where you install the Android application distributed through Google Play, purchases of credits and plans are governed by the payment rules stated at the point of sale in that build.</li>
</ul>

<h3>6. Payment Terms, Invoices and GST</h3>
<ul>
<li>Money prices are denominated in Indian Rupees (INR); credit prices are labeled separately.</li>
<li>Go Viral Ads does not process payment card data and does not store card details. Payment is made through the channel specified at the time of your recharge request and verified by an administrator using the payment reference you supply.</li>
<li>An invoice is generated for each approved recharge and each approved subscription purchase.</li>
<li>The displayed direct UPI price is the final package payment. Tax disclosures and invoices must reflect the applicable treatment; credits consumed are not a second payment. [CONFIRM REQUIRED: CA to confirm GST registration, inclusive pricing, recharge, bonus-credit and subscription tax treatment before publishing.]</li>
<li>Invoices are downloadable from your account where client download has been enabled by the administrator.</li>
<li>You are responsible for the accuracy of the billing details and GSTIN you provide.</li>
</ul>

<h3>7. Your Content</h3>
<p>You retain ownership of the content you upload. You grant Go Viral Ads a limited, non-exclusive licence to store, process, reproduce and distribute that content solely to deliver the services you purchased.</p>
<p>You represent and warrant that your content is lawful, that you hold all necessary rights to it, and that it does not infringe third-party rights, defame, deceive, or promote anything prohibited by law or by the policies of the platform on which it will be promoted.</p>
<p>We may refuse or remove content that violates these Terms, applicable law, or a third-party platform's policies. We may suspend delivery of an order whose content we cannot lawfully promote.</p>

<h3>8. Prohibited Use</h3>
<p>You agree not to:</p>
<ul>
<li>Use the platform for any unlawful purpose or to promote unlawful, hateful, deceptive or adult content.</li>
<li>Use the platform to generate fraudulent engagement, spam, or activity that violates a third-party platform's terms of service.</li>
<li>Create multiple accounts to abuse promotions or systems.</li>
<li>Attempt to gain unauthorised access to our systems, or to access another user's data.</li>
<li>Interfere with the platform's operation or other users' experience.</li>
<li>Use automated tools, scrapers or bots to interact with the platform without our written permission.</li>
<li>Resell or redistribute access to the platform.</li>
</ul>

<h3>9. Intellectual Property</h3>
<p>All content, features and functionality of Go Viral Ads &mdash; including the interface, text, graphics, logos and software &mdash; are owned by us or our licensors and are protected by copyright, trademark and other intellectual property laws. Nothing in these Terms transfers ownership to you.</p>

<h3>10. Availability and Changes to the Service</h3>
<p>We aim for continuous availability but do not warrant that the service will be uninterrupted, timely or error-free. We may change, suspend or discontinue features, and we may perform maintenance that causes brief interruptions.</p>

<h3>11. Limitation of Liability</h3>
<p>To the maximum extent permitted by law, Go Viral Ads shall not be liable for any indirect, incidental, special, consequential or punitive damages, or for lost profits, lost revenue, lost engagement or loss of data arising from your use of the service. Our total aggregate liability shall not exceed the amount you paid to us in the 12 months preceding the claim.</p>

<h3>12. Termination</h3>
<p>We may suspend or terminate your account if you violate these Terms, if required by law or regulatory obligation, or if your account has been inactive for an extended period. You may terminate at any time by deleting your account.</p>
<p>Upon termination, any remaining wallet balance is handled as set out in the Refund Policy, and your personal data is handled as set out in the Privacy Policy.</p>

<h3>13. Governing Law and Jurisdiction</h3>
<p>These Terms are governed by the laws of India. Disputes are subject to the exclusive jurisdiction of the competent courts in India.</p>
<p><strong>[CONFIRM REQUIRED: replace the jurisdiction sentence above with the city and state of the registered business, for example "the courts at Mumbai, Maharashtra, India". This marker is hidden from the published page.]</strong></p>

<h3>14. Severability and Entire Agreement</h3>
<p>If any provision is held unenforceable, the remainder continues in effect. These Terms, together with the Privacy Policy and the Refund Policy, are the entire agreement between you and Go Viral Ads regarding the service.</p>

<h3>15. Changes to Terms</h3>
<p>We may modify these Terms at any time. Material changes are notified in-app or by email, and the "Last updated" date is revised. Continued use after a change constitutes acceptance.</p>

<h3>16. Contact</h3>
<p>Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
<p>Business enquiries: <a href="mailto:${BUSINESS_EMAIL}">${BUSINESS_EMAIL}</a></p>
<p>Website: ${SITE}</p>`;

  const refundPolicy = `<h2>Refund Policy</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>
<p>Last updated: ${today()}</p>

<h3>1. General Policy</h3>
<p>This policy distinguishes credit reversals from cash refunds. There is no normal cash refund once task work has commenced. Eligible exchange or replacement requires Admin approval. Unused purchased credits are normally non-refundable; exceptional refunds require an Admin-reviewed reason and remain subject to applicable law.</p>

<h3>2. Rejected Orders and Credit Reversals</h3>
<p>Orders require Admin approval before tasks are created. When a credit-paid pending order is rejected, eligible credits are returned to their recorded subscription and wallet source pools only when the original deduction is reliably recorded. Missing or inconsistent historical records require manual review; a review marker is not proof that a refund occurred. Direct UPI rejection does not automatically issue a cash refund. Contact support for review of any payment actually received.</p>

<h3>3. Wallet Recharge</h3>
<p>Recharge requests are verified before credits are added. If a recharge request is rejected during verification, no credits are added and no refund arises within the platform; any dispute about the underlying payment must be raised with the payment channel you used, and we will provide the verification record on request.</p>
<p>Once recharge credits have been added to your wallet they are a prepaid service entitlement. They are not redeemable for cash, except where required by applicable law or where a refund is due under section 6.</p>
<p>Admin may approve an exceptional refund with a recorded reason. Approval and any separate settlement must be confirmed explicitly.</p>

<h3>4. Credit Plans and Subscriptions</h3>
<ul>
<li>Subscription plans are one-time purchases with a stated validity period. Wallet recharge packs issue non-expiring wallet credits. There is no auto-renewal, so there is no recurring charge to cancel.</li>
<li>Unused subscription credits lapse when the validity period ends. Lapsed credits are not refunded.</li>
<li>Subscription credits are consumed before your wallet balance.</li>
<li>If a plan cannot be delivered because of a fault on our side, you may request a credit adjustment under section 6.</li>
</ul>

<h3>5. Completed Services</h3>
<p>Services that have been fully delivered and marked complete are not refundable. Funds already spent from your wallet on completed tasks are not refundable.</p>

<h3>6. Refund Eligibility</h3>
<p>Refunds or credit adjustments may be issued for:</p>
<ul>
<li>Services not delivered as described in the plan.</li>
<li>Technical faults on our platform that prevented delivery.</li>
<li>Duplicate or erroneous charges.</li>
<li>Rejected pending orders subject to the source verification described in section 2.</li>
</ul>
<p>For a qualifying campaign shortfall, contact support with the order reference and campaign evidence. Subject to the published plan conditions, an Admin may approve an extension, eligible replacement or credit adjustment. Numerical estimates do not create an automatic full-refund entitlement. Campaign performance may vary based on audience, market conditions and campaign strategy.</p>
<p><strong>[CONFIRM REQUIRED: optionally publish a fixed number of days after delivery within which a service issue may be raised. This marker is hidden from the published page.]</strong></p>

<h3>7. How to Request a Refund</h3>
<ol>
<li>Raise a support ticket in the app, or email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</li>
<li>Include your registered email address, the order or transaction reference, and a description of the issue.</li>
<li>Our team reviews the request and responds to you by email or through your support ticket.</li>
<li>Support will confirm the approved remedy and its completion. Credit reversals preserve source pools; cash settlement, where exceptionally approved, is handled separately.</li>
</ol>

<h3>8. Account Deletion and Remaining Balance</h3>
<p>Deleting your account permanently removes access to any remaining wallet balance. If you hold an unused balance you should request a review under section 7 <strong>before</strong> deleting your account. Protected financial and audit records remain unchanged and may contain identifying information. Account deletion does not cancel a payment, issue a refund or promise complete erasure. Retention periods and legal holds require business and adviser review.</p>

<h3>9. Non-Refundable Items</h3>
<ul>
<li>Services fully delivered and completed.</li>
<li>Credits already spent on completed tasks.</li>
<li>Subscription credits that lapsed at the end of their validity period.</li>
</ul>

<h3>10. Processing Time</h3>
<p>Review and settlement are separate steps. Completion is confirmed only after a credit reversal or an approved external settlement has actually occurred. External settlement timing depends on the payment channel.</p>
<p><strong>[CONFIRM REQUIRED: optionally publish a fixed refund review SLA in business days and a fixed external settlement window. This marker is hidden from the published page.]</strong></p>

<h3>11. Contact</h3>
<p>Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
<p>Website: ${SITE}</p>`;

  const contactUs = `<h2>Contact Us</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>

<h3>Get in Touch</h3>
<p>We are here to help. If you have any questions, concerns, privacy requests or feedback, please reach out using the details below.</p>

<h3>Customer Support</h3>
<p>For technical support, account issues, order and refund queries, or any privacy or data-deletion request:</p>
<p>Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>

<h3>Business Inquiries</h3>
<p>For partnerships, collaborations or business opportunities:</p>
<p>Email: <a href="mailto:${BUSINESS_EMAIL}">${BUSINESS_EMAIL}</a></p>

<h3>Business Contact Address</h3>
<p><strong>[CONFIRM REQUIRED: registered business address, city, state, PIN code and country]</strong></p>
<p>A postal address is available on request &mdash; email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>

<h3>Phone and WhatsApp</h3>
<p><strong>[CONFIRM REQUIRED: contact phone number]</strong></p>
<p><strong>[CONFIRM REQUIRED: WhatsApp number]</strong></p>
<p>Phone and WhatsApp contact details are available on request by email.</p>

<!-- Business hours and response periods are removed until the business
     supplies verified values: an unconfirmed placeholder is stripped at render
     time and would otherwise leave an empty heading on the public page. -->

<h3>Support Through the Platform</h3>
<p>Signed-in users can also raise support tickets directly through the Go Viral Ads app for faster resolution and full attachment support.</p>`;

  const about = `<h2>About Go Viral Ads</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>

<h3>Who We Are</h3>
<p>Go Viral Ads is an online advertising and marketing platform based in India. We connect businesses with promotion services that help them grow their reach and engage their target audience.</p>

<h3>What We Do</h3>
<p>We provide a platform where clients can:</p>
<ul>
<li>Browse and purchase advertising plans and credit packs tailored to different business needs.</li>
<li>Submit the content to be promoted and track delivery progress in real time.</li>
<li>Manage their wallet balance, subscriptions, invoices and transaction history.</li>
<li>Raise support tickets and communicate with our team.</li>
</ul>

<h3>Our Mission</h3>
<p>To make digital advertising accessible, transparent and measurable for businesses of all sizes &mdash; with clear pricing and no hidden charges.</p>

<h3>Our Values</h3>
<ul>
<li><strong>Transparency:</strong> clear pricing, itemised invoices, visible progress on every order.</li>
<li><strong>Service review:</strong> qualifying delivery issues are reviewed under the plan conditions and Refund Policy; an estimate shortfall does not automatically entitle you to a full refund.</li>
<li><strong>Privacy:</strong> we collect the minimum data needed and never sell it.</li>
<li><strong>Customer focus:</strong> responsive support and accountable service delivery.</li>
</ul>

<h3>Platform Features</h3>
<ul>
<li>Advertising plans across multiple categories.</li>
<li>Real-time task tracking and progress monitoring.</li>
<li>Wallet and credit-plan management with full transaction history.</li>
<li>Invoice and receipt records where enabled, subject to confirmed tax treatment.</li>
<li>Dedicated support ticket system.</li>
<li>Admin-managed quality assurance for all services.</li>
</ul>

<h3>Get Started</h3>
<p>Create an account at ${SITE}. New registrations are reviewed and approved before access is enabled, so you can sign in and purchase once your account has been approved. Work starts only after the order is approved.</p>
<p>Questions? Write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>`;

  const accountDeletion = `<h2>Delete Your Account</h2>
<p><strong>Go Viral Ads</strong> (${SITE})</p>
<p>Last updated: ${today()}</p>

<h3>1. How to Delete Your Account</h3>
<p><strong>Option 1 &mdash; inside the app or website (immediate)</strong></p>
<ol>
<li>Sign in to your Go Viral Ads client account.</li>
<li>Open <strong>Profile</strong>.</li>
<li>Go to <strong>Delete Account</strong>.</li>
<li>Read the summary of exactly what will be erased and what will be retained.</li>
<li>Enter your current password, then type <code>DELETE MY ACCOUNT</code> exactly as shown.</li>
<li>Confirm. Deletion runs immediately and cannot be undone.</li>
</ol>
<p><strong>Option 2 &mdash; by email (if you cannot sign in)</strong></p>
<p>Send a deletion request from the email address registered on your account to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> with the subject <strong>Account deletion request</strong>. Support verifies ownership and confirms the handling and completion of the request.</p>

<h3>2. What Is Erased Immediately</h3>
<ul>
<li>Your sign-in is revoked on every device and your session token stops working.</li>
<li>Your account record itself, including your email address, name, phone number, company name, billing address, GSTIN and password hash.</li>
<li>Your push-notification registration tokens and all in-app notifications addressed to you.</li>
<li>Your support-ticket records and reminder logs. Files held in external storage may remain and require separate handling.</li>
<li>Your team assignments. Subscription purchase requests, entitlements and task audit records remain protected.</li>
<li>References to you inside shared announcements.</li>
</ul>

<h3>3. What We Retain, and Why</h3>
<p>Protected financial and audit records remain unchanged for accounting and dispute review. The account reference no longer resolves to a user, but retained billing snapshots, task and order content, and payment references may still identify you. This is not complete erasure or anonymization.</p>
<ul>
<li>Issued invoices, including their existing billing snapshots, amounts and tax details.</li>
<li>Receipts, orders, recharge verification records, subscription purchase requests and entitlement history.</li>
<li>Task audit records and associated content references.</li>
<li>Your wallet balance, transaction history and prospective credit-lot allocation evidence. Access to the balance ends; deletion does not rewrite it.</li>
<li>Staff commission and earnings accounting, which is our internal payroll record.</li>
</ul>
<p>[CONFIRM REQUIRED: approve record-specific retention periods, legal holds and handling of retained identifying information with legal and accounting advisers. External media and backups require separate review. No automatic financial-record purge or complete-erasure process is established.]</p>

<h3>4. Before You Delete</h3>
<ul>
<li><strong>Wallet balance:</strong> deletion permanently removes access to any remaining wallet credits. If you hold an unused balance, request a review under the Refund Policy <em>before</em> deleting.</li>
<li><strong>Active orders:</strong> you will lose access to order progress, delivered files and invoices. Download anything you need first.</li>
<li><strong>Irreversible:</strong> account deletion cannot be reversed. Retained financial and audit records do not restore account access.</li>
</ul>

<h3>5. Related Policies</h3>
<p>Full details of what we collect, who we share it with and how long we keep it are in the <a href="${PRIVACY_POLICY_URL}">Privacy Policy</a>.</p>

<h3>6. Contact</h3>
<p>Email: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
<p>Website: ${SITE}</p>`;

  return [
    {
      slug: 'privacy-policy',
      title: 'Privacy Policy',
      content: privacyPolicy,
      metaDescription:
        'Privacy Policy for Go Viral Ads &mdash; what data we collect, the third-party processors we use, how long we retain it, and how to delete your account.',
    },
    {
      slug: 'terms-of-service',
      title: 'Terms of Service',
      content: termsOfService,
      metaDescription:
        'Terms of Service for Go Viral Ads &mdash; accounts, credit plans, wallet and credits, payment and GST terms, acceptable use, and termination.',
    },
    {
      slug: 'refund-policy',
      title: 'Refund Policy',
      content: refundPolicy,
      metaDescription:
        'Refund Policy for Go Viral Ads &mdash; verified source-pool credit reversals, Admin-reviewed exceptions and shortfalls, and how to request a review.',
    },
    {
      slug: 'account-deletion',
      title: 'Delete Your Account',
      content: accountDeletion,
      metaDescription:
        'Delete your Go Viral Ads account: in-app and email request options, records removed, and financial records and external files that may remain.',
    },
    {
      slug: 'contact-us',
      title: 'Contact Us',
      content: contactUs,
      metaDescription:
        'Contact Go Viral Ads &mdash; support, business enquiries, privacy and account-deletion requests.',
    },
    {
      slug: 'about',
      title: 'About Us',
      content: about,
      metaDescription:
        'About Go Viral Ads &mdash; our advertising platform, mission, values and features.',
    },
  ];
}

module.exports = {
  buildLegalDefaults,
  SUPPORT_EMAIL,
  BUSINESS_EMAIL,
  SITE,
  API_SITE,
  PRIVACY_POLICY_URL,
  ACCOUNT_DELETION_URL,
};
