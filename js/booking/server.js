// Talks to the Booking Hub's server (the Cloudflare Worker in server/worker.js).
// Owners sign in with email + password, the team with their name + 6-digit passcode.

const TOKEN_KEY = 'gig-booking-token';
const readToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
const saveToken = (t) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch {} };

export function createServer(apiUrl) {
  const base = String(apiUrl).trim().replace(/\/+$/, '');
  let token = readToken();

  async function call(action, args = {}) {
    let res;
    try {
      // A plain-text body keeps this a "simple" request (no extra CORS round trip).
      res = await fetch(base + '/api', { method: 'POST', body: JSON.stringify({ action, token, ...args }) });
    } catch {
      throw new Error("Can't reach the booking server. Check your internet connection and try again.");
    }
    let j;
    try { j = JSON.parse(await res.text()); } catch { throw new Error('Unexpected reply from the booking server. Please try again.'); }
    if (!j.ok) {
      if (j.code === 'AUTH' && token) { token = null; saveToken(null); }
      throw Object.assign(new Error(j.error || 'Something went wrong.'), { code: j.code || null });
    }
    return j.data;
  }
  const signedIn = (r) => { token = r.token; saveToken(token); return r.user; };

  // Uploads one photo (already shrunk in the browser). Resolves to its key on the server.
  async function upload(file) {
    const { uploadUrl } = await call('bkStartUpload', { name: file.name, mimeType: file.type || 'image/jpeg', size: file.size });
    let res;
    try { res = await fetch(uploadUrl, { method: 'PUT', body: file }); } catch { throw new Error('Upload interrupted — check your internet connection.'); }
    let j = null;
    try { j = await res.json(); } catch {}
    if (!j || !j.ok) throw new Error((j && j.error) || `Upload failed (${res.status}).`);
    return j.data.fileId;
  }

  return {
    auth: {
      hasToken: () => !!token,
      status() { return call('status'); },
      async setupOwner(name, email, password) { return signedIn(await call('setupOwner', { name, email, password })); },
      async signIn(email, password) { return signedIn(await call('login', { email, password })); },
      async signInWithPasscode(name, passcode) { return signedIn(await call('passcodeLogin', { name, passcode })); },
      async changePassword(current, password) { signedIn(await call('changePassword', { current, password })); },
      async changePasscode(passcode) { signedIn(await call('changePasscode', { passcode })); },
      async signOut() { token = null; saveToken(null); },
    },
    // Joining the team: name + passcode with the join link; the owner approves.
    join: {
      info(joinKey) { return call('joinInfo', { joinKey }); },
      request(joinKey, name, passcode) { return call('joinRequest', { joinKey, name, passcode }); },
    },
    booking: {
      call,
      upload,
      photoUrl: (key) => `${base}/f/${String(key).split('/').map(encodeURIComponent).join('/')}`,
    },
  };
}
