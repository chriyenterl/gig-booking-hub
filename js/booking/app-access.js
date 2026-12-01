// Booking Hub — signing in and who can sign in:
//   • SignIn     the team (name + 6-digit passcode), owners (email + password), and the very first setup
//   • JoinPage   index.html#/join/<key> — someone asks to join the team; an owner approves them
//   • Access     owners: the join link, people waiting, the team, and other owners
//   • Account    change your own passcode (team) or password (owners)
import { html, useState, useEffect } from '../lib.js';
import { CONFIG } from '../../config.js';
import { copyText, timeAgo } from '../util.js';
import { Icon, PageHead, Empty, Modal, PasscodeInput, confirmDialog, toast, toastError } from '../ui.js';
import { pageUrl } from './backend.js';
import { B, getS } from './staff.js';

const TITLE = 'Booking Hub';

function Brand() {
  const words = (CONFIG.BRAND_NAME || 'GIG').trim().split(/\s+/);
  const initials = /^[A-Z0-9]{2,3}$/.test(words[0]) ? words[0] : words.map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return html`<span class="brand">${CONFIG.LOGO_URL ? html`<img src=${CONFIG.LOGO_URL} alt="" />` : html`<span class="brand-mark">${initials}</span>`}<span class="brand-name">${TITLE}</span></span>`;
}

const restart = () => { location.replace(location.pathname + '#/'); location.reload(); };

// ── Sign in ────────────────────────────────────────────────────────────────
export function SignIn({ message }) {
  const [mode, setMode] = useState('team'); // team | owner | setup
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { B.auth.status().then((st) => st.needsSetup && setMode('setup')).catch(() => {}); }, []);
  const run = (fn) => async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await fn(); restart(); } catch (err) { toastError(err); setBusy(false); setCode(''); }
  };
  if (mode === 'setup') {
    return html`<div class="auth-page"><div class="auth-card card"><${Brand} />
      <h1>Set up your Booking Hub</h1>
      <p class="muted">You're the first one here, so you become the owner. You'll sign in with this email and password.</p>
      <form class="auth-form" onSubmit=${run(() => B.auth.setupOwner(name.trim(), email.trim(), password))}>
        <label class="field"><span class="field-label">Your name</span><input autocomplete="name" value=${name} onInput=${(e) => setName(e.target.value)} /></label>
        <label class="field"><span class="field-label">Email</span><input type="email" autocomplete="username" value=${email} onInput=${(e) => setEmail(e.target.value)} /></label>
        <label class="field"><span class="field-label">Password</span><input type="password" autocomplete="new-password" value=${password} onInput=${(e) => setPassword(e.target.value)} />
          <span class="field-hint">At least 8 characters.</span></label>
        <button class="btn btn-primary btn-block" disabled=${busy || !email.trim() || password.length < 8}>${busy ? 'One moment…' : 'Create the owner account'}</button>
      </form>
    </div></div>`;
  }
  return html`<div class="auth-page"><div class="auth-card card"><${Brand} />
    <h1>Welcome</h1>
    <div class="segmented-toggle auth-switch" role="tablist">
      <button role="tab" aria-selected=${mode === 'team'} class=${mode === 'team' ? 'on' : ''} onClick=${() => setMode('team')}>Team</button>
      <button role="tab" aria-selected=${mode === 'owner'} class=${mode === 'owner' ? 'on' : ''} onClick=${() => setMode('owner')}>Owner</button>
    </div>
    ${message && html`<p class="error-text small">${message}</p>`}
    ${mode === 'team' ? html`<form class="auth-form" onSubmit=${run(() => B.auth.signInWithPasscode(name.trim(), code))}>
        <label class="field"><span class="field-label">Your name</span><input autocomplete="username" value=${name} onInput=${(e) => setName(e.target.value)} /></label>
        <${PasscodeInput} label="Passcode" value=${code} onInput=${setCode} autocomplete="current-password" />
        <button class="btn btn-primary btn-block" disabled=${busy || !name.trim() || code.length !== 6}>${busy ? 'One moment…' : 'Sign in'}</button>
        <p class="muted small">New to the team? Ask the owner for the join link. Forgot your passcode? The owner can give you a new one.</p>
      </form>`
      : html`<form class="auth-form" onSubmit=${run(() => B.auth.signIn(email.trim(), password))}>
        <label class="field"><span class="field-label">Email</span><input type="email" autocomplete="username" value=${email} onInput=${(e) => setEmail(e.target.value)} /></label>
        <label class="field"><span class="field-label">Password</span><input type="password" autocomplete="current-password" value=${password} onInput=${(e) => setPassword(e.target.value)} /></label>
        <button class="btn btn-primary btn-block" disabled=${busy || !email.trim() || !password}>${busy ? 'One moment…' : 'Sign in'}</button>
      </form>`}
    <a class="btn btn-ghost btn-block" href=${pageUrl('index.html') + '?demo'}>Try the demo with sample bookings</a>
  </div></div>`;
}

// ── Join the team (index.html#/join/<key>) ─────────────────────────────────
export function JoinPage({ joinKey }) {
  const [info, setInfo] = useState(null);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  useEffect(() => { B.join.info(joinKey).then(setInfo).catch((e) => setInfo({ ok: false, error: e.message })); }, [joinKey]);
  const submit = async (e) => {
    e.preventDefault();
    if (code !== again) return toast("The two passcodes don't match.", 'error');
    setBusy(true);
    try { setDone(await B.join.request(joinKey, name.trim(), code)); } catch (err) { toastError(err); }
    setBusy(false);
  };
  let body;
  if (!info) body = html`<div class="loading"><div class="spinner"></div></div>`;
  else if (!info.ok) body = html`<h1>This link isn't active</h1><p class="muted">${info.error || 'Please ask the owner for the current join link.'}</p>`;
  else if (done) body = html`<h1>Thanks, ${done.name}</h1>
    <p>You've asked to join${info.business ? ' ' + info.business : ''}. The owner will approve you soon.</p>
    <p class="muted">Then sign in with your name and the passcode you just chose.</p>
    <a class="btn btn-primary btn-block" href=${pageUrl('index.html')}>Go to sign-in</a>`;
  else body = html`<h1>Join the team</h1>
    <p class="muted">${info.business ? `Use the ${info.business} Booking Hub` : 'Use the Booking Hub'}: today's classes, bookings and check-ins. Pick your name and a 6-digit passcode — you'll sign in with them.</p>
    <form class="auth-form" onSubmit=${submit}>
      <label class="field"><span class="field-label">Your name</span><input autocomplete="username" value=${name} onInput=${(e) => setName(e.target.value)} />
        <span class="field-hint">As your team knows you, e.g. "Aina" or "Ali K".</span></label>
      <${PasscodeInput} label="Choose a 6-digit passcode" value=${code} onInput=${setCode} />
      <${PasscodeInput} label="Type it again" value=${again} onInput=${setAgain} />
      <button class="btn btn-primary btn-block" disabled=${busy || name.trim().length < 2 || code.length !== 6 || again.length !== 6}>${busy ? 'One moment…' : 'Ask to join'}</button>
    </form>`;
  return html`<div class="auth-page"><div class="auth-card card"><${Brand} />${body}</div></div>`;
}

// ── Your own passcode / password ───────────────────────────────────────────
export function AccountDialog({ onClose }) {
  const owner = getS().me?.role === 'owner';
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (next !== again) return toast(owner ? "The two passwords don't match." : "The two passcodes don't match.", 'error');
    setBusy(true);
    try {
      if (owner) await B.auth.changePassword(current, next); else await B.auth.changePasscode(next);
      toast(owner ? 'Password changed. Other devices will need to sign in again.' : 'Passcode changed.');
      onClose();
    } catch (e) { toastError(e); setBusy(false); }
  };
  const ready = owner ? current && next.length >= 8 && again : next.length === 6 && again.length === 6;
  return html`<${Modal} title=${owner ? 'Change your password' : 'Change your passcode'} size="sm" onClose=${onClose}
      footer=${html`<button class="btn" onClick=${onClose}>Cancel</button><button class="btn btn-primary" disabled=${busy || !ready} onClick=${save}>${busy ? 'Saving…' : 'Save'}</button>`}>
    <p class="muted small">Signed in as <b>${getS().me?.name}</b> (${owner ? 'owner' : 'team'}).</p>
    ${owner ? html`
      <label class="field"><span class="field-label">Current password</span><input type="password" autocomplete="current-password" value=${current} onInput=${(e) => setCurrent(e.target.value)} /></label>
      <label class="field"><span class="field-label">New password</span><input type="password" autocomplete="new-password" value=${next} onInput=${(e) => setNext(e.target.value)} />
        <span class="field-hint">At least 8 characters.</span></label>
      <label class="field"><span class="field-label">New password again</span><input type="password" autocomplete="new-password" value=${again} onInput=${(e) => setAgain(e.target.value)} /></label>`
    : html`<${PasscodeInput} label="New 6-digit passcode" value=${next} onInput=${setNext} />
      <${PasscodeInput} label="Type it again" value=${again} onInput=${setAgain} />`}
  <//>`;
}

// ── Who can sign in (owners) ───────────────────────────────────────────────
const joinUrl = (key) => pageUrl('index.html', '/join/' + key);

export function Access() {
  const [a, setA] = useState(null);
  const [adding, setAdding] = useState(false);
  const load = () => B.booking.call('accessLoad').then(setA).catch(toastError);
  useEffect(() => { load(); }, []);
  const act = async (action, args, done) => {
    try { const r = await B.booking.call(action, args); setA(r.access || r); done?.(r); } catch (e) { toastError(e); }
  };
  if (!a) return html`<div class="loading"><div class="spinner"></div></div>`;
  const waiting = a.staff.filter((x) => x.status === 'pending');
  const team = a.staff.filter((x) => x.status !== 'pending');
  const copyJoin = async () => { if (await copyText(joinUrl(a.join.key))) toast('Join link copied — send it to your team on WhatsApp.'); };
  const renew = async () => {
    if (await confirmDialog({ title: 'Make a new join link?', message: "The old link stops working. People already on the team aren't affected.", confirmLabel: 'New link' })) {
      act('accessJoin', { renew: true }, () => toast('New join link made.'));
    }
  };
  const reset = async (x) => {
    if (!(await confirmDialog({ title: `New passcode for ${x.name}?`, message: 'Their old passcode stops working and they\'re signed out on every device. You\'ll see the new passcode to give them.', confirmLabel: 'Make a new passcode' }))) return;
    act('accessResetPasscode', { id: x.id }, (r) => confirmDialog({ title: `${x.name}'s new passcode`, alert: true, confirmLabel: 'Done',
      message: html`<span>Give them this passcode: <b class="bk-passcode">${r.passcode}</b><br />They sign in with their name and this passcode, and can change it under their name.</span>` }));
  };
  const remove = async (x) => {
    if (await confirmDialog({ title: `Remove ${x.name}?`, message: x.status === 'pending' ? 'Their request to join is declined.' : 'They can no longer sign in. Their bookings and check-ins stay.', confirmLabel: x.status === 'pending' ? 'Decline' : 'Remove', danger: true })) {
      act('accessRemove', { id: x.id });
    }
  };
  const removeOwner = async (o) => {
    if (await confirmDialog({ title: `Remove ${o.name || o.email} as an owner?`, message: 'They can no longer sign in.', confirmLabel: 'Remove', danger: true })) act('ownerRemove', { id: o.id });
  };
  return html`<${PageHead} title="Team sign-ins" sub="Who can open the Booking Hub. The team signs in with their name + passcode; owners with email + password." />
    <section class="card staff-card">
      <header class="card-head"><h2>Join link</h2>
        <span class=${'pill ' + (a.join.active ? 'pill-good' : 'pill-neutral')}>${a.join.active ? 'On' : 'Off'}</span></header>
      <p class="muted">Send this link to new team members. They pick their name and a 6-digit passcode, then wait for you to approve them here.</p>
      ${a.join.active && html`<p class="bk-join-url"><code class="break">${joinUrl(a.join.key)}</code></p>`}
      <div class="page-actions">
        ${a.join.active && html`<button class="btn btn-primary" onClick=${copyJoin}><${Icon} name="copy" size=${16} />Copy join link</button>`}
        <button class="btn" onClick=${() => act('accessJoin', { active: !a.join.active })}><${Icon} name="power" size=${16} />${a.join.active ? 'Turn off' : 'Turn on'}</button>
        <button class="btn btn-ghost" onClick=${renew}><${Icon} name="refresh" size=${16} />New link</button>
      </div>
    </section>

    ${waiting.length > 0 && html`<section class="card staff-card">
      <header class="card-head"><h2>Waiting for you <span class="tab-count">${waiting.length}</span></h2></header>
      <ul class="staff-list">${waiting.map((x) => html`<li key=${x.id}><div class="staff-top">
        <b>${x.name}</b><span class="muted small">asked ${timeAgo(x.requested_at)}</span>
        <span class="spacer"></span>
        <button class="btn btn-sm btn-primary" onClick=${() => act('accessApprove', { id: x.id }, () => toast(`${x.name} can sign in now.`))}><${Icon} name="check" size=${14} />Approve</button>
        <button class="btn btn-sm btn-ghost-danger" onClick=${() => remove(x)}>Decline</button></div></li>`)}</ul>
    </section>`}

    <section class="card staff-card">
      <header class="card-head"><h2>The team</h2><span class="muted small">${team.length} ${team.length === 1 ? 'person' : 'people'}</span></header>
      ${team.length ? html`<ul class="staff-list">${team.map((x) => html`<li key=${x.id} class=${x.active ? '' : 'inactive'}><div class="staff-top">
          <b>${x.name}</b>${!x.active && html`<span class="pill pill-neutral pill-sm">Off</span>`}
          <span class="muted small">${x.last_used_at ? 'opened ' + timeAgo(x.last_used_at) : 'not signed in yet'}</span>
          <span class="spacer"></span>
          <button class="btn btn-sm" onClick=${() => act('accessUpdate', { id: x.id, active: !x.active })}>${x.active ? 'Turn off' : 'Turn on'}</button>
          <button class="btn btn-sm" onClick=${() => reset(x)}><${Icon} name="key" size=${14} />New passcode</button>
          <button class="btn btn-sm btn-ghost-danger" onClick=${() => remove(x)}>Remove</button></div></li>`)}</ul>`
        : html`<${Empty} icon="users" title="Nobody on the team yet">Send the join link above to the people who run your classes and front desk.<//>`}
    </section>

    <section class="card staff-card">
      <header class="card-head"><h2>Owners</h2>
        <button class="btn btn-sm" onClick=${() => setAdding(true)}><${Icon} name="plus" size=${14} />Add an owner</button></header>
      <p class="muted small">Owners also change the setup (classes, hours, booking page) and who can sign in.</p>
      <ul class="staff-list">${a.owners.map((o) => html`<li key=${o.id}><div class="staff-top">
        <b>${o.name || o.email}</b><span class="muted small">${o.email}</span>${o.me && html`<span class="pill pill-info pill-sm">You</span>`}
        <span class="spacer"></span>
        ${!o.me && html`<button class="btn btn-sm btn-ghost-danger" onClick=${() => removeOwner(o)}>Remove</button>`}</div></li>`)}</ul>
    </section>
    ${adding && html`<${AddOwner} onClose=${() => setAdding(false)} onDone=${(r) => { setA(r); setAdding(false); }} />`}`;
}

function AddOwner({ onClose, onDone }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { onDone(await B.booking.call('ownerAdd', { name: name.trim(), email: email.trim(), password })); toast('Owner added — give them their email and this password. They can change it after signing in.'); }
    catch (e) { toastError(e); setBusy(false); }
  };
  return html`<${Modal} title="Add an owner" size="sm" onClose=${onClose}
      footer=${html`<button class="btn" onClick=${onClose}>Cancel</button><button class="btn btn-primary" disabled=${busy || !email.trim() || password.length < 8} onClick=${save}>${busy ? 'Adding…' : 'Add owner'}</button>`}>
    <label class="field"><span class="field-label">Name</span><input value=${name} onInput=${(e) => setName(e.target.value)} /></label>
    <label class="field"><span class="field-label">Email</span><input type="email" value=${email} onInput=${(e) => setEmail(e.target.value)} /></label>
    <label class="field"><span class="field-label">First password</span><input type="password" autocomplete="new-password" value=${password} onInput=${(e) => setPassword(e.target.value)} />
      <span class="field-hint">At least 8 characters. They can change it after signing in.</span></label>
  <//>`;
}
