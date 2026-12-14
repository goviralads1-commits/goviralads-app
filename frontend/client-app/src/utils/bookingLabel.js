// Display-only copy for the booking-unavailable state.
//
// The booking verdict itself is never touched here: availability, capacity,
// Daily Task Limit and the booking master stay exactly where they are. The
// server keeps sending its `statusText`, but the default label ("Slots Booked")
// is presented to customers as "Slot Full". An Admin-configured custom status
// text is preserved verbatim, so this can never overwrite an explicit choice.
export const BOOKING_UNAVAILABLE_LABEL = 'Slot Full';

const LEGACY_DEFAULT_LABEL = 'slots booked';

export function bookingUnavailableLabel(statusText) {
  const text = typeof statusText === 'string' ? statusText.trim() : '';
  if (!text) return BOOKING_UNAVAILABLE_LABEL;
  if (text.toLowerCase() === LEGACY_DEFAULT_LABEL) return BOOKING_UNAVAILABLE_LABEL;
  return text;
}

export default bookingUnavailableLabel;
