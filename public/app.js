const $ = (selector) => document.querySelector(selector);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

let account = null;
let busy = false;

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/api${path}`, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    .catch(() => { throw new Error('Cannot reach the server'); });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload.data;
  // The router itself answers 401 for models too, when ChatGPT is signed out.
  if (response.status === 401 && !['/session', '/setup', '/models'].includes(path)) showLogin();
  throw Object.assign(new Error(payload.error ?? `HTTP ${response.status}`), { status: response.status });
}

/** Run one action at a time, with its button showing what is going on. */
async function during(button, label, errorNode, action) {
  if (busy) return;
  busy = true;
  const original = [...button.childNodes];
  errorNode.textContent = '';
  button.textContent = label;
  const locked = [...document.querySelectorAll('button')].filter((item) => !item.disabled);
  locked.forEach((item) => { item.disabled = true; });
  try { await action(); } catch (error) { errorNode.textContent = error.message; } finally {
    busy = false;
    button.replaceChildren(...original);
    locked.forEach((item) => { item.disabled = false; });
  }
}

function ask(message, action) {
  const dialog = $('#confirm');
  dialog.querySelector('p').textContent = message;
  dialog.querySelector('[value=yes]').textContent = action;
  dialog.returnValue = 'no';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }));
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('on'), 4000);
}

/** The clipboard API needs HTTPS or localhost; on plain http the old command still works. */
async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); } catch {
    const area = el('textarea', { value: text, className: 'file' });
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    if (!copied) { toast('Automatic copy failed, copy it manually'); return; }
  }
  toast(message);
}

/* Sign-in */

/** The code field shows up once email and password are right and TOTP is on. */
function askCode(on) { $('#login-code-row').hidden = !on; $('#login-code').required = on; $('#login-code').value = ''; if (on) $('#login-code').focus(); }

/** The registration form while there is no account yet, otherwise the login. */
async function showLogin() {
  const { needed } = await api('/setup').catch(() => ({ needed: false }));
  $('#shell').hidden = true;
  hideNewKey();
  $('#login').hidden = needed;
  $('#setup').hidden = !needed;
  askCode(false);
  $(needed ? '#setup-email' : '#login-email').focus();
}

$('#login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const asked = !$('#login-code-row').hidden;
  let next;
  during(event.target.querySelector('button'), 'Signing in…', $('#login .error'), async () => {
    const body = { email: $('#login-email').value, password: $('#login-password').value, ...(asked ? { code: $('#login-code').value } : {}) };
    try {
      const { code_required } = await api('/session', { method: 'POST', body });
      next = code_required ? () => askCode(true) : () => { event.target.reset(); start(); };
    } catch (error) { $('#login-code').value = ''; throw error; }
  }).then(() => next?.());
});

$('#setup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const error = $('#setup .error');
  if ($('#setup-password').value !== $('#setup-repeat').value) { error.textContent = 'Passwords do not match'; return; }
  let done = false;
  during(event.target.querySelector('button'), 'Creating account…', error, async () => {
    await api('/setup', { method: 'POST', body: { email: $('#setup-email').value, password: $('#setup-password').value } });
    done = true;
  }).then(() => { if (done) { event.target.reset(); start(); } });
});

for (const button of document.querySelectorAll('.logout')) {
  button.addEventListener('click', async () => { await api('/session', { method: 'DELETE' }).catch(() => {}); location.reload(); });
}

/* Tokens */

const moment = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function hideNewKey() { $('#key-new').hidden = true; $('#key-value').value = ''; }

function showTokens() {
  $('#key-form .error').textContent = '';
  $('#base-url').value = `${location.origin}/v1`;
  loadKeys();
  loadChatGPT();
}

async function loadKeys() {
  try { renderKeys(await api('/keys')); } catch (error) { $('#key-form .error').textContent = error.message; }
}

function renderKeys(keys) {
  $('#key-empty').hidden = keys.length > 0;
  $('#key-list').replaceChildren(...keys.map((item) => {
    const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Revoke', ariaLabel: `Revoke token ${item.name}` });
    remove.addEventListener('click', async () => {
      if (!(await ask(`Revoke token "${item.name}"? Apps using it lose access.`, 'Revoke'))) return;
      await during(remove, 'Revoking…', $('#key-form .error'), async () => {
        await api(`/keys/${item.id}`, { method: 'DELETE' });
        if ($('#key-new').dataset.id === item.id) hideNewKey();
        toast(`Token ${item.name} revoked`);
      });
      loadKeys();
    });
    const used = item.last_used_at ? `Last used ${moment.format(new Date(item.last_used_at))}` : 'Never used';
    return el('div', { className: 'key' }, el('span', {}, el('b', { textContent: item.name }), el('small', {}, el('code', { textContent: item.hint }), ` · ${used}`)), remove);
  }));
}

$('#key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  during(event.target.querySelector('button'), 'Creating…', $('#key-form .error'), async () => {
    const made = await api('/keys', { method: 'POST', body: { name: $('#key-name').value } });
    event.target.reset();
    if ($('#tokens').hidden) return; // left the page meanwhile
    $('#key-new').dataset.id = made.id;
    $('#key-new-title').textContent = `Token ${made.name} created.`;
    $('#key-value').value = made.key;
    $('#key-new').hidden = false;
    await loadKeys();
  });
});
$('#key-copy').addEventListener('click', () => copy($('#key-value').value, 'Token copied'));
$('#base-copy').addEventListener('click', () => copy($('#base-url').value, 'Base URL copied'));

async function loadChatGPT() {
  const models = $('#models');
  const note = $('#models-note');
  models.replaceChildren();
  note.textContent = 'Loading…';
  try {
    const { email, signed_in } = await api('/chatgpt');
    $('#chatgpt').textContent = signed_in ? email ?? 'Signed in' : 'Signed out. Run "n8n-ai-router login --paste"';
    if (!signed_in) { note.textContent = '—'; return; }
    const names = await api('/models');
    models.replaceChildren(...names.map((name) => el('code', { textContent: name })));
    note.textContent = names.length ? '' : 'This account has no available models.';
  } catch (error) { note.textContent = `Failed to load: ${error.message}`; }
}

/* Profile */

function setAccount(value) {
  account = value;
  $('#account-email').textContent = value.email;
  $('#password-username').value = value.email;
}

let totpSecret = null; // offered to the authenticator app, not saved yet
const PROFILE_FORMS = ['email-form', 'password-form', 'totp-form', 'totp-off'];

/** Everything closed and empty, as saved. */
function renderProfile() {
  for (const id of PROFILE_FORMS) { const form = $(`#${id}`); form.reset(); form.querySelector('.error').textContent = ''; form.hidden = id !== 'email-form'; }
  setAccount(account); // reset() cleared the hidden username
  totpSecret = null;
  $('#totp-qr').removeAttribute('src');
  $('#totp-secret').textContent = $('#totp-error').textContent = $('#sessions-error').textContent = '';
  $('#password-start').hidden = $('#totp-start').hidden = false;
  $('#totp-state').textContent = account.totp ? 'Enabled' : 'Disabled';
  $('#totp-open').textContent = account.totp ? 'Replace authenticator' : 'Enable';
  $('#totp-submit').textContent = account.totp ? 'Replace' : 'Enable';
  $('#totp-off-open').hidden = !account.totp;
  renderSessions();
}
function renderSessions() {
  $('#sessions').textContent = account.other_sessions ? `${account.other_sessions} other active ${account.other_sessions === 1 ? 'session' : 'sessions'}.` : 'No other active sessions.';
  $('#end-sessions').hidden = !account.other_sessions;
}
/** Swaps the button that opens a form for the form itself. */
function openForm(id) {
  $(id === 'password-form' ? '#password-start' : '#totp-start').hidden = true;
  $(`#${id}`).hidden = false;
  $(`#${id} input:not([hidden])`).focus();
}
for (const button of document.querySelectorAll('[data-open]')) button.addEventListener('click', () => openForm(button.dataset.open));
for (const button of document.querySelectorAll('#profile [data-cancel]')) button.addEventListener('click', renderProfile);

/** Saves one part of the profile, then shows the page again with a message. */
async function saveProfile(button, errorNode, message, action) {
  let done = false;
  await during(button, 'Saving…', errorNode, async () => { await action(); account = await api('/account'); done = true; });
  if (done) { renderProfile(); toast(message); } // after `during`, which puts the old button text back
}
function onSave(id, message, action) {
  $(`#${id}`).addEventListener('submit', (event) => {
    event.preventDefault();
    const errorNode = event.target.querySelector('.error');
    if (id === 'password-form' && $('#new-password').value !== $('#repeat-password').value) { errorNode.textContent = 'New passwords do not match'; return; }
    saveProfile(event.submitter ?? event.target.querySelector('button'), errorNode, message, action);
  });
}
onSave('email-form', 'Email changed', () => api('/account', { method: 'PATCH', body: { email: $('#new-email').value, password: $('#email-password').value } }));
onSave('password-form', 'Password changed', () => api('/account', { method: 'PATCH', body: { password: $('#old-password').value, new_password: $('#new-password').value } }));
onSave('totp-form', 'Authenticator saved', () => api('/account/totp', { method: 'PUT', body: { password: $('#totp-password').value, totp_secret: totpSecret, code: $('#totp-code').value } }));
onSave('totp-off', 'Authenticator disabled', () => api('/account/totp', { method: 'DELETE', body: { password: $('#totp-off-password').value } }));

$('#totp-open').addEventListener('click', async (event) => {
  await during(event.target, 'Preparing…', $('#totp-error'), async () => {
    const { totp_secret, qr } = await api('/account/totp/new', { method: 'POST' });
    totpSecret = totp_secret;
    $('#totp-qr').src = qr;
    $('#totp-secret').textContent = totp_secret.match(/.{4}/g).join(' ');
  });
  if (totpSecret) openForm('totp-form');
});
$('#end-sessions').addEventListener('click', async (event) => {
  if (!(await ask('Sign out all other sessions?', 'Sign out'))) return;
  saveProfile(event.target, $('#sessions-error'), 'Other sessions signed out', () => api('/account/sessions', { method: 'DELETE' }));
});
function showProfile() {
  renderProfile();
  // Other devices may have signed in since the page was opened.
  api('/account').then(({ other_sessions }) => { account.other_sessions = other_sessions; renderSessions(); }).catch(() => {});
}

/* Pages */

function route() {
  if (!account) return;
  const page = location.hash === '#/profile' ? 'profile' : 'tokens';
  for (const id of ['tokens', 'profile']) $(`#${id}`).hidden = id !== page;
  for (const link of document.querySelectorAll('[data-nav]')) link.toggleAttribute('aria-current', link.dataset.nav === page);
  document.querySelector(`[data-nav=${page}]`).setAttribute('aria-current', 'page');
  hideNewKey(); // a new token is shown once
  if (page === 'profile') showProfile(); else showTokens();
}

async function start() {
  try { setAccount(await api('/account')); } catch (error) {
    if (error.status !== 401) { await showLogin(); $('#login .error').textContent = error.message; }
    return;
  }
  $('#login').hidden = $('#setup').hidden = true;
  $('#shell').hidden = false;
  route();
}

window.addEventListener('hashchange', route);
start();
