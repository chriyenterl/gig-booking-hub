// Which Booking Hub backend to use: the live server (config.js → API_URL), or the demo with sample data
// (no API_URL, or any page opened with ?demo — handy for trying things without touching real bookings).
import { CONFIG } from '../../config.js';

export const LIVE = !!String(CONFIG.API_URL || '').trim();
export const DEMO = !LIVE || new URLSearchParams(location.search).has('demo');

export async function bookingBackend() {
  if (DEMO) return { demo: true, booking: (await import('./demo-backend.js')).createBookingDemo(), auth: null, join: null };
  const server = (await import('./server.js')).createServer(CONFIG.API_URL);
  return { demo: false, ...server };
}

// A photo's web address: an uploaded file on the server, one of the demo's own (demo/…), or inline.
export const photoSrc = (booking, p) => {
  if (!p) return null;
  if (/^(data:|https?:)/.test(p)) return p;
  if (p.startsWith('demo/')) return new URL('../../' + p, import.meta.url).href;
  return booking?.photoUrl ? booking.photoUrl(p) : null;
};

// Keeps ?demo on links between the booking pages.
export const pageUrl = (page, hash = '') => {
  const u = new URL(page, location.href);
  if (DEMO && LIVE) u.search = '?demo';
  u.hash = hash;
  return u.href;
};
