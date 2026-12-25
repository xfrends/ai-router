const $ = (selector) => document.querySelector(selector);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

let account = null;
let totpSecret = null; // offered to the authenticator app, not saved yet
let busy = false;

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/api${path}`, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    .catch(() => { throw new Error('Server tidak bisa dihubungi'); });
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
    if (!copied) { toast('Tidak bisa menyalin otomatis, salin manual'); return; }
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
  during(event.target.querySelector('button'), 'Memeriksa…', $('#login .error'), async () => {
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
  if ($('#setup-password').value !== $('#setup-repeat').value) { error.textContent = 'Kedua password tidak sama'; return; }
  let done = false;
  during(event.target.querySelector('button'), 'Membuat akun…', error, async () => {
    await api('/setup', { method: 'POST', body: { email: $('#setup-email').value, password: $('#setup-password').value } });
    done = true;
  }).then(() => { if (done) { event.target.reset(); start(); } });
});

for (const button of document.querySelectorAll('.logout')) {
  button.addEventListener('click', async () => { await api('/session', { method: 'DELETE' }).catch(() => {}); location.reload(); });
}

/* Tokens */

const day = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
const moment = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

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
    const remove = el('button', { type: 'button', className: 'quiet', textContent: 'Cabut', ariaLabel: `Cabut token ${item.name}` });
    remove.addEventListener('click', async () => {
      if (!(await ask(`Cabut token "${item.name}"? Aplikasi yang memakainya langsung kehilangan akses.`, 'Cabut'))) return;
      await during(remove, 'Mencabut…', $('#key-form .error'), async () => {
        await api(`/keys/${item.id}`, { method: 'DELETE' });
        if ($('#key-new').dataset.id === item.id) hideNewKey();
        toast(`Token ${item.name} dicabut`);
      });
      loadKeys();
    });
    const made = item.first ? 'dibuat saat router dipasang' : `dibuat ${day.format(new Date(item.created_at))}`;
    const used = item.last_used_at ? `terakhir dipakai ${moment.format(new Date(item.last_used_at))}` : 'belum tercatat dipakai';
    return el('div', { className: 'key' }, el('span', {}, el('b', { textContent: item.name }), el('small', {}, el('code', { textContent: item.hint }), ` · ${made} · ${used}`)), remove);
  }));
}

$('#key-form').addEventListener('submit', (event) => {
  event.preventDefault();
  during(event.target.querySelector('button'), 'Membuat…', $('#key-form .error'), async () => {
    const made = await api('/keys', { method: 'POST', body: { name: $('#key-name').value } });
    event.target.reset();
    if ($('#tokens').hidden) return; // left the page meanwhile
    $('#key-new').dataset.id = made.id;
    $('#key-new-title').textContent = `Token ${made.name} sudah dibuat.`;
    $('#key-value').value = made.key;
    $('#key-new').hidden = false;
    await loadKeys();
  });
});
$('#key-copy').addEventListener('click', () => copy($('#key-value').value, 'Token disalin'));
$('#base-copy').addEventListener('click', () => copy($('#base-url').value, 'Base URL disalin'));

async function loadChatGPT() {
  const models = $('#models');
  const note = $('#models-note');
  models.replaceChildren();
  note.textContent = 'Memuat…';
  try {
    const { email, signed_in } = await api('/chatgpt');
    $('#chatgpt').textContent = signed_in ? email ?? 'Sudah login' : 'Belum login. Jalankan "n8n-ai-router login --paste" di server.';
    if (!signed_in) { note.textContent = 'Muncul setelah login ChatGPT.'; return; }
    const names = await api('/models');
    models.replaceChildren(...names.map((name) => el('code', { textContent: name })));
    note.textContent = names.length ? '' : 'Akun ini tidak punya model yang bisa dipakai.';
  } catch (error) { note.textContent = `Gagal dimuat: ${error.message}`; }
}

/* Profile */

function setAccount(value) {
  account = value;
  $('#account-email').textContent = value.email;
  $('#password-username').value = value.email;
}

function showProfile() {
  for (const form of ['#email-form', '#password-form']) { $(form).reset(); $(`${form} .error`).textContent = ''; }
  setAccount(account); // reset() cleared the hidden username
  totpSecret = null;
  $('#totp-error').textContent = '';
  $('#totp-state').textContent = account.totp ? 'Aktif' : 'Nonaktif';
  $('#totp-state').classList.toggle('good', account.totp);
  $('#totp-form').reset();
  $('#totp-start').hidden = account.totp;
  $('#totp-form').hidden = !account.totp;
  $('#totp-app').hidden = account.totp;
  $('#totp-code').required = false;
  $('#totp-submit').textContent = 'Nonaktifkan TOTP';
  $('#totp-qr').removeAttribute('src');
  $('#totp-secret').textContent = '';
}

/** Saves one part of the profile, then shows the page again with a message. */
async function saveAccount(form, errorNode, message, action) {
  let done = false;
  await during(form.querySelector('button.primary'), 'Menyimpan…', errorNode, async () => { account = await action(); done = true; });
  if (done) { showProfile(); toast(message); } // after `during`, which puts the old button text back
}
$('#email-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveAccount(event.target, $('#email-form .error'), 'Email diganti', () => api('/account', { method: 'PATCH', body: { email: $('#new-email').value, password: $('#email-password').value } }));
});
$('#password-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const error = $('#password-form .error');
  if ($('#new-password').value !== $('#repeat-password').value) { error.textContent = 'Kedua password baru tidak sama'; return; }
  saveAccount(event.target, error, 'Password diganti, perangkat lain sudah keluar', () => api('/account', { method: 'PATCH', body: { password: $('#old-password').value, new_password: $('#new-password').value } }));
});
$('#totp-start').addEventListener('click', (event) => during(event.target, 'Menyiapkan…', $('#totp-error'), async () => {
  const { totp_secret, qr } = await api('/account/totp/new', { method: 'POST' });
  totpSecret = totp_secret;
  $('#totp-qr').src = qr;
  $('#totp-secret').textContent = totp_secret.match(/.{4}/g).join(' ');
  $('#totp-start').hidden = true;
  $('#totp-app').hidden = $('#totp-form').hidden = false;
  $('#totp-code').required = true;
  $('#totp-submit').textContent = 'Aktifkan';
  $('#totp-code').focus();
}));
$('#totp-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const password = $('#totp-password').value;
  saveAccount(event.target, $('#totp-error'), account.totp ? 'TOTP dinonaktifkan' : 'TOTP aktif, kodenya diminta saat masuk', () => api('/account/totp', account.totp
    ? { method: 'DELETE', body: { password } } : { method: 'PUT', body: { password, totp_secret: totpSecret, code: $('#totp-code').value } }));
});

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
