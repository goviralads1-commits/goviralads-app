// WhatsApp "Plan Inquiry" click-to-chat helper.
//
// Builds a standard wa.me link pre-filled with the details of the plan the
// visitor is currently viewing. The recipient number is the admin-configured
// "Plan Inquiry WhatsApp Number" (fetched from /public/agency-info) — it is
// never hardcoded here. WhatsApp opens with the message already typed but does
// NOT send it automatically, so the visitor can review/edit before sending.

/**
 * Build a WhatsApp click-to-chat URL for a plan inquiry.
 *
 * @param {string} whatsappNumber Admin-configured number (any formatting; stripped to digits).
 * @param {object} plan           The currently viewed plan ({ id/_id, title, offerPrice, creditCost }).
 * @param {string} [origin]       Absolute origin for the plan link (defaults to window.location.origin).
 * @returns {string|null}         The wa.me link, or null when it cannot be built safely.
 */
export function buildPlanInquiryLink(whatsappNumber, plan, origin) {
  const digits = String(whatsappNumber || '').replace(/[^0-9]/g, '');
  if (!digits || !plan) return null;

  const planId = plan.id || plan._id;
  if (!planId) return null;

  const base = origin || (typeof window !== 'undefined' ? window.location.origin : '');
  const planLink = `${base}/plans/${planId}`;
  const price = plan.offerPrice || plan.creditCost || 0;

  const message =
    "Hi, I'm interested in this plan.\n\n" +
    `Plan Name: ${plan.title || ''}\n` +
    `Price: ${price} credits\n` +
    `Plan Link: ${planLink}`;

  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

export default buildPlanInquiryLink;
