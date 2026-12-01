// ─────────────────────────────────────────────────────────────────────────────
//  GIG Booking Hub settings — the only file you need to edit.
//
//  Leave API_URL empty to run in DEMO MODE (a sample studio, saved only in your own browser).
//  Any page opened with ?demo also shows the demo, even when API_URL is filled in.
// ─────────────────────────────────────────────────────────────────────────────

export const CONFIG = {
  BRAND_NAME: 'GIG Booking Hub',

  // Country code added to local phone numbers (e.g. 012-345 6789 → +60 12-345 6789) for WhatsApp links.
  WHATSAPP_COUNTRY_CODE: '60',

  // Optional: link to your logo image (e.g. 'icons/logo.png'). Leave '' to show initials.
  LOGO_URL: '',

  // The Booking Hub's server (the Cloudflare Worker in server/), e.g. 'https://gig-booking-api.yourname.workers.dev'.
  API_URL: 'https://gig-booking-api.gigcreatives.workers.dev',
};
