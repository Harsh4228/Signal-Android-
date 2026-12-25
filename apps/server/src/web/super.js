// CellMate server owner page: approve companies, add companies, move people between them.
// Plain browser JavaScript, no libraries. Everything shown is built with DOM nodes (no HTML from data),
// except the QR picture, which this server itself generated.
'use strict';

const app = document.getElementById('app');
const who = document.getElementById('who');
const TOKEN = 'cellmate-super-token';
let token = null;
try {
  token = sessionStorage.getItem(TOKEN);
} catch {
  // storage blocked: sign in each time
}
let companies = [];
const openPeople = new Set();

/** h('div', { class: 'x', onclick: fn }, child, 'text', ...) */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

function saveToken(t) {
  token = t;
  try {
    if (t) sessionStorage.setItem(TOKEN, t);
    else sessionStorage.removeItem(TOKEN);
  } catch {
    // ignore
  }
}

const OPEN_PATHS = ['/v1/super/session', '/v1/super/setup', '/v1/super/reset', '/v1/super/reset/request'];

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('The server cannot be reached. Check the internet connection and try again.');
  }
  if (res.status === 429) throw new Error('Too many attempts. Wait a minute and try again.');
  if (res.status === 401 && !OPEN_PATHS.includes(path)) {
    saveToken(null);
    showLogin('You were signed out. Sign in again.');
    throw new Error('signed out');
  }
  const text = await res.text();
  if (!res.ok) throw new Error(text || res.statusText);
  return text ? JSON.parse(text) : null;
}

const idOf = (username) => (username.lastIndexOf('-') < 0 ? username : username.slice(0, username.lastIndexOf('-')));

// ------------------------------------------------------------------ sign in

async function start() {
  if (token) return load().catch(() => showLogin());
  const config = await fetch('/v1/config').then((r) => r.json(), () => ({}));
  if (config.needsSetup) showSetup();
  else showLogin();
}

/** A password box with a show / hide button and a Caps Lock warning. */
function passwordField(autocomplete, placeholder) {
  const input = h('input', { type: 'password', autocomplete, placeholder, required: true, spellcheck: 'false', autocapitalize: 'none' });
  const toggle = h('button', { type: 'button', class: 'pw-toggle', 'aria-label': 'Show password', 'aria-pressed': 'false' }, 'Show');
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    toggle.setAttribute('aria-pressed', String(show));
    input.focus();
  });
  const caps = h('span', { class: 'caps', hidden: true, role: 'status' }, 'Caps Lock is on');
  const watchCaps = (e) => {
    if (typeof e.getModifierState === 'function') caps.hidden = !e.getModifierState('CapsLock');
  };
  input.addEventListener('keydown', watchCaps);
  input.addEventListener('keyup', watchCaps);
  input.addEventListener('blur', () => (caps.hidden = true));
  return { input, box: h('span', { class: 'pw' }, input, toggle), caps };
}

/** The page frame of every sign-in screen: logo, title, lead text, the form, a footer line. */
function authScreen(title, lead, form, footer) {
  who.replaceChildren();
  app.replaceChildren(
    h(
      'div',
      { class: 'login' },
      h('div', { class: 'login-brand' }, h('span', { class: 'logo big' }, 'C'), h('div', {}, h('div', { class: 'title' }, 'CellMate'), h('div', { class: 'muted small' }, 'Server owner console'))),
      h('div', { class: 'card stack' }, h('div', {}, h('h1', {}, title), h('div', { class: 'muted small' }, lead)), form),
      footer ? h('div', { class: 'muted small center-text' }, footer) : null,
    ),
  );
}

/** Runs a form's submit: busy button text, error box, re-enabled at the end. */
async function submitting(btn, err, busyText, fn) {
  const text = btn.textContent;
  err.hidden = true;
  btn.disabled = true;
  btn.textContent = busyText;
  try {
    await fn();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = text;
  }
}

/** First visit: create the owner account. The one-time setup code is in the server log. */
function showSetup() {
  who.replaceChildren();
  const err = h('div', { class: 'error', hidden: true, role: 'alert' });
  const code = h('input', { autocomplete: 'off', autocapitalize: 'none', required: true });
  const id = h('input', { autocomplete: 'username', placeholder: 'e.g. harsh', autocapitalize: 'none', required: true });
  const p1 = passwordField('new-password');
  const p2 = passwordField('new-password');
  const pw = p1.input;
  const pw2 = p2.input;
  const btn = h('button', { class: 'primary', type: 'submit' }, 'Create owner account');
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        if (pw.value !== pw2.value) {
          err.textContent = 'The two passwords are different';
          err.hidden = false;
          return;
        }
        const username = id.value.trim().toLowerCase();
        return submitting(btn, err, 'Creating…', async () => {
          await api('POST', '/v1/super/setup', { code: code.value.trim(), username, password: pw.value });
          const r = await api('POST', '/v1/super/session', { username, password: pw.value });
          saveToken(r.token);
          await load();
        });
      },
    },
    h('label', {}, 'Setup code', code, h('span', { class: 'muted small' }, 'Shown once in the server log ("Owner setup: … setup code …").')),
    h('label', {}, 'Your ID', id),
    h('label', {}, 'Password (at least 8 characters)', p1.box, p1.caps),
    h('label', {}, 'Confirm password', p2.box, p2.caps),
    err,
    btn,
  );
  authScreen('Set up the owner account', 'You own this CellMate server: you create the companies that may use it. You sign in here with this ID and password (no company code).', form);
  code.focus();
}

const LAST_ID = 'cellmate-super-id';
const lastId = () => {
  try {
    return localStorage.getItem(LAST_ID) || '';
  } catch {
    return '';
  }
};
const rememberId = (v) => {
  try {
    if (v) localStorage.setItem(LAST_ID, v);
    else localStorage.removeItem(LAST_ID);
  } catch {
    // storage blocked
  }
};

function showLogin(message) {
  const err = h('div', { class: 'error', hidden: !message, role: 'alert' }, message || '');
  const id = h('input', { autocomplete: 'username', placeholder: 'e.g. harsh', autocapitalize: 'none', spellcheck: 'false', required: true, value: lastId() });
  const p = passwordField('current-password');
  const remember = h('input', { type: 'checkbox', checked: !!lastId() });
  const btn = h('button', { class: 'primary', type: 'submit' }, 'Sign in');
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        const username = id.value.trim().toLowerCase();
        return submitting(btn, err, 'Signing in…', async () => {
          const r = await api('POST', '/v1/super/session', { username, password: p.input.value });
          rememberId(remember.checked ? username : '');
          saveToken(r.token);
          p.input.value = '';
          await load();
        });
      },
    },
    h('label', {}, 'Owner ID', id),
    h('label', {}, 'Password', p.box, p.caps),
    h(
      'div',
      { class: 'label-row' },
      h('label', { class: 'check' }, remember, 'Remember my ID'),
      h('button', { type: 'button', class: 'link', onclick: () => showForgot(id.value.trim().toLowerCase()) }, 'Forgot password?'),
    ),
    err,
    btn,
  );
  authScreen('Sign in', 'Create companies, approve requests and move people between companies.', form, 'Signed-in sessions end after 8 hours or when this tab is closed.');
  (id.value ? p.input : id).focus();
}

/**
 * Forgot password: step 1 asks for a reset code (written to the server log — only someone with access to the server
 * can read it), step 2 sets a new password with that code.
 */
function showForgot(prefill) {
  const err = h('div', { class: 'error', hidden: true, role: 'alert' });
  const id = h('input', { autocomplete: 'username', placeholder: 'e.g. harsh', autocapitalize: 'none', spellcheck: 'false', required: true, value: prefill || lastId() });
  const btn = h('button', { class: 'primary', type: 'submit' }, 'Get a reset code');
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        const username = id.value.trim().toLowerCase();
        return submitting(btn, err, 'Sending…', async () => {
          await api('POST', '/v1/super/reset/request', { username });
          showResetCode(username);
        });
      },
    },
    h('label', {}, 'Owner ID', id),
    err,
    btn,
    h('button', { type: 'button', class: 'link', onclick: () => showLogin() }, '← Back to sign in'),
  );
  authScreen('Reset your password', 'This server sends no e-mail. A one-time reset code is written to the server log, so only someone with access to the server can reset the owner password.', form);
  id.focus();
}

function showResetCode(username) {
  const err = h('div', { class: 'error', hidden: true, role: 'alert' });
  const code = h('input', { autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: 'false', required: true, placeholder: 'e.g. Xy3_k9Qa' });
  const p1 = passwordField('new-password', 'At least 8 characters');
  const p2 = passwordField('new-password');
  const btn = h('button', { class: 'primary', type: 'submit' }, 'Set new password');
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        if (p1.input.value !== p2.input.value) {
          err.textContent = 'The two passwords are different';
          err.hidden = false;
          return;
        }
        return submitting(btn, err, 'Saving…', async () => {
          await api('POST', '/v1/super/reset', { username, code: code.value.trim(), password: p1.input.value });
          showLogin();
          const note = h('div', { class: 'note', role: 'status' }, 'Password changed. Sign in with the new password.');
          document.querySelector('.login .card form')?.prepend(note);
        });
      },
    },
    h('div', { class: 'note' }, 'If ', h('b', {}, username), ' is the owner ID, a code is now in the server log (valid 15 minutes). On the server run:'),
    h('div', { class: 'code' }, 'cd ~/meetme/infra && sudo docker compose logs --since 20m server | grep "Owner password reset"'),
    h('label', {}, 'Reset code', code),
    h('label', {}, 'New password', p1.box, p1.caps),
    h('label', {}, 'Confirm new password', p2.box, p2.caps),
    err,
    btn,
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'link', onclick: () => showForgot(username) }, 'Get a new code'), h('button', { type: 'button', class: 'link', onclick: () => showLogin() }, 'Back to sign in')),
  );
  authScreen('Enter the reset code', 'Every owner session signs out once the password is changed.', form);
  code.focus();
}

async function signOut() {
  await api('DELETE', '/v1/super/session').catch(() => {});
  saveToken(null);
  showLogin();
}

// ------------------------------------------------------------------ dialogs

function dialog(...content) {
  const close = () => overlay.remove();
  const overlay = h('div', { class: 'overlay', onclick: (e) => e.target === overlay && close() }, h('div', { class: 'card stack' }, ...content(close)));
  document.body.append(overlay);
  return close;
}

/** The QR invite the person scans in the CellMate app (then they only choose a password). */
function showInvite(title, text, r, login) {
  const qr = h('div', { class: 'qr' });
  qr.innerHTML = r.qrSvg; // generated by this server from the invite code
  const copy = h('button', {}, 'Copy invite code');
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(r.code).catch(() => {});
    copy.textContent = 'Copied';
  });
  dialog((close) => [
    h('div', { class: 'title' }, title),
    h('div', { class: 'note' }, text),
    login
      ? h('div', { class: 'code' }, `Company code: ${login.code}
Admin ID: ${login.id}
Temporary password: ${login.password}`)
      : null,
    login ? h('div', { class: 'muted small' }, 'They sign in with these in the CellMate app and must then choose their own password. Or they scan this QR:') : null,
    h('div', { class: 'row center' }, qr),
    h('div', { class: 'muted small' }, `Works once, until ${new Date(r.invite?.expires ?? r.expires).toLocaleString()}. Anyone with it can set up the account: show it in person or send it privately.`),
    h('div', { class: 'code' }, r.code),
    h('div', { class: 'row' }, copy, h('button', { class: 'primary', onclick: close }, 'Done')),
  ]);
}

function ask(title, fields, submitText, onSubmit) {
  const err = h('div', { class: 'error', hidden: true });
  const inputs = fields.map((f) =>
    f.options
      ? h('select', {}, ...f.options.map(([v, label]) => h('option', { value: v }, label)))
      : h('input', { value: f.value || '', placeholder: f.placeholder || '', autocapitalize: 'none' }),
  );
  const btn = h('button', { class: 'primary', type: 'submit' }, submitText);
  dialog((close) => [
    h(
      'form',
      {
        class: 'stack',
        onsubmit: async (e) => {
          e.preventDefault();
          err.hidden = true;
          btn.disabled = true;
          try {
            await onSubmit(inputs.map((i) => i.value.trim()));
            close();
          } catch (ex) {
            err.textContent = ex.message;
            err.hidden = false;
          } finally {
            btn.disabled = false;
          }
        },
      },
      h('div', { class: 'title' }, title),
      ...fields.map((f, i) => h('label', {}, f.label, inputs[i], f.hint ? h('span', { class: 'muted small' }, f.hint) : null)),
      err,
      h('div', { class: 'row' }, h('button', { type: 'button', onclick: close }, 'Cancel'), btn),
    ),
  ]);
  inputs[0]?.focus();
}

function confirmThen(text, fn) {
  if (window.confirm(text)) fn().catch((e) => window.alert(e.message));
}

// ------------------------------------------------------------------ pages

async function load() {
  const r = await api('GET', '/v1/super/companies');
  companies = r.companies;
  render();
}

function render() {
  who.replaceChildren(h('button', { class: 'link', onclick: () => void signOut() }, 'Sign out'));
  const waiting = companies.filter((c) => c.status === 'pending');
  const others = companies.filter((c) => c.status !== 'pending');
  app.replaceChildren(
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('h1', {}, 'Companies'), h('div', { class: 'muted small' }, 'Admins of each company manage their own people. You decide which companies may use this server.')),
      h('button', { class: 'primary', onclick: newCompany }, '+ New company'),
      h('button', { onclick: () => void load() }, 'Refresh')),
    h(
      'div',
      { class: 'stats' },
      stat('Active companies', companies.filter((c) => c.status === 'active').length, 'active'),
      stat('Waiting for approval', waiting.length, 'pending'),
      stat('Suspended', companies.filter((c) => c.status === 'suspended').length, 'suspended'),
      stat('People in all companies', companies.reduce((n, c) => n + c.users, 0), 'plain'),
    ),
    h('h2', {}, `Waiting for approval (${waiting.length})`),
    waiting.length ? h('div', {}, ...waiting.map(companyCard)) : h('div', { class: 'muted small' }, 'No requests. People ask for a company with "Register your company" in the app.'),
    h('h2', {}, `All companies (${others.length})`),
    h('div', {}, ...others.map(companyCard)),
  );
}

function stat(label, value, kind) {
  return h('div', { class: `card stat ${kind}` }, h('div', { class: 'stat-value' }, String(value)), h('div', { class: 'muted small' }, label));
}

function companyCard(c) {
  const actions = [];
  if (c.status === 'pending') {
    actions.push(
      h('button', { class: 'ok', onclick: () => confirmThen(`Approve "${c.name}"? Its admin can start using CellMate at once.`, async () => {
        await api('PUT', `/v1/super/companies/${c.code}/status`, { status: 'active' });
        await load();
      }) }, 'Approve'),
      h('button', { class: 'danger', onclick: () => confirmThen(`Turn down "${c.name}"? The company and its account are deleted.`, async () => {
        await api('DELETE', `/v1/super/companies/${c.code}`);
        await load();
      }) }, 'Turn down'),
    );
  } else if (c.status === 'suspended') {
    actions.push(h('button', { class: 'ok', onclick: () => confirmThen(`Let "${c.name}" use CellMate again?`, async () => {
      await api('PUT', `/v1/super/companies/${c.code}/status`, { status: 'active' });
      await load();
    }) }, 'Resume'));
  } else {
    actions.push(h('button', { class: 'danger', onclick: () => confirmThen(`Suspend "${c.name}"? Everyone in it is signed out and can't connect until you resume it. Nothing is deleted.`, async () => {
      await api('PUT', `/v1/super/companies/${c.code}/status`, { status: 'suspended' });
      await load();
    }) }, 'Suspend'));
  }
  actions.push(h('button', { onclick: () => ask(`Rename ${c.code}`, [{ label: 'Company name', value: c.name }], 'Save', async ([name]) => {
    await api('PUT', `/v1/super/companies/${c.code}`, { name });
    await load();
  }) }, 'Rename'));
  const open = openPeople.has(c.code);
  actions.push(h('button', { onclick: () => {
    if (open) openPeople.delete(c.code);
    else openPeople.add(c.code);
    render();
  } }, open ? 'Hide people' : `People (${c.users})`));

  const card = h('div', { class: 'card company' },
    h('div', { class: 'row' },
      h('div', { class: 'grow' }, h('span', { class: 'title' }, c.name), ' ', h('span', { class: 'muted small' }, `code: ${c.code}`)),
      h('span', { class: `pill ${c.status}` }, c.status === 'pending' ? 'Waiting' : c.status === 'active' ? 'Active' : 'Suspended')),
    h('div', { class: 'muted small' }, `${c.users} ${c.users === 1 ? 'person' : 'people'} · admins: ${c.admins.map(idOf).join(', ') || 'none'} · since ${new Date(c.createdAt).toLocaleDateString()}`),
    h('div', { class: 'row' }, ...actions),
  );
  if (open) {
    const box = h('div', { class: 'people' }, h('div', { class: 'muted small' }, 'Loading…'));
    card.append(box);
    void api('GET', `/v1/super/companies/${c.code}/users`).then((r) => box.replaceChildren(...peopleList(c, r.users)), (e) => box.replaceChildren(h('div', { class: 'error' }, e.message)));
  }
  return card;
}

function peopleList(c, users) {
  if (!users.length) return [h('div', { class: 'muted small' }, 'Nobody yet.')];
  return users.map((u) => {
    const tags = [];
    if (u.admin) tags.push(h('span', { class: 'pill active' }, 'Admin'));
    if (u.moved) tags.push(h('span', { class: 'pill plain' }, 'Moved away'));
    if (u.banned) tags.push(h('span', { class: 'pill suspended' }, 'Blocked'));
    if (!u.active && !u.moved) tags.push(h('span', { class: 'pill pending' }, 'Not signed in yet'));
    const buttons = [];
    if (!u.moved) {
      buttons.push(h('button', { onclick: () => moveDialog(c, u) }, 'Move to…'));
      if (!u.banned) buttons.push(h('button', { onclick: async () => {
        try {
          const r = await api('POST', `/v1/super/companies/${c.code}/invite`, { username: u.username });
          showInvite(`New QR for ${u.name || idOf(u.username)}`, 'Their old phone stops working once they use this.', r);
        } catch (e) {
          window.alert(e.message);
        }
      } }, 'New QR'));
    }
    return h('div', { class: 'person' }, h('div', { class: 'grow' }, h('b', {}, u.name || idOf(u.username)), ' ', h('span', { class: 'muted small' }, `@${idOf(u.username)}`)), ...tags, ...buttons);
  });
}

function moveDialog(c, u) {
  const targets = companies.filter((x) => x.code !== c.code && x.status !== 'pending');
  if (!targets.length) return window.alert('There is no other approved company to move them to.');
  ask(
    `Move ${u.name || idOf(u.username)}`,
    [
      { label: 'To company', options: targets.map((t) => [t.code, `${t.name} (${t.code})`]) },
      { label: 'Their ID there', value: idOf(u.username), hint: 'Change it if that ID is already taken there.' },
    ],
    'Move',
    async ([to, id]) => {
      const r = await api('POST', '/v1/super/transfer', { username: u.username, to, id });
      await load();
      showInvite(
        r.returning ? 'Back to their old account' : 'Moved',
        `${u.name || idOf(u.username)} now belongs to ${to}${r.returning ? ': their old account there opens again with its groups and settings' : ''}. In the app they scan this QR and choose a password; their chats stay on their phone. Their account in ${c.code} is kept, closed.`,
        r,
      );
    },
  );
}

function newCompany() {
  ask(
    'New company',
    [
      { label: 'Company name', placeholder: 'e.g. Acme Pvt Ltd' },
      { label: 'Company code', placeholder: 'e.g. acme', hint: '2-16 letters/digits. People type it when they sign in. It cannot be changed later.' },
      { label: 'First admin: ID', placeholder: 'e.g. ravi' },
      { label: 'First admin: full name', placeholder: 'e.g. Ravi Kumar' },
    ],
    'Create',
    async ([name, code, adminId, adminName]) => {
      const r = await api('POST', '/v1/super/companies', { name, code: code.toLowerCase(), adminId: adminId.toLowerCase(), adminName });
      await load();
      showInvite(
        `${name} created`,
        `Send these to ${adminName || adminId} privately. After signing in they add their own people from the Admin page of the app.`,
        r,
        { code: code.toLowerCase(), id: adminId.toLowerCase(), password: r.tempPassword },
      );
    },
  );
}

void start();
