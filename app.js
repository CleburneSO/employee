/* Employee Portal — static front end for GitHub Pages + Supabase */
(() => {
  'use strict';

  const cfg = window.APP_CONFIG || {};
  const app = document.getElementById('app');

  if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes('YOUR-PROJECT')) {
    app.innerHTML = `<div class="auth-wrap"><div class="card auth-card">
      <h2>Setup needed</h2>
      <p>Open <code>config.js</code> and paste in your Supabase project URL and anon key.</p>
    </div></div>`;
    return;
  }

  const ORG = cfg.COMPANY_NAME || 'Employee Portal';
  const REPORT_TITLE = cfg.REPORT_TITLE || 'DAILY REPORT';
  // Which parts of the portal are on (FEATURES in config.js). Everything is on unless switched off,
  // e.g. the jail portal turns off case numbers, patrol stats and off-duty jobs.
  const FEATURES = { cases: true, stats: true, offduty: true, comp: true, uniforms: true, info: false, ...(cfg.FEATURES || {}) };
  // Shifts (A/B) and shift supervisors: on wherever patrol stats are, unless set on their own
  if (FEATURES.shifts === undefined) FEATURES.shifts = FEATURES.stats !== false;
  const on = (f) => FEATURES[f] !== false;
  // Comp time: everyone (true), nobody (false), or only people ticked "Has comp time" on the People tab ('ticked')
  const compPerPerson = FEATURES.comp === 'ticked';
  const hasComp = (p) => on('comp') && (!compPerPerson || !!p?.comp_time);
  const PORTAL_LABEL = cfg.PORTAL_LABEL || '';   // e.g. "Jail", shown next to the logo
  const PERIOD_DAYS = Number(cfg.PAY_PERIOD_DAYS) || 14;
  // The portal's first pay period (FIRST_PAY_PERIOD in config.js). Every pay period is counted
  // in PAY_PERIOD_DAYS steps from this date, and nothing earlier is offered.
  const FIRST_PERIOD = cfg.FIRST_PAY_PERIOD || '2026-10-01';
  const PERIOD_ANCHOR = FIRST_PERIOD;
  const LOGO = cfg.LOGO === undefined ? 'logo.png' : cfg.LOGO;   // '' = no logo
  // The round seal (sidebar, sign-in): the page's icon, so the jail portal finds it one folder up
  const SEAL = document.querySelector('link[rel="icon"]')?.getAttribute('href') || 'seal.png';
  // Logo image; hides itself if the file isn't there
  const logoImg = (cls) => LOGO
    ? `<img src="${esc(LOGO)}" alt="${esc(ORG)}" class="${cls}" onerror="this.remove()">`
    : '';

  // Invite and password-reset links land here with the link type in the URL hash.
  // Read it before supabase-js consumes and clears the hash.
  const linkType = new URLSearchParams(location.hash.slice(1)).get('type');
  let mustSetPassword = linkType === 'invite' || linkType === 'recovery';

  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  const state = { session: null, profile: null, view: 'calendar', month: null, calMine: false, dir: {}, people: {}, duties: [], filterUser: '', cases: { year: null, q: '', page: 0 }, audit: { page: 0, actor: '', subject: '', area: '', from: '', to: '' } };
  let loadedUserId = null;

  const TIME_OFF_TYPES = [
    ['vacation', 'Vacation'], ['sick', 'Sick'], ['comp', 'Comp time used'], ['comp_earned', 'Comp time earned'],
    ['personal', 'Personal'], ['unpaid', 'Unpaid'], ['other', 'Other']   // older requests only
  ];

  // Hour lines every employee has (matches the paper Deputies Daily Report)
  const EXTRA_HOURS = [
    ['vacation_hours', 'Total Vacation Hours', 'Please list here Vacation hours you have used or would like cashed out.'],
    ['holiday_hours', 'Total Holiday Hours', ''],
    ['sick_hours', 'Total Sick Hours', 'Note: Once you reach 80 hours (including Holiday Hours) sick leave stops. A Dr.’s excuse is required to use sick leave for more than 2 consecutive days.']
  ];
  // Columns used by the first version, before special duties were assignable
  const LEGACY_HOURS = [
    ['traffic_ot_hours', 'Traffic OT', 'Total Traffic Overtime Hours', 'This is only for grant overtime hours worked such as STEP.'],
    ['k9_hours', 'K9', 'K9 At Home Care', '.5 HOUR FOR UNSCHEDULED WORK DAYS']
  ];
  // Special-duty lines on a saved timesheet (K9, DEA, Supervisor, …)
  function dutyLines(t) {
    const lines = (t.duty_hours || []).map((d) => ({ ...d, hours: Number(d.hours) || 0 }));
    for (const [k, name, label, note] of LEGACY_HOURS) {
      if (Number(t[k])) lines.push({ name, label, note, hours: Number(t[k]) });
    }
    return lines;
  }
  const dutyChips = (t) => dutyLines(t).filter((d) => d.hours > 0)
    .map((d) => `<span class="chip">${esc(d.name)} ${hrs(d.hours)}</span>`).join(' ');
  const SIGN_STATEMENT = 'By signing, you agree that the time reported is reported accurate and true.';

  /* ---------------- helpers ---------------- */
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const me = () => state.session.user.id;
  const isManager = () => state.profile?.role === 'manager';
  const isOwner = () => isManager() && !!state.profile?.is_owner;   // site owner: set only from the Supabase SQL Editor
  // Time off is approved by managers ticked "Approves time off" on the People tab (the sheriff and chief deputy).
  // If nobody is ticked, any manager can (the database applies the same rule).
  const timeOffApprovers = () => Object.values(state.people).filter((p) => p.role === 'manager' && p.active !== false && p.timeoff_approver);
  const canApproveTimeOff = () => isManager() && (!!state.profile?.timeoff_approver || !timeOffApprovers().length);
  // Only approvers (or the site owner) pick who approves, so other managers (e.g. clerks) can't give themselves approval
  const canSetApprovers = () => canApproveTimeOff() || isOwner();
  // Shift supervisors (People → Supervisor, with a shift) decide vacation, sick and comp time used for
  // their own shift letter, not their own requests. The database enforces it; deputies only ever
  // receive the requests they may decide.
  const isShiftSupervisor = () => !!(state.profile?.is_supervisor && state.profile?.shift);
  // One name for each role, everywhere it's shown
  const roleLabel = (p) => (p?.is_owner ? 'Site owner' : p?.role === 'manager' ? 'Manager'
    : on('shifts') && p?.is_supervisor && p?.shift ? `${p.shift} Shift supervisor` : 'Employee');
  const shiftCanDecide = (r) => isShiftSupervisor() && r.user_id !== me() && ['vacation', 'sick', 'comp'].includes(r.type)
    && (!isManager() || state.people[r.user_id]?.shift === state.profile.shift);
  const canDecide = (r) => (isManager() && canApproveTimeOff()) || shiftCanDecide(r);
  const approverNames = () => timeOffApprovers().map((p) => p.full_name || p.email).join(' or ');
  const round2 = (n) => Math.round(n * 100) / 100;
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const hrs = (v) => String(Number(Number(v || 0).toFixed(2)));   // 12, 12.5, 0.5
  // "18:00" -> "6p", "06:30" -> "6:30a" (how times are written on the paper forms)
  const clock = (v) => { if (!v) return ''; const [h, m] = v.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'a' : 'p'}`; };

  const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const isoDate = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const fmtDate = (s) => parseDate(s).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const fmtShort = (s) => { const d = parseDate(s); return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`; };
  const fmtDay = (s) => parseDate(s).toLocaleDateString(undefined, { weekday: 'short' });
  const fmtDateTime = (ts) => ts ? new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const badge = (s) => `<span class="badge badge-${esc(s)}">${esc(s === 'needs_signature' ? 'needs signature' : s)}</span>`;
  const typeLabel = (t) => (TIME_OFF_TYPES.find(([k]) => k === t) || [t, t])[1];
  const dayCount = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000) + 1;
  const dateRange = (a, b) => a === b ? fmtDate(a) : `${fmtDate(a)} – ${fmtDate(b)}`;

  /* pay periods */
  function periodStartFor(d) {
    const anchor = parseDate(PERIOD_ANCHOR);
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((x - anchor) / 86400000);
    return addDays(anchor, Math.floor(diff / PERIOD_DAYS) * PERIOD_DAYS);
  }
  const periodEnd = (s) => isoDate(addDays(parseDate(s), PERIOD_DAYS - 1));
  const periodLabel = (s) => `${fmtShort(s)} – ${fmtShort(periodEnd(s))}`;
  const periodDays = (s) => [...Array(PERIOD_DAYS)].map((_, i) => isoDate(addDays(parseDate(s), i)));
  function periodOptions(extra = [], back = 8, ahead = 1) {
    const cur = periodStartFor(new Date());
    // only real pay periods: on or after the first one and on the 14-day schedule
    const onSchedule = (p) => p >= FIRST_PERIOD && Math.round((parseDate(p) - parseDate(FIRST_PERIOD)) / 86400000) % PERIOD_DAYS === 0;
    const set = new Set(extra.filter(onSchedule));
    for (let i = ahead; i >= -back; i--) {
      const p = isoDate(addDays(cur, i * PERIOD_DAYS));
      if (p >= FIRST_PERIOD) set.add(p);
    }
    if (!set.size) set.add(FIRST_PERIOD);
    return [...set].sort().reverse();
  }
  const atLeastFirst = (p) => (p < FIRST_PERIOD ? FIRST_PERIOD : p);
  const currentPeriod = () => atLeastFirst(isoDate(periodStartFor(new Date())));
  const previousPeriod = () => atLeastFirst(isoDate(addDays(periodStartFor(new Date()), -PERIOD_DAYS)));
  const periodSelect = (id, selected, extra = []) =>
    `<select id="${id}">${periodOptions(extra).map((p) =>
      `<option value="${p}" ${p === selected ? 'selected' : ''}>${periodLabel(p)}${p === currentPeriod() ? ' (current)' : ''}</option>`).join('')}</select>`;

  function personName(id, fallback = '') {
    if (id === me()) return state.profile.full_name;
    return state.people[id]?.full_name || state.people[id]?.email || state.dir[id]?.full_name || fallback;
  }

  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (isError ? ' error' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), 4000);
  }

  // An error that belongs to one place on the form: shown next to it, not just in a toast
  class FieldError extends Error { constructor(msg, el) { super(msg); this.el = el; } }
  function clearFieldErrors(root = document) {
    $$('.field-error', root).forEach((x) => x.remove());
    $$('.has-error', root).forEach((x) => x.classList.remove('has-error'));
  }
  function showFieldError(el, msg) {
    clearFieldErrors(el.closest('form') || document);
    el.classList.add('has-error');
    const box = document.createElement('div');
    box.className = 'field-error'; box.setAttribute('role', 'alert'); box.textContent = msg;
    if (el.tagName === 'TR') {   // a timesheet row: the message goes on its own line under the row
      const tr = document.createElement('tr'); tr.className = 'field-error-row';
      const td = document.createElement('td'); td.colSpan = 6; td.appendChild(box); tr.appendChild(td);
      el.after(tr);
    } else el.after(box);
    el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    const f = el.matches('input, select, textarea') ? el : $('input, select, textarea', el);
    f?.focus({ preventScroll: true });
  }
  // Typing into a field that has an error clears it (every form)
  document.addEventListener('input', (e) => {
    const host = e.target.closest?.('.has-error'); if (!host) return;
    host.classList.remove('has-error');
    const n = host.nextElementSibling;
    if (n?.classList.contains('field-error') || n?.classList.contains('field-error-row')) n.remove();
  });
  // Raw database / network messages people shouldn't have to read
  const friendlyError = (err) => {
    const m = String(err?.message || err || '');
    if (/failed to fetch|networkerror|load failed/i.test(m)) return 'Couldn’t reach the server. Check your connection and try again.';
    if (/cannot read|undefined|null|is not a function|unexpected token/i.test(m)) return 'Something went wrong on this page. Try again, and tell your supervisor if it keeps happening.';
    return m;
  };
  async function withBusy(btn, fn) {
    if (btn) btn.disabled = true;
    try { await fn(); }
    catch (err) {
      if (err instanceof FieldError && err.el?.isConnected) showFieldError(err.el, err.message);   // shown (and announced) next to the field
      else toast(friendlyError(err), true);
      if (!(err instanceof FieldError)) console.error(err);
    }
    finally { if (btn && btn.isConnected) btn.disabled = false; }
  }

  // Copy each column's heading onto its cells so phones can show tables as cards
  function labelTables(root) {
    $$('table.list', root).forEach((t) => {
      const heads = $$('thead th', t).map((th) => th.textContent.trim());
      $$('tbody tr', t).forEach((tr) => {
        let i = 0;
        [...tr.children].forEach((td) => {
          if (!td.hasAttribute('data-label')) td.setAttribute('data-label', td.colSpan > 1 ? '' : (heads[i] || ''));
          i += td.colSpan || 1;
        });
      });
    });
  }

  let modalReturn = null, modalOnClose = null, modalIntercept = null;
  function openModal(html) {
    const m = $('#modal'), wasOpen = !m.classList.contains('hidden');
    if (!wasOpen) modalReturn = document.activeElement;
    $('#modal-body').innerHTML = html;
    labelTables($('#modal-body'));
    const h = $('#modal-body h2, #modal-body h3, #modal-body .modal-head');
    if (h) { h.id = h.id || 'modal-title'; m.setAttribute('aria-labelledby', h.id); } else m.removeAttribute('aria-labelledby');
    m.classList.remove('hidden');
    m.scrollTop = 0;
    (h || $('.modal-close', m)).setAttribute('tabindex', '-1');
    (h || $('.modal-close', m)).focus({ preventScroll: true });
  }
  function closeModal() {
    const m = $('#modal');
    $('#modal-body').classList.remove('show-sheet');
    if (m.classList.contains('hidden')) return;
    if (modalIntercept) { const f = modalIntercept; modalIntercept = null; return f(); }   // a question on top of a pop-up: back to the pop-up
    m.classList.add('hidden'); $('#modal-body').innerHTML = '';
    const cb = modalOnClose; modalOnClose = null; cb?.();
    if (modalReturn?.isConnected) modalReturn.focus({ preventScroll: true });
    modalReturn = null;
  }
  $('#modal .modal-close').onclick = closeModal;
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
    if (e.key === 'Tab' && !$('#modal').classList.contains('hidden')) {   // keep Tab inside the pop-up
      const f = $$('#modal button, #modal [href], #modal input, #modal select, #modal textarea, #modal [tabindex]:not([tabindex="-1"])').filter((x) => !x.disabled && x.offsetParent);
      if (!f.length) return;
      const a = f[0], z = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === a || !$('#modal').contains(document.activeElement))) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    }
  });
  // Keyboard shortcuts for people working at a desk (never while typing in a field, never inside a pop-up):
  //   j / k  next / previous item on a list (its Review or View button), Enter opens it
  //   /      jump to the search box on the page
  //   ?      list these
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, select, textarea, [contenteditable]')) return;
    if (!$('#modal').classList.contains('hidden')) return;
    if (e.key === 'j' || e.key === 'k') {
      const items = $$('#view table.list td.right .btn, #view .todo-item').filter((b) => b.offsetParent);
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement);
      const next = items[i < 0 ? 0 : Math.max(0, Math.min(items.length - 1, i + (e.key === 'j' ? 1 : -1)))];
      next.focus(); next.scrollIntoView({ block: 'nearest' });
      next.closest('tr, li')?.classList.add('kb-on');
      $$('#view .kb-on').forEach((x) => { if (!x.contains(next)) x.classList.remove('kb-on'); });
    } else if (e.key === '/') {
      const q = $$('#view input[type="search"]').find((x) => x.offsetParent);
      if (q) { e.preventDefault(); q.focus(); q.select(); }
    } else if (e.key === '?') {
      e.preventDefault();
      openModal(`<h2>Keyboard shortcuts</h2><dl class="keys">
        <div><dt><kbd>j</kbd> <kbd>k</kbd></dt><dd>Next or previous item on a list</dd></div>
        <div><dt><kbd>Enter</kbd></dt><dd>Open it</dd></div>
        <div><dt><kbd>/</kbd></dt><dd>Search (People, Info)</dd></div>
        <div><dt><kbd>Tab</kbd></dt><dd>In a timesheet, Approve and Send back are the next buttons after the note</dd></div>
        <div><dt><kbd>Esc</kbd></dt><dd>Close a pop-up</dd></div></dl>`);
    }
  });
  // The portal's one confirmation dialog (instead of the browser's confirm()). Resolves true / false.
  // Asked from inside an open pop-up, it sits on top of it and hands the pop-up back untouched.
  function askConfirm({ title, body = '', ok = 'OK', cancel = 'Cancel', danger = false }) {
    return new Promise((resolve) => {
      const m = $('#modal'), mb = $('#modal-body');
      const stacked = !m.classList.contains('hidden');
      const saved = stacked ? [...mb.childNodes] : null, savedLabel = m.getAttribute('aria-labelledby'), savedScroll = m.scrollTop;
      const back = document.activeElement;
      if (stacked) saved.forEach((n) => n.remove());
      openModal(`<h2>${esc(title)}</h2>${body ? `<div class="confirm-body">${body}</div>` : ''}
        <div class="row confirm-actions"><button type="button" class="btn ${danger ? 'danger' : 'primary'}" id="cf-ok">${esc(ok)}</button>
        <button type="button" class="btn" id="cf-no">${esc(cancel)}</button></div>`);
      const finish = (v) => {
        if (stacked) {
          modalIntercept = null;
          mb.innerHTML = ''; saved.forEach((n) => mb.appendChild(n));
          if (savedLabel) m.setAttribute('aria-labelledby', savedLabel);
          m.scrollTop = savedScroll; back?.focus?.({ preventScroll: true });
        } else { modalOnClose = null; closeModal(); }
        resolve(v);
      };
      if (stacked) modalIntercept = () => finish(false); else modalOnClose = () => resolve(false);
      $('#cf-ok').onclick = () => finish(true);
      $('#cf-no').onclick = () => finish(false);
    });
  }

  function downloadCSV(filename, rows) {
    const csv = rows.map((r) => r.map((v) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    const n = Math.max(0, rows.length - 1);
    toast(`Downloaded ${filename} (${n} row${n === 1 ? '' : 's'}).`);
  }

  /* ---------------- signature pad ---------------- */
  function createSignaturePad(canvas) {
    const ctx = canvas.getContext('2d');
    let drawing = false, empty = true, last = null;

    function reset() {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = r.width * dpr;
      canvas.height = r.height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, r.width, r.height);
      ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.strokeStyle = '#111'; ctx.fillStyle = '#111';
      empty = true;
    }
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      drawing = true; last = pos(e);
      canvas.setPointerCapture(e.pointerId);
      ctx.beginPath(); ctx.arc(last.x, last.y, 1.1, 0, Math.PI * 2); ctx.fill();
      empty = false;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = pos(e);
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      last = p;
    });
    const stop = () => { drawing = false; };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);

    // No mouse or finger handy (keyboard, screen reader): the typed name, set in a handwriting face, is the signature
    function typeName(name) {
      reset();
      const r = canvas.getBoundingClientRect();
      ctx.font = `italic ${Math.round(Math.min(34, r.height * .3))}px "Segoe Script", "Snell Roundhand", "Brush Script MT", cursive`;
      ctx.fillText(name, 22, r.height - 34, r.width - 110);
      empty = false;
    }
    reset();
    return { clear: reset, isEmpty: () => empty, toDataURL: () => canvas.toDataURL('image/png'), typeName };
  }

  /* ---------------- auto sign-out when idle ---------------- */
  const IDLE_MS = (Number(cfg.IDLE_MINUTES) || 30) * 60000;
  const WARN_MS = Math.min(2 * 60000, IDLE_MS / 2);
  const IDLE_KEY = `portal_last_activity:${cfg.SUPABASE_URL}`;   // per portal (they share one web address)
  let idleOn = false, idleTimer = null, lastLocal = Date.now(), signedOutForIdle = false;
  const storeActivity = (t) => { try { localStorage.setItem(IDLE_KEY, String(t)); } catch (_) { /* private mode */ } };
  const lastActivity = () => { let t = lastLocal; try { t = Math.max(t, Number(localStorage.getItem(IDLE_KEY)) || 0); } catch (_) { /* ignore */ } return t; };
  function markActive() {
    const now = Date.now();
    if (now - lastLocal < 10000 && !$('#idle-warn')) return;   // don't write on every mouse move
    lastLocal = now; storeActivity(now);
    if ($('#idle-warn')) checkIdle();
  }
  function showIdleWarning(msLeft) {
    let w = $('#idle-warn');
    if (!w) {
      document.body.insertAdjacentHTML('beforeend', `<div id="idle-warn" class="idle-warn" role="alertdialog" aria-live="assertive">
        <div class="idle-box"><strong>Still there?</strong>
        <p>For security, you’ll be signed out in <span id="idle-left"></span> because of inactivity. Timesheets are saved as drafts; anything else you haven’t saved will be lost.</p>
        <button class="btn primary" id="idle-stay">Stay signed in</button></div></div>`);
      w = $('#idle-warn');
      $('#idle-stay').onclick = () => { lastLocal = Date.now(); storeActivity(lastLocal); hideIdleWarning(); };
    }
    const s = Math.max(0, Math.ceil(msLeft / 1000));
    $('#idle-left').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  function hideIdleWarning() { $('#idle-warn')?.remove(); }
  function checkIdle() {
    if (!idleOn) return;
    const idle = Date.now() - lastActivity();
    if (idle >= IDLE_MS) { idleSignOut(); return; }
    if (idle >= IDLE_MS - WARN_MS) showIdleWarning(IDLE_MS - idle); else hideIdleWarning();
  }
  const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'scroll', 'touchstart', 'mousemove', 'wheel'];
  function startIdleWatch() {
    if (idleOn) return;
    idleOn = true; lastLocal = Date.now(); storeActivity(lastLocal);
    ACTIVITY_EVENTS.forEach((ev) => document.addEventListener(ev, markActive, { passive: true, capture: true }));
    document.addEventListener('visibilitychange', checkIdle);   // phone waking up / tab coming back
    idleTimer = setInterval(checkIdle, 1000);
  }
  function stopIdleWatch() {
    idleOn = false; clearInterval(idleTimer); hideIdleWarning();
    ACTIVITY_EVENTS.forEach((ev) => document.removeEventListener(ev, markActive, { capture: true }));
    document.removeEventListener('visibilitychange', checkIdle);
  }
  async function idleSignOut() {
    stopIdleWatch(); closeModal(); signedOutForIdle = true;
    await sb.auth.signOut();
  }

  /* ---------------- auth flow ---------------- */
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') mustSetPassword = true;
    // Defer so we never call Supabase from inside the auth callback
    setTimeout(() => handleSession(session), 0);
  });

  async function handleSession(session) {
    state.session = session;
    if (!session) {
      loadedUserId = null; state.profile = null; state.people = {};
      stopIdleWatch();
      return renderLogin();
    }
    if (mustSetPassword) return renderSetPassword();
    if (loadedUserId === session.user.id) return; // token refresh etc.
    loadedUserId = session.user.id;
    try {
      await loadProfile();
      if (state.profile.active === false) return renderDeactivated();
      if (!state.profile.full_name) return renderNameSetup();
      if (isManager()) await loadPeople();
      renderShell();
    } catch (err) {
      loadedUserId = null;
      app.innerHTML = `<div class="auth-wrap"><div class="card auth-card">
        <h2>Something went wrong</h2><p class="error-text">${esc(err.message)}</p>
        <button class="btn" id="so">Sign out</button></div></div>`;
      $('#so').onclick = () => sb.auth.signOut();
    }
  }

  async function loadProfile() {
    const uid = state.session.user.id;
    let { data, error } = await sb.from('profiles').select('*').eq('id', uid).maybeSingle();
    if (error) throw error;
    if (!data) {
      const ins = await sb.from('profiles').insert({ id: uid, email: state.session.user.email }).select().single();
      if (ins.error) throw ins.error;
      data = ins.data;
    }
    state.profile = data;
  }

  async function loadPeople() {
    const { data, error } = await sb.from('profiles').select('*').order('full_name');
    if (error) throw error;
    state.people = Object.fromEntries(data.map((p) => [p.id, p]));
    return data;
  }

  async function loadDuties() {
    const { data, error } = await sb.from('duties').select('*').order('sort').order('name');
    if (error) throw error;
    state.duties = data;
    return data;
  }

  async function loadAssignments(userId) {
    let q = sb.from('profile_duties').select('user_id, duty_id');
    if (userId) q = q.eq('user_id', userId);
    const { data, error } = await q;
    if (error) throw error;
    return data;
  }

  function renderLogin(mode = 'login') {
    const reset = mode === 'reset';
    app.innerHTML = `<div class="auth-wrap auth-split">
      <section class="auth-brand" aria-hidden="true">
        <img src="${esc(SEAL)}" alt="" class="auth-seal" onerror="this.remove()">
        <div class="auth-brand-name">${esc(orgParts().join(' '))}</div>
        <div class="auth-brand-sub">Employee Portal${PORTAL_LABEL ? ` · ${esc(PORTAL_LABEL)}` : ''}</div>
        <ul class="auth-brand-list"><li>${icon('clock')}Timesheets &amp; time off</li><li>${icon('calendar')}Schedules &amp; announcements</li><li>${icon('shield')}Secure, recorded access</li></ul>
      </section>
      <div class="auth-side">
        <main class="card auth-card">
          ${logoImg('auth-logo')}
          <h1 class="auth-org">${esc(ORG)}</h1>
          ${PORTAL_LABEL ? `<p class="portal-label-auth">${esc(PORTAL_LABEL)} portal</p>` : ''}
          <h2 class="auth-h">${reset ? 'Reset your password' : 'Sign in'}</h2>
          <p class="muted auth-sub">${reset ? 'Enter your email and we’ll send you a reset link.' : 'Use your portal email and password.'}</p>
          ${signedOutForIdle && !reset ? `<div class="notice">${icon('lock')}<span>You were signed out after ${Math.round(IDLE_MS / 60000)} minutes of inactivity.</span></div>` : ''}
          <form id="auth-form" novalidate>
            <label>Email<input type="email" name="email" required autocomplete="email" placeholder="name@example.com"></label>
            ${reset ? '' : `<label>Password<span class="pw-wrap"><input type="password" name="password" required autocomplete="current-password" id="auth-pw">
              <button type="button" class="pw-toggle" id="pw-toggle" aria-label="Show password" aria-pressed="false">Show</button></span></label>`}
            <div class="field-error" id="auth-err" role="alert" hidden></div>
            <button class="btn primary block" type="submit">${reset ? 'Send reset link' : 'Sign in'}</button>
          </form>
          <button class="btn-link" id="toggle-mode">${reset ? 'Back to sign in' : 'Forgot password?'}</button>
          <p class="auth-legal">${icon('lock')}Authorized personnel only. Activity on this site is recorded.</p>
        </main>
        ${footerHTML()}
      </div>
    </div>`;
    signedOutForIdle = false;
    $('#toggle-mode').onclick = () => renderLogin(reset ? 'login' : 'reset');
    $('#pw-toggle')?.addEventListener('click', (e) => {
      const pw = $('#auth-pw'), show = pw.type === 'password';
      pw.type = show ? 'text' : 'password';
      e.target.textContent = show ? 'Hide' : 'Show';
      e.target.setAttribute('aria-pressed', String(show));
      e.target.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
    const authErr = (err) => {
      const m = String(err?.message || err || '');
      if (/invalid login|invalid credentials/i.test(m)) return 'That email and password don’t match. Check them, or use Forgot password below.';
      if (/not confirmed/i.test(m)) return 'This account hasn’t been set up yet. Use the link in your invite email first.';
      if (/rate limit|too many/i.test(m)) return 'Too many tries. Wait a minute, then try again.';
      return friendlyError(err);
    };
    $('#auth-form').onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target), box = $('#auth-err'), btn = e.target.querySelector('button[type="submit"]');
      box.hidden = true;
      if (!f.get('email') || (!reset && !f.get('password'))) { box.textContent = reset ? 'Enter your email.' : 'Enter your email and password.'; box.hidden = false; return; }
      btn.disabled = true;
      try {
        if (reset) {
          const { error } = await sb.auth.resetPasswordForEmail(f.get('email'), {
            redirectTo: location.origin + location.pathname
          });
          if (error) throw error;
          toast('Check your email for a reset link.');
          renderLogin();
        } else {
          const { error } = await sb.auth.signInWithPassword({ email: f.get('email'), password: f.get('password') });
          if (error) throw error;
        }
      } catch (err) { box.textContent = authErr(err); box.hidden = false; }
      finally { if (btn.isConnected) btn.disabled = false; }
    };
  }

  function renderSetPassword() {
    app.innerHTML = `<div class="auth-wrap"><div class="card auth-card">
      ${logoImg('auth-logo')}
      <h1>Set your password</h1>
      <p class="muted">Choose a password you’ll use to sign in (at least 8 characters).</p>
      <form id="pw-form">
        <label>New password<input type="password" name="pw" minlength="8" required autocomplete="new-password"></label>
        <label>Confirm password<input type="password" name="pw2" minlength="8" required autocomplete="new-password"></label>
        <button class="btn primary block" type="submit">Save password</button>
      </form>
    </div></div>`;
    $('#pw-form').onsubmit = (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      withBusy(e.target.querySelector('button'), async () => {
        if (f.get('pw') !== f.get('pw2')) throw new Error('Passwords don’t match.');
        const { error } = await sb.auth.updateUser({ password: f.get('pw') });
        if (error) throw error;
        mustSetPassword = false;
        history.replaceState(null, '', location.pathname);
        toast('Password saved.');
        loadedUserId = null;
        handleSession(state.session);
      });
    };
  }

  function renderDeactivated() {
    app.innerHTML = `<div class="auth-wrap"><div class="card auth-card">
      ${logoImg('auth-logo')}
      <h1>Account deactivated</h1>
      <p class="muted">This account no longer has access to the employee portal. If you think this is a mistake, contact your supervisor.</p>
      <button class="btn block" id="so">Sign out</button>
    </div></div>`;
    $('#so').onclick = () => sb.auth.signOut();
  }

  function renderNameSetup() {
    app.innerHTML = `<div class="auth-wrap"><div class="card auth-card">
      ${logoImg('auth-logo')}
      <h1>Welcome!</h1>
      <p class="muted">What’s your full name? This is how it will print on your timesheet.</p>
      <form id="name-form">
        <label>Full name<input name="name" required autocomplete="name"></label>
        <button class="btn primary block" type="submit">Continue</button>
      </form>
    </div></div>`;
    $('#name-form').onsubmit = (e) => {
      e.preventDefault();
      const name = new FormData(e.target).get('name').trim();
      withBusy(e.target.querySelector('button'), async () => {
        if (!name) throw new Error('Please enter your name.');
        const { error } = await sb.from('profiles').update({ full_name: name }).eq('id', me());
        if (error) throw error;
        state.profile.full_name = name;
        if (isManager()) await loadPeople();
        renderShell();
      });
    };
  }

  /* ---------------- light / dark ---------------- */
  const THEME_KEY = 'portal_theme';
  const savedTheme = () => { try { const t = localStorage.getItem(THEME_KEY); return t === 'dark' || t === 'light' ? t : null; } catch (_) { return null; } };
  const currentTheme = () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  function setTheme(t, save) {
    document.documentElement.setAttribute('data-theme', t);
    if (save) { try { localStorage.setItem(THEME_KEY, t); } catch (_) { /* private mode */ } }
    const b = $('#theme-toggle');
    if (b) {
      b.innerHTML = icon(t === 'dark' ? 'sun' : 'moon');
      b.title = b.ariaLabel = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    }
  }
  function bindThemeToggle() {
    setTheme(currentTheme(), false);
    $('#theme-toggle').onclick = () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark', true);
  }
  // Set the theme right away (in case an older index.html without the early script is cached)
  setTheme(savedTheme() || 'dark', false);   // dark is the portal's look; anyone can switch to light

  /* ---------------- icons ---------------- */
  // One consistent line-icon set (24×24, drawn with strokes) used across the app
  const ICON_PATHS = {
    calendar: '<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
    plane: '<path d="M3 13.5l7-2V5a2 2 0 0 1 4 0v6.5l7 2v2l-7-1.5V19l2.5 1.5V22L12 21l-4.5 1v-1.5L10 19v-5l-7 1.5z"/>',
    shirt: '<path d="M8 3l-5 3 2 5 2-1v11h10V10l2 1 2-5-5-3a4 4 0 0 1-8 0z"/>',
    hash: '<path d="M5 9h15M4 15h15M10 3L8 21M16 3l-2 18"/>',
    briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12.5h18"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
    home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    check: '<path d="M4 12.5l5 5L20 6.5"/>',
    inbox: '<path d="M3 13l3-8h12l3 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M3 13h5l1.5 2.5h5L16 13h5"/>',
    file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6 6 0 0 1 3.5 5.5"/>',
    box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
    chevronLeft: '<path d="M15 18l-6-6 6-6"/>',
    chevronDown: '<path d="M6 9l6 6 6-6"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
    shield: '<path d="M12 2.5l8 3v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10v-6z"/><path d="M9 12l2 2 4-4"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'
  };
  const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[n] || ''}</svg>`;

  /* ---------------- app shell ---------------- */
  const views = {};

  // Sidebar navigation, grouped; each item: [view, label, icon]
  const SB_KEY = 'portal_sidebar';
  function navGroups() {
    const work = [['calendar', 'Calendar', 'calendar'], ...(on('info') ? [['info', 'Info', 'info']] : []),
      ['timesheets', 'My Timesheets', 'clock'], ['timeoff', hasComp(state.profile) ? 'Time Off & Comp' : 'Time Off', 'plane'],
      ...(on('uniforms') ? [['uniforms', 'Uniforms', 'shirt']] : [])];
    const records = [...(on('cases') ? [['cases', 'Case Numbers', 'hash']] : []), ...(on('offduty') ? [['offduty', 'Off-Duty Jobs', 'briefcase']] : []),
      ...(on('stats') && canSeeStats() ? [['stats', 'Stats', 'chart']] : [])];
    const admin = isManager() ? [['adminhome', 'Dashboard', 'home'], ['review', 'Approvals', 'inbox'], ['payroll', 'Payroll', 'file'],
      ['team', 'People', 'users'], ...(on('uniforms') ? [['uniadmin', 'Uniform Orders', 'box']] : []), ['settings', 'Settings', 'gear']] : [];
    return [['My work', work], ['Records', records], ['Administration', admin]].filter(([, list]) => list.length);
  }

  // "CLEBURNE COUNTY SHERIFF'S OFFICE" → ["Cleburne County", "Sheriff's Office"]
  const orgParts = () => {
    const w = ORG.replace(/\b([A-Z])([A-Z']+)/g, (m, a, b) => a + b.toLowerCase()).replace(/'/g, '’').split(/\s+/);
    return w.length > 2 ? [w.slice(0, 2).join(' '), w.slice(2).join(' ')] : [w.join(' '), 'Employee Portal'];
  };
  function renderShell() {
    const groups = navGroups();
    const items = groups.flatMap(([, list]) => list);
    state.adminViews = isManager() ? ['adminhome', 'review', 'payroll', 'team', 'uniadmin', 'settings', 'person', 'tsfor', ...(isOwner() ? ['audit'] : [])] : [];
    if (!items.some(([k]) => k === state.view) && !state.adminViews.includes(state.view)) state.view = 'calendar';
    const navBtn = ([k, l, ic]) => `<button type="button" class="nav-item" data-view="${k}" data-label="${esc(l)}" title="${esc(l)}">${icon(ic)}<span class="nav-text">${esc(l)}</span>${k === 'review' ? '<span class="count tab-count" hidden></span>' : k === 'timeoff' && isShiftSupervisor() && !isManager() ? '<span class="count tab-count sup-count" hidden></span>' : ''}</button>`;
    let collapsed = false;
    try { collapsed = localStorage.getItem(SB_KEY) === 'collapsed'; } catch (_) { /* private mode */ }
    const p = state.profile;

    app.innerHTML = `
      <div class="shell${collapsed ? ' sb-collapsed' : ''}">
        <aside class="sidebar" id="sidebar" aria-label="Main navigation">
          <div class="sb-brand">
            <img src="${esc(SEAL)}" alt="" class="sb-seal" onerror="this.remove()">
            <div class="sb-name"><strong>${esc(orgParts()[0])}</strong><span>${esc(orgParts()[1])}</span></div>
          </div>
          ${PORTAL_LABEL ? `<div class="sb-portal">${esc(PORTAL_LABEL)} portal</div>` : ''}
          <nav class="tabs sb-nav" id="main-nav">
            ${groups.map(([g, list]) => `<div class="nav-group"><div class="nav-label">${esc(g)}</div>${list.map(navBtn).join('')}</div>`).join('')}
          </nav>
          <button type="button" class="sb-collapse" id="sb-collapse" aria-label="Collapse menu" title="Collapse menu">${icon('chevronLeft')}<span class="nav-text">Collapse</span></button>
        </aside>
        <div class="sb-scrim" id="sb-scrim"></div>
        <div class="main-col">
          <header class="topbar">
            <button type="button" class="icon-btn menu-toggle" id="menu-toggle" aria-label="Open menu" aria-expanded="false" aria-controls="sidebar">${icon('menu')}<span class="count menu-count" hidden></span></button>
            <div class="tb-crumb"><span class="tb-group"></span><span class="menu-current"></span></div>
            <div class="tb-actions">
              <button id="theme-toggle" class="icon-btn theme-toggle" type="button"></button>
              <div class="user-menu">
                <button type="button" class="user-btn" id="user-btn" aria-haspopup="true" aria-expanded="false">
                  <span class="avatar" aria-hidden="true">${esc(initialsOf(p.full_name))}</span>
                  <span class="user-meta"><span class="user-name">${esc(p.full_name)}</span><span class="role">${esc(roleLabel(p))}</span></span>
                  ${icon('chevronDown', 'user-caret')}
                </button>
                <div class="user-drop" id="user-drop" hidden>
                  <div class="ud-head"><strong>${esc(p.full_name)}</strong><span>${esc(p.email || '')}</span></div>
                  <button id="signout" class="ud-item" type="button">${icon('logout')}Sign out</button>
                </div>
              </div>
            </div>
          </header>
          <div class="content">
            <div id="page-head" class="page-head" hidden></div>
            <div id="due" class="due-wrap"></div>
            <nav id="adm-nav" class="adm-nav" hidden aria-label="Admin pages"></nav>
            <main id="view"></main>
          </div>
          ${footerHTML()}
        </div>
      </div>`;
    $('#signout').onclick = () => sb.auth.signOut();
    bindThemeToggle();
    startIdleWatch();
    $$('.tabs button[data-view]').forEach((b) => {
      b.onclick = async () => {
        setMenuOpen(false); window.scrollTo(0, 0);
        await showView(b.dataset.view);
        const h = $('#page-head:not([hidden]) h1') || $('#view h1, #view h2');
        if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
      };
    });
    $('#menu-toggle').onclick = (e) => { e.stopPropagation(); setMenuOpen(!$('.shell').classList.contains('nav-open')); };
    $('#sb-scrim').onclick = () => setMenuOpen(false);
    $('#sb-collapse').onclick = () => {
      const c = !$('.shell').classList.contains('sb-collapsed');
      $('.shell').classList.toggle('sb-collapsed', c);
      try { localStorage.setItem(SB_KEY, c ? 'collapsed' : 'open'); } catch (_) { /* private mode */ }
    };
    const ub = $('#user-btn'), ud = $('#user-drop');
    ub.onclick = (e) => { e.stopPropagation(); ud.hidden = !ud.hidden; ub.setAttribute('aria-expanded', !ud.hidden); };
    showView(state.view);
  }

  const initialsOf = (n) => String(n || '?').split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const footerHTML = () => `<footer class="site-foot">
      <div>${esc(ORG.replace(/\b([A-Z])([A-Z']+)/g, (m, a, b) => a + b.toLowerCase()))}${PORTAL_LABEL ? ` · ${esc(PORTAL_LABEL)}` : ''} · Employee Portal</div>
      <div>For official use only. Questions or problems? Ask your supervisor.</div>
    </footer>`;
  // Title and one line under it at the top of each page (admin pages have their own row of links instead)
  const PAGE_HEADS = {
    calendar: ['Calendar', 'Announcements, trainings, court dates and holidays'],
    info: ['Info', 'On-call investigator, court dates, bonds and forms'],
    timesheets: ['My Timesheets', 'Fill out, sign and submit your timesheet each pay period'],
    timeoff: ['Time Off', 'Request vacation or sick time and see your requests'],
    uniforms: ['Uniforms', 'Your uniform allowance and orders'],
    cases: ['Case Numbers', 'Reserve the next case number and search the log'],
    stats: ['Stats', 'Patrol stats by month'],
    offduty: ['Off-Duty Jobs', 'Open off-duty work and your requests'],
    adminhome: ['Dashboard', 'What needs your attention, who’s off, and where everything is'],
    review: ['Approvals', 'Timesheets, time off and uniform orders waiting on a decision'],
    payroll: ['Payroll', 'Print or export a pay period, past timesheets and time off'],
    team: ['People', 'Everyone’s role, shift and balances. Select a name to open their profile.'],
    uniadmin: ['Uniform Orders', 'Orders to place or receive, recent orders and allowances'],
    settings: ['Settings', 'Invites, special duties, backups and the audit log'],
    audit: ['Audit Log', 'Every change made in the portal, and who made it'],
    person: ['Employee Profile', 'Their details, balances and records'],
    tsfor: ['Timesheet', 'Filling out or fixing a timesheet for someone; they sign it']
  };
  function renderPageHead(v) {
    const ph = $('#page-head'); if (!ph) return;
    const h = PAGE_HEADS[v];
    ph.hidden = !h;
    if (!h) { ph.innerHTML = ''; return; }
    const title = v === 'timeoff' && hasComp(state.profile) ? 'Time Off & Comp' : h[0];
    const sub = v === 'timeoff' && hasComp(state.profile) ? 'Request time off, use or log comp time, and see your balance' : h[1];
    ph.innerHTML = `<h1>${esc(title)}</h1><p>${esc(sub)}</p>`;
  }
  const skeleton = () => `<div class="skel" aria-label="Loading"><div class="skel-card"><span></span><span></span><span class="short"></span></div>
    <div class="skel-card"><span></span><span class="short"></span></div></div>`;

  // Phone menu: the tab list drops down from the menu button; tap outside or Esc closes it
  // Phones and tablets: the sidebar slides in from the left
  function setMenuOpen(open) {
    const shell = $('.shell');
    if (!shell) return;
    const wasOpen = shell.classList.contains('nav-open');
    shell.classList.toggle('nav-open', open);
    $('#menu-toggle')?.setAttribute('aria-expanded', open);
    if (wasOpen && !open && $('.sidebar')?.contains(document.activeElement) && $('#menu-toggle')?.offsetParent) $('#menu-toggle').focus({ preventScroll: true });
  }
  const closeUserMenu = () => { const d = $('#user-drop'); if (d && !d.hidden) { d.hidden = true; $('#user-btn')?.setAttribute('aria-expanded', 'false'); } };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.sidebar') && !e.target.closest('#menu-toggle')) setMenuOpen(false);
    if (!e.target.closest('.user-menu')) closeUserMenu();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setMenuOpen(false); closeUserMenu(); } });

  // How many things are waiting on this manager (shown on Admin and Approvals)
  async function refreshAdminCount() {
    if (isShiftSupervisor() && !isManager() && $('.sup-count')) {   // a shift supervisor: their shift's requests waiting on them
      const { data, error } = await sb.from('time_off_requests').select('id, user_id, type, status').neq('user_id', me()).in('type', ['vacation', 'sick', 'comp']).eq('status', 'pending');
      if (!error) { const n = (data || []).filter((r) => shiftCanDecide(r)).length; $$('.sup-count').forEach((c) => { c.textContent = n; c.hidden = !n; }); showWaiting(n, 'timeoff'); }
      return;
    }
    if (!isManager() || !$('.tab-count')) return;
    const [ts, to] = await Promise.all([
      sb.from('timesheets').select('id', { count: 'exact', head: true }).eq('status', 'submitted'),
      canApproveTimeOff() ? sb.from('time_off_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending') : { count: 0 },
      on('uniforms') && canApproveTimeOff() ? sb.from('uniform_orders').select('id', { count: 'exact', head: true }).eq('status', 'pending') : { count: 0 }
    ]).then((r) => [r[0], { count: (r[1].count || 0) + (r[2].count || 0), error: r[1].error || r[2].error }]);
    if (ts.error || to.error) return;
    const n = (ts.count || 0) + (to.count || 0);
    $$('.tab-count').forEach((c) => { c.textContent = n; c.hidden = !n; });
    showWaiting(n, 'review');
  }
  // Approvers: what's waiting on them, on the menu button (phones) and at the top of the Calendar
  function showWaiting(n, view) {
    state.waiting = { n, view };
    const mc = $('#menu-toggle .menu-count');
    if (mc) { mc.textContent = n; mc.hidden = !n; $('#menu-toggle').setAttribute('aria-label', n ? `Open menu (${n} waiting for your approval)` : 'Open menu'); }
    const box = $('#due');
    $('.waiting-line', box || document)?.remove();
    if (!box || !n || state.view !== 'calendar') return;
    box.insertAdjacentHTML('afterbegin', `<div class="period-line waiting-line"><span>${icon('check')}<strong>${n} waiting for your approval</strong></span>
      <button class="btn small primary" type="button" id="waiting-go">Review</button></div>`);
    $('#waiting-go').onclick = () => { showView(view); window.scrollTo(0, 0); };
  }

  // Save any timesheet draft that's waiting when the page is hidden or closed
  document.addEventListener('visibilitychange', () => { if (document.hidden) state.flushDraft?.(); });

  // Banner until submitted: last pay period's timesheet, and the current one on its last day.
  // Only on the Calendar and My Timesheets, so the other pages stay clean.
  async function refreshDue() {
    const box = $('#due');
    if (!box) return;
    if (!['calendar', 'timesheets'].includes(state.view)) { box.innerHTML = ''; return; }
    const cur = currentPeriod(), prev = previousPeriod();
    const joined = state.profile.created_at ? isoDate(new Date(state.profile.created_at)) : '';
    const want = [];
    if (!state.profile.no_timesheet) {   // people who don't do timesheets here get no "due" banner
      if (prev !== cur && periodEnd(prev) >= joined) want.push(prev);
      if (periodEnd(cur) === isoDate(new Date())) want.push(cur);
    }
    const [{ data, error }, sign] = await Promise.all([
      want.length ? sb.from('timesheets').select('period_start, status').eq('user_id', me()).in('period_start', want) : { data: [] },
      sb.from('timesheets').select('period_start').eq('user_id', me()).eq('status', 'needs_signature')
    ]);
    if (error || !['calendar', 'timesheets'].includes(state.view)) return;   // moved to another page meanwhile
    const status = Object.fromEntries(data.map((t) => [t.period_start, t.status]));
    (sign.data || []).forEach((t) => { status[t.period_start] = 'needs_signature'; if (!want.includes(t.period_start)) want.push(t.period_start); });
    box.innerHTML = want.filter((p) => !['submitted', 'approved'].includes(status[p])).map((p) => `<div class="notice warn due"><span>
      ${status[p] === 'needs_signature' ? `A manager filled in your timesheet for <strong>${esc(periodLabel(p))}</strong>. Check it and sign it.`
        : status[p] === 'rejected' ? `Your timesheet for <strong>${esc(periodLabel(p))}</strong> was sent back and needs to be resubmitted.`
        : p === cur ? `Today is the last day of the pay period. Your timesheet for <strong>${esc(periodLabel(p))}</strong> is due.`
        : `Your timesheet for <strong>${esc(periodLabel(p))}</strong> hasn’t been submitted.`}</span>
      <button class="btn small primary" type="button" data-due="${p}">${status[p] === 'needs_signature' ? 'Check &amp; sign' : 'Fill it out'}</button></div>`).join('');
    if (!box.innerHTML && state.view === 'calendar' && !state.profile.no_timesheet) {
      const [mine, dr] = await Promise.all([
        sb.from('timesheets').select('status, signed_at').eq('user_id', me()).eq('period_start', cur).maybeSingle(),
        sb.from('timesheet_drafts').select('data').eq('period_start', cur).maybeSingle()
      ]);
      if (state.view !== 'calendar' || !box.isConnected) return;
      const end = periodEnd(cur), dueDay = `${fmtDay(end)} ${monthDay(end)}`;
      const t = mine.error ? null : mine.data;
      const filled = new Set(((dr.error ? null : dr.data?.data?.entries) || []).filter((x) => x.in && x.out).map((x) => x.date)).size;
      const [msg, btn] = t?.status === 'approved' ? ['approved', '']
        : t?.status === 'submitted' ? ['submitted, waiting for approval', 'View']
        : filled ? [`${filled} of ${PERIOD_DAYS} days filled in · due ${dueDay}`, 'Continue']
        : [`not started · due ${dueDay}`, 'Start'];
      box.innerHTML = `<div class="period-line"><span>${icon('clock')}Timesheet for this pay period, ${esc(periodLabel(cur))}: <strong>${esc(msg)}</strong></span>
        ${btn ? `<button class="btn small${btn === 'View' ? '' : ' primary'}" type="button" data-due="${cur}">${btn}</button>` : ''}</div>`;
    }
    $$('[data-due]', box).forEach((b) => { b.onclick = () => { state.tsPeriod = b.dataset.due; showView('timesheets'); }; });
    if (state.waiting) showWaiting(state.waiting.n, state.waiting.view);
  }

  // The row of admin links (Home · Approvals · Payroll · People · Uniforms · Settings)
  function renderAdminNav(v) {
    const nav = $('#adm-nav');
    if (!nav) return;
    nav.hidden = !v;
    if (!v) { nav.innerHTML = ''; return; }
    const here = v === 'person' || v === 'tsfor' ? 'team' : v === 'audit' ? 'settings' : v;
    const links = [['adminhome', 'Dashboard'], ['review', 'Approvals'], ['payroll', 'Payroll'], ['team', 'People'],
      ...(on('uniforms') ? [['uniadmin', 'Uniforms']] : []), ['settings', 'Settings']];
    nav.innerHTML = links.map(([k, l]) => `<button type="button" data-view="${k}" class="${k === here ? 'on' : ''}">${esc(l)}${k === 'review' ? ' <span class="count tab-count" hidden></span>' : ''}</button>`).join('');
    $$('button', nav).forEach((b) => { b.onclick = () => { showView(b.dataset.view); window.scrollTo(0, 0); }; });
  }

  async function showView(v) {
    state.flushDraft?.();
    state.view = v;
    refreshDue();
    const isAdmin = (state.adminViews || []).includes(v);
    const tab = $(`.tabs button[data-view="${v}"]`) ? v : v === 'person' || v === 'tsfor' ? 'team' : v === 'audit' ? 'settings' : isAdmin ? 'adminhome' : v;
    $$('.tabs button[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === tab));
    const activeBtn = $('.tabs button[data-view].active');
    const cur = $('.menu-current');
    if (cur) cur.textContent = (PAGE_HEADS[v] && v !== 'timeoff' ? PAGE_HEADS[v][0] : activeBtn?.dataset.label) || '';
    const grp = $('.tb-group');
    if (grp) grp.textContent = activeBtn?.closest('.nav-group')?.querySelector('.nav-label')?.textContent || '';
    renderAdminNav(isAdmin ? v : null);
    renderPageHead(v);
    refreshAdminCount();
    const el = $('#view');
    el.innerHTML = skeleton();
    try { await views[v](el); labelTables(el); }
    catch (err) {
      console.error(err);
      el.innerHTML = `<div class="card load-error"><h2>Couldn’t load ${esc(PAGE_HEADS[v]?.[0] || 'this page')}</h2>
        <p class="muted">${esc(friendlyError(err))}</p><button type="button" class="btn primary" id="load-retry">Try again</button></div>`;
      $('#load-retry').onclick = () => showView(v);
    }
  }

  /* ---------------- timesheets: entry ---------------- */
  function calcHours(inV, outV) {
    if (!inV || !outV) return 0;
    const [ih, im] = inV.split(':').map(Number);
    const [oh, om] = outV.split(':').map(Number);
    let mins = (oh * 60 + om) - (ih * 60 + im);
    if (mins <= 0) mins += 1440; // overnight shift (e.g. 18:00 → 06:00)
    return mins / 60;
  }

  // Times are kept in 15-minute steps: 00:00, 00:15 … 23:45
  const HALF_HOURS = [...Array(96)].map((_, i) => {
    const h = Math.floor(i / 4), m = String((i % 4) * 15).padStart(2, '0');
    const v = `${String(h).padStart(2, '0')}:${m}`;
    return [v, v === '00:00' ? '12a midnight' : v === '12:00' ? '12p noon' : clock(v)];
  });
  const isHalfHourTime = (v) => /^([01]\d|2[0-3]):(00|15|30|45)$/.test(v);
  const isHalfStep = (n) => Math.abs(n * 4 - Math.round(n * 4)) < 1e-9;   // quarter hours
  // Usual hours: the person's normal shift, offered at the top of the Time in / Time out lists
  const USUAL_PRESETS = [['07:00', '19:00'], ['19:00', '07:00'], ['13:00', '01:00'], ['08:00', '16:00'], ['08:00', '18:00'], ['07:00', '17:00']];
  const shiftText = (i, o) => `${clock(i)}–${clock(o)}`;
  // The person whose timesheet is open (a manager can fill one out for someone else)
  let tsPerson = null;
  const usualOf = () => tsPerson || state.profile;
  const hasUsual = () => !!(usualOf()?.usual_in && usualOf()?.usual_out);
  function usualOption(cls) {
    if (!hasUsual()) return '';
    const p = usualOf();
    return cls === 't-in'
      ? `<option value="usual">★ ${esc(shiftText(p.usual_in, p.usual_out))} (usual)</option>`
      : `<option value="usual">★ ${esc(clock(p.usual_out))} (usual)</option>`;
  }
  // The list starts at the hour the shift usually starts or ends (6a if there's no usual shift), so the
  // likely times are on top and the list wraps around midnight from there
  function timeSelect(cls, value, label, usual = false) {
    const extra = value && !isHalfHourTime(value) ? `<option value="${esc(value)}" selected>${esc(value)} (fix)</option>` : '';
    const u = hasUsual() ? usualOf() : null;
    const from = Number(((cls === 't-out' || cls === 'u-out') ? u?.usual_out : u?.usual_in)?.slice(0, 2) ?? 6) * 4;
    const list = [...HALF_HOURS.slice(from), ...HALF_HOURS.slice(0, from)];
    return `<select class="${cls}" aria-label="${label}"><option value=""></option>${usual ? usualOption(cls) : ''}${extra}${list.map(([v, l]) =>
      `<option value="${v}" ${v === value ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  }
  // A preset list (plus Custom…) for choosing someone's usual hours
  function usualPicker(inV, outV) {
    const cur = inV && outV ? `${inV}-${outV}` : '';
    const isPreset = USUAL_PRESETS.some(([a, b]) => `${a}-${b}` === cur);
    return `<span class="usual-picker">
      <select class="usual-preset" aria-label="Usual hours">
        <option value="">None</option>
        ${USUAL_PRESETS.map(([a, b]) => `<option value="${a}-${b}" ${cur === `${a}-${b}` ? 'selected' : ''}>${esc(shiftText(a, b))}</option>`).join('')}
        <option value="custom" ${cur && !isPreset ? 'selected' : ''}>${cur && !isPreset ? esc(shiftText(inV, outV)) + ' (custom)' : 'Custom…'}</option>
      </select>
      <span class="usual-custom" ${cur && !isPreset ? '' : 'hidden'}>
        ${timeSelect('u-in', cur && !isPreset ? inV : '', 'Usual time in')}<span>to</span>${timeSelect('u-out', cur && !isPreset ? outV : '', 'Usual time out')}
      </span>
    </span>`;
  }
  function bindUsualPicker(root, onChange) {
    const sel = $('.usual-preset', root), custom = $('.usual-custom', root);
    sel.addEventListener('change', () => { custom.hidden = sel.value !== 'custom'; if (sel.value !== 'custom') onChange?.(); });
    $$('.usual-custom select', root).forEach((x) => x.addEventListener('change', () => onChange?.()));
  }
  function readUsualPicker(root) {
    const v = $('.usual-preset', root).value;
    if (!v) return { usual_in: null, usual_out: null };
    if (v !== 'custom') { const [a, b] = v.split('-'); return { usual_in: a, usual_out: b }; }
    const a = $('.u-in', root).value, b = $('.u-out', root).value;
    if (!a || !b) return null;   // custom, not finished yet
    if (a === b) throw new Error('Usual time in and time out can’t be the same.');
    return { usual_in: a, usual_out: b };
  }

  // One row per block of time. A day can have several blocks (e.g. regular shift + Traffic OT).
  let segDuties = [];   // special duties this person can mark a block with
  let leavePrev = null; // time-off block totals at the last recalc, so the Vacation/Sick/Holiday lines move with them
  // Time off taken on a day: a block marked with one of these goes on that line at the bottom instead of Hours Worked
  // (a floating holiday goes on the Holiday line). The select's value is 'leave:vacation' etc.
  const LEAVE_TYPES = [['vacation', 'Vacation', 'vacation_hours'], ['sick', 'Sick', 'sick_hours'], ['floating', 'Floating holiday', 'holiday_hours']];
  const leaveName = (k) => (LEAVE_TYPES.find(([x]) => x === k) || [k, 'Time off'])[1];
  const entryType = (e) => (e.leave ? `leave:${e.leave}` : e.duty_id || '');   // drafts keep 'leave:…' in duty_id
  function typeSelect(value) {
    const isLeave = value.startsWith('leave:');
    const known = isLeave || segDuties.some((d) => d.id === value);
    const extra = value && !known ? `<option value="${esc(value)}" selected>${esc(state.duties.find((d) => d.id === value)?.name || 'Special')}</option>` : '';
    return `<select class="t-type" aria-label="Type of time"><option value="">Regular</option>${extra}${segDuties.map((d) =>
      `<option value="${d.id}" ${d.id === value ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}
      <optgroup label="Time off">${LEAVE_TYPES.map(([k, l]) => `<option value="leave:${k}" ${value === `leave:${k}` ? 'selected' : ''}>${esc(l)}</option>`).join('')}</optgroup></select>`;
  }
  const monthDay = (iso) => { const d = parseDate(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };
  function segRow(iso, e = {}, first = true) {
    return `<tr class="seg ${first ? 'seg-first' : 'seg-extra'}" data-date="${iso}" data-label="${esc(fmtShort(iso))}">
      <td class="day">${first
        ? `<span class="d-date"><span class="d-wd">${esc(fmtDay(iso))}</span> <strong>${esc(monthDay(iso))}</strong></span><button type="button" class="add-seg" title="Add another block of time on this day" aria-label="Add time on ${esc(fmtShort(iso))}">+</button>`
        : `<button type="button" class="add-seg" title="Add another block of time on this day" aria-label="Add more time on ${esc(fmtShort(iso))}">+</button><button type="button" class="del-seg" title="Remove this block of time" aria-label="Remove this time">✕</button>`}</td>
      <td>${timeSelect('t-in', e.in || '', 'Time in', true)}</td>
      <td>${timeSelect('t-out', e.out || '', 'Time out', true)}</td>
      <td class="num t-hours"></td>
      <td class="note-cell"><button type="button" class="note-btn" title="Add a note" aria-label="Add a note for ${esc(fmtShort(iso))}">✎</button></td>
      <td class="expl-cell"><div class="expl-wrap">${typeSelect(entryType(e))}<input class="t-expl" value="${esc(e.explanation || '')}" placeholder="Explanation (OT, absence…)" aria-label="Explanation"></div></td>
    </tr>`;
  }
  function buildRows(start, entries = []) {
    leavePrev = null;   // recalc picks up the time-off lines as loaded before adjusting them
    $('#ts-rows').innerHTML = periodDays(start).map((iso) => {
      const segs = entries.filter((x) => x.date === iso);
      return (segs.length ? segs : [{}]).map((e, i) => segRow(iso, e, i === 0)).join('');
    }).join('');
  }
  function segMinutes(i, o) {
    const [ih, im] = i.split(':').map(Number), [oh, om] = o.split(':').map(Number);
    const s = ih * 60 + im; let e = oh * 60 + om; if (e <= s) e += 1440;
    return [s, e];
  }

  function readExtras() {
    return Object.fromEntries(EXTRA_HOURS.map(([k]) => [k, round2(num($(`#x-${k}`).value))]));
  }

  function readDuties() {
    return $$('.duty-input').map((i) => ({ duty_id: i.dataset.duty, hours: round2(num(i.value)) }));
  }

  function recalc() {
    let worked = 0;
    const fromTimes = {};   // duty id -> hours from blocks marked with it
    const leaveSum = Object.fromEntries(LEAVE_TYPES.map(([, , k]) => [k, 0]));   // line -> hours from time-off blocks
    $$('#ts-rows tr').forEach((tr) => {
      const h = calcHours($('.t-in', tr).value, $('.t-out', tr).value);
      const type = $('.t-type', tr)?.value || '';
      const leave = type.startsWith('leave:') ? LEAVE_TYPES.find(([k]) => `leave:${k}` === type) : null;
      $('.t-hours', tr).textContent = h ? hrs(h) : '';
      tr.classList.toggle('is-duty', !!type && !leave);
      tr.classList.toggle('is-leave', !!leave);
      tr.classList.toggle('has-time', !!h || tr.classList.contains('seg-extra'));
      // on a phone the note box stays tucked away until it's needed
      if (type || $('.t-expl', tr).value) tr.classList.add('note-open');
      if (leave) leaveSum[leave[2]] += round2(h);
      else if (type) fromTimes[type] = (fromTimes[type] || 0) + round2(h);
      else worked += round2(h);
    });
    // Vacation / Sick / Holiday lines follow the time-off blocks but stay editable (cash-outs, paid holidays):
    // when the blocks change, the line changes by the same amount
    if (leavePrev) {
      for (const [k, v] of Object.entries(leaveSum)) {
        const diff = round2(v - leavePrev[k]);
        if (!diff) continue;
        const i = $(`#x-${k}`), nv = Math.max(0, round2(num(i.value) + diff));
        i.value = nv ? hrs(nv) : '';
      }
    }
    leavePrev = leaveSum;
    // A duty line with time blocks is filled in from those blocks
    $$('.duty-input').forEach((i) => {
      const auto = Object.prototype.hasOwnProperty.call(fromTimes, i.dataset.duty);
      if (auto) i.value = fromTimes[i.dataset.duty] || '';
      i.readOnly = auto;
      i.closest('tr').classList.toggle('from-times', auto);
    });
    const x = readExtras();
    // lines that aren't paid (e.g. Comp Time Earned) print but don't count toward hours to be paid
    const special = readDuties().filter((d) => $(`#d-${d.duty_id}`)?.dataset.paid !== 'false').reduce((a, d) => a + d.hours, 0);
    $$('.duty-input').forEach((i) => i.closest('tr').classList.toggle('has-hours', num(i.value) > 0));
    // A paid-hours cap (e.g. 80): regular + holiday/vacation/sick over it becomes Comp Time Earned
    const base = worked + Object.values(x).reduce((a, b) => a + b, 0);
    const cap = Number((tsPerson || state.profile)?.hours_cap) || 0;
    const over = cap && base > cap ? round2(base - cap) : 0;
    const paid = base - over + special;
    $('#ts-total').textContent = hrs(worked);
    $('#ts-paid').textContent = hrs(paid);
    if ($('#ts-bar-paid')) $('#ts-bar-paid').textContent = hrs(paid);
    LEAVE_TYPES.forEach(([k, l, line]) => {
      const n = $(`#ln-${line}`); if (!n) return;
      n.hidden = !leaveSum[line];
      n.textContent = leaveSum[line] ? `${hrs(leaveSum[line])} from your ${l} time blocks above. ` : '';
    });
    if ($('#ts-cap-row')) { $('#ts-cap-row').hidden = !over; $('#ts-cap').textContent = hrs(over); }
    const warn = $('#ts-warn');
    if (x.sick_hours > 0 && worked + x.holiday_hours + x.sick_hours > 80) {
      warn.textContent = `Heads up: worked + holiday + sick comes to ${hrs(worked + x.holiday_hours + x.sick_hours)} hours. Sick leave stops once you reach 80 hours (including holiday hours).`;
      warn.classList.remove('hidden');
    } else warn.classList.add('hidden');
  }

  // Review, then sign: the whole period as it'll be sent (every day, blanks called out, the totals),
  // and the signature, typed name and agreement right under it. Resolves { signature, name } or null.
  function signTimesheet({ period, entries, worked, extras, duty_hours, paid, replacing }) {
    return new Promise((resolve) => {
      const days = periodDays(period), byDay = {};
      entries.forEach((e) => { if (e.in) (byDay[e.date] ||= []).push(e); });
      const blank = days.filter((d) => !byDay[d]);
      const kindOf = (x) => x.leave ? leaveName(x.leave) : x.duty_id ? (state.duties.find((d) => d.id === x.duty_id)?.name || 'Special') : '';
      const dayCell = (iso) => {
        const b = byDay[iso] || [];
        const kinds = [...new Set(b.map(kindOf).filter(Boolean))];
        return `<li class="rv-day${b.length ? '' : ' is-blank'}"><span class="rv-wd">${esc(fmtDay(iso))}</span><span class="rv-d">${esc(monthDay(iso))}</span>
          <span class="rv-h">${b.length ? hrs(b.reduce((a, x) => a + x.hours, 0)) : 'none'}</span>${kinds.length ? `<span class="rv-k">${esc(kinds.join(', '))}</span>` : ''}</li>`;
      };
      const line = (l, v, strong) => `<tr${strong ? ' class="total"' : ''}><th>${esc(l)}</th><td class="num">${hrs(v)}</td></tr>`;
      const duties = duty_hours.filter((d) => d.hours > 0).map((d) => line(state.duties.find((x) => x.id === d.duty_id)?.label || 'Special duty', d.hours)).join('');
      const blankList = blank.map((d) => `${fmtDay(d)} ${monthDay(d)}`);
      openModal(`<h2>Review and sign</h2>
        <p class="rv-period">Pay period ${esc(periodLabel(period))}${replacing ? '. This replaces the timesheet you already sent.' : ''}</p>
        <div class="rv-days" aria-label="Hours by day">${[0, 1].map((w) => `<ol class="rv-week">${days.slice(w * 7, w * 7 + 7).map(dayCell).join('')}</ol>`).join('')}</div>
        ${blank.length ? `<p class="notice warn rv-blank"><strong>${blank.length} day${blank.length === 1 ? ' has' : 's have'} no time${blank.length <= 6 ? `: ${esc(blankList.join(', '))}` : ''}.</strong>
          If you worked or took leave on any of ${blank.length === 1 ? 'it' : 'them'}, go back and add it.</p>` : ''}
        <div class="table-wrap"><table class="grid review-sum"><tbody>
          ${line('Hours worked', round2(worked))}
          ${EXTRA_HOURS.filter(([k]) => extras[k] > 0).map(([k, l]) => line(l.replace(/^Total /, ''), extras[k])).join('')}
          ${duties}
          ${line('To be paid', paid, true)}
        </tbody></table></div>
        <form id="sign-form" novalidate>
          <fieldset class="sign">
            <legend>Sign</legend>
            <div class="sig-box" id="sig-box">
              <canvas id="sig" aria-label="Signature box: sign with your mouse or finger"></canvas>
              <span class="sig-line" aria-hidden="true"><span>×</span>Sign here</span>
              <button type="button" class="btn small" id="sig-clear">Clear</button>
            </div>
            <label>Type your full name<input id="ts-name" autocomplete="name"></label>
            <button type="button" class="btn-link sig-typed" id="sig-typed">Can’t draw? Sign with your typed name</button>
            <label class="check" id="ts-agree-label"><input type="checkbox" id="ts-agree">
              <span>I agree the time reported is accurate and true, and that my electronic signature is the legal equivalent of my handwritten signature.</span></label>
          </fieldset>
          <div class="row confirm-actions"><button type="submit" class="btn primary" id="sign-ok">Sign &amp; submit</button><button type="button" class="btn" id="sign-back">Go back and check</button></div>
        </form>`);
      modalOnClose = () => resolve(null);
      const pad = createSignaturePad($('#sig')), box = $('#sig-box');
      const signed = (on) => { box.classList.toggle('signed', on); if (on) { box.classList.remove('has-error'); $('#sig-box + .field-error')?.remove(); } };
      $('#sig').addEventListener('pointerdown', () => signed(true));
      $('#sig-clear').onclick = () => { pad.clear(); signed(false); };
      $('#sig-typed').onclick = () => {
        const n = $('#ts-name').value.trim();
        if (!n) return showFieldError($('#ts-name'), 'Type your full name first.');
        pad.typeName(n); signed(true);
      };
      $('#sign-form').addEventListener('input', (e) => {
        const host = e.target.closest('.has-error'); if (!host) return;
        host.classList.remove('has-error'); host.nextElementSibling?.classList.contains('field-error') && host.nextElementSibling.remove();
      });
      $('#sign-back').onclick = closeModal;
      $('#sign-form').onsubmit = (e) => {
        e.preventDefault();
        if (pad.isEmpty()) return showFieldError(box, 'Sign in the box, or type your name and use “Sign with your typed name”.');
        const name = $('#ts-name').value.trim();
        if (!name) return showFieldError($('#ts-name'), 'Type your full name under your signature.');
        if (!$('#ts-agree').checked) return showFieldError($('#ts-agree-label'), 'Check the box agreeing the time is accurate.');
        const out = { signature: pad.toDataURL(), name };
        modalOnClose = null; closeModal(); resolve(out);
      };
    });
  }

  const TS_RECENT = 4;   // how many past timesheets to list before "Show all"
  // A manager filling out or fixing someone else's timesheet (from their profile)
  views.tsfor = async (el) => {
    await loadPeople();
    return views.timesheets(el, state.tsFor);
  };
  views.timesheets = async (el, forId) => {
    // forId: a manager doing someone else's timesheet. It's saved for them to check and sign.
    const other = !!forId && forId !== me() && isManager() ? state.people[forId] : null;
    if (forId && !other) throw new Error('That person wasn’t found.');
    const uid = other ? other.id : me();
    tsPerson = other;
    const first = other ? (other.full_name || 'them').split(' ')[0] : '';
    const [{ data: mine, error }, , assigned, dr] = await Promise.all([
      sb.from('timesheets').select('*').eq('user_id', uid).order('period_start', { ascending: false }),
      loadDuties(),
      loadAssignments(uid),
      other ? { data: [] } : sb.from('timesheet_drafts').select('period_start, data, updated_at')
    ]);
    if (error) throw error;
    const myIds = new Set(assigned.map((a) => a.duty_id));
    const myDuties = state.duties.filter((d) => d.active && (d.everyone || myIds.has(d.id)));
    // Paid holidays on the calendar (for pre-filling Holiday Hours)
    const opts = periodOptions(mine.map((t) => t.period_start));
    const hol = await sb.from('events').select('title, starts_at, holiday_hours').eq('kind', 'holiday')
      .gte('starts_at', new Date(`${opts[opts.length - 1]}T00:00`).toISOString())
      .lt('starts_at', new Date(`${periodEnd(opts[0])}T23:59`).toISOString());
    const holidays = (hol.error ? [] : hol.data).map((h) => ({ ...h, date: isoDate(new Date(h.starts_at)), hours: Number(h.holiday_hours ?? 8) }));
    const holidaysIn = (p) => { const days = new Set(periodDays(p)); return holidays.filter((h) => days.has(h.date)); };
    segDuties = myDuties;

    el.innerHTML = `
      ${other ? `<button class="btn-link" type="button" id="ts-back">← ${esc(other.full_name || 'Back')}</button>` : ''}
      <section class="card">
        <div class="card-head"><h2>${other ? `Timesheet for ${esc(other.full_name)}` : 'Submit a timesheet'}</h2>
          ${other ? '' : '<button type="button" class="btn-link" id="ts-help">How timesheets work</button>'}</div>
        ${other ? `<p class="notice">You’re filling this out for ${esc(other.full_name)}. When you save it, it goes to them to check and sign, then it comes back for approval like any other timesheet.</p>` : ''}
        <form id="ts-form" autocomplete="off" novalidate>
          <div class="row">
            <label>Pay period${periodSelect('ts-period', state.tsPeriod || currentPeriod(), mine.map((t) => t.period_start))}</label>
          </div>
          <div id="ts-status" class="notice hidden"></div>
          <div class="usual-bar" id="ts-usual" ${other ? 'hidden' : ''}><span class="usual-label">My usual hours</span>${usualPicker(state.profile.usual_in, state.profile.usual_out)}
            <span class="hint" id="ts-usual-hint">${hasUsual() ? 'Use <strong>Fill my usual shift</strong> below, or pick <strong>★</strong> at the top of any Time in list.' : 'Set your usual hours to fill in your shift with one tap.'}</span></div>
          <div id="ts-draft-note" class="notice hidden"></div>
          <div id="ts-holiday" class="notice holiday-note hidden"></div>
          <div class="ts-tools">
            <button type="button" class="btn small" id="ts-fill">${icon('clock')}${other ? 'Fill in a shift…' : 'Fill my usual shift…'}</button>
            <p class="hint ts-help">Took a day off? Enter the hours and pick <strong>Vacation</strong>, <strong>Sick</strong> or <strong>Floating holiday</strong> as the type. Tap <strong>+</strong> by a date to add another block of time${segDuties.length ? ' (e.g. Traffic OT)' : ''}. Overnight shifts work automatically.</p>
          </div>
          <div class="ts-days"><div class="ts-cols" aria-hidden="true"><span>Day</span><span>In</span><span>Out</span><span>Hrs</span><span></span></div>
          <div class="table-wrap"><table class="grid entry">
            <thead><tr><th>Date</th><th>Time in</th><th>Time out</th><th class="num">Hours</th><th>Explanation of overtime or absences</th></tr></thead>
            <tbody id="ts-rows"></tbody>
          </table></div></div>

          <div class="table-wrap"><table class="grid extras">
            <tbody>
              <tr class="total"><th>Total Hours Worked</th><td class="num" id="ts-total">0</td><td class="hint"></td></tr>
              ${EXTRA_HOURS.map(([k, label, hint]) => `<tr>
                <th><label for="x-${k}">${esc(label)}</label></th>
                <td><input type="number" id="x-${k}" min="0" step="0.25" placeholder="0" inputmode="decimal"></td>
                <td class="hint"><span class="leave-note" id="ln-${k}" hidden></span>${esc(hint)}</td></tr>`).join('')}
              ${myDuties.map((d) => `<tr class="duty-row${d.paid === false ? ' unpaid' : ''}">
                <th><label for="d-${d.id}">${esc(d.label)}</label></th>
                <td><input type="number" id="d-${d.id}" class="duty-input" data-duty="${d.id}" data-paid="${d.paid === false ? 'false' : 'true'}" min="0" step="0.25" placeholder="0" inputmode="decimal"></td>
                <td class="hint">${esc(d.note)}${d.paid === false && !/not added/i.test(d.note || '') ? ' <em>Not added to Hours To Be Paid.</em>' : ''}<span class="auto-note">Filled in from your ${esc(d.name)} blocks above.</span></td></tr>`).join('')}
              ${Number((other || state.profile).hours_cap) ? `<tr class="total" id="ts-cap-row" hidden><th>Comp Time Earned (over ${hrs((other || state.profile).hours_cap)} hours)</th><td class="num" id="ts-cap">0</td>
                <td class="hint">Hours over the ${hrs((other || state.profile).hours_cap)}-hour cap. Not paid; kept by HR as comp time. Special duties are still paid.</td></tr>` : ''}
              <tr class="total"><th>Total Hours To Be Paid</th><td class="num" id="ts-paid">0</td><td></td></tr>
            </tbody>
          </table></div>
          <div id="ts-warn" class="notice warn hidden"></div>

          ${other ? `<label>What did you fill in or change? (${esc(first)} will see this)<textarea id="ts-prep-note" rows="2" maxlength="500" placeholder="e.g. Turned in a paper timesheet / Out time on 10/4 was 17:00"></textarea></label>` : ''}
          <div class="ts-bar">
            <div class="ts-bar-sum"><span class="ts-bar-n" id="ts-bar-paid">0</span><span class="ts-bar-l">hrs to be paid</span><span class="hint" id="ts-draft" aria-live="polite"></span></div>
            <button class="btn primary" type="submit" id="ts-submit">${other ? `Save for ${esc(first)} to sign` : 'Review &amp; sign'}</button>
          </div>
        </form>
      </section>
      ${other ? '' : `<section class="card"><h2>My timesheets <span class="count muted-count">${mine.length}</span></h2>
        <div id="ts-list">${timesheetTable(mine.slice(0, TS_RECENT), false)}</div>
        ${mine.length > TS_RECENT ? `<button class="btn small" type="button" id="ts-all">Show all ${mine.length}</button>` : ''}
      </section>`}`;
    $('#ts-back')?.addEventListener('click', () => openProfile(other.id));
    $('#ts-help')?.addEventListener('click', () => {
      openModal(`<h2>How timesheets work</h2>
        <div class="help">
          <h3>Each pay period</h3>
          <p>A pay period is ${PERIOD_DAYS} days. Fill in your timesheet as you go; it saves a draft as you type, so you can stop and come back on any device.</p>
          <h3>Filling it in</h3>
          <ul>
            <li>Pick a time in and time out for each day you worked. Times go in 15-minute steps, and overnight shifts work on their own.</li>
            <li><strong>Fill my usual shift</strong> puts your usual hours on the days you pick. Set your usual hours at the top of the form.</li>
            <li>Tap <strong>+</strong> by a date to add a second block of time that day${segDuties.length ? ', for example Traffic OT' : ''}.</li>
            <li>Took a day off? Enter the hours and pick <strong>Vacation</strong>, <strong>Sick</strong> or <strong>Floating holiday</strong> as the type. They go on that line at the bottom.</li>
            ${segDuties.length ? '<li><strong>Special duties</strong> (like K9 or Traffic OT) have their own lines at the bottom. Mark a block of time with the duty and the line fills in, or type the hours on the line.</li>' : ''}
          </ul>
          <h3>Signing</h3>
          <p><strong>Review &amp; sign</strong> shows every day of the period, points out days with no time, and adds up the totals. Check it, then sign in the box (or type your name and use <strong>Sign with your typed name</strong>) and agree.</p>
          <h3>After you send it</h3>
          <ul>
            <li>It waits for approval. Until it’s approved you can <strong>Edit and re-sign</strong>; that replaces what you sent.</li>
            <li>If it’s sent back, you’ll see why at the top of the form. Fix it and sign again.</li>
            <li>Once it’s approved, it’s locked.</li>
          </ul>
          <p class="hint">Something not covered here? Ask your supervisor.</p>
        </div>`);
    });

    bindTimesheetButtons(el, mine);
    state.tsPeriod = null;   // a banner's "Fill it out" picks the period once
    $('#ts-all')?.addEventListener('click', (e) => {
      $('#ts-list').innerHTML = timesheetTable(mine, false);
      labelTables($('#ts-list'));
      bindTimesheetButtons($('#ts-list'), mine);
      e.target.remove();
    });
    $('#ts-form').addEventListener('input', (e) => {
      const host = e.target.closest('.has-error');
      if (!host) return;
      host.classList.remove('has-error');
      (host.tagName === 'TR' ? host.nextElementSibling?.classList.contains('field-error-row') && host.nextElementSibling : host.nextElementSibling?.classList.contains('field-error') && host.nextElementSibling)?.remove();
    });
    // Fill a shift on several days at once: the usual shift, or the times from a day already filled in
    $('#ts-fill').addEventListener('click', () => {
      const firstRows = $$('#ts-rows tr.seg-first');
      const filled = firstRows.filter((tr) => $('.t-in', tr).value && $('.t-out', tr).value);
      const last = filled[filled.length - 1];
      const choices = [];
      if (hasUsual()) choices.push(['usual', `${other ? 'Their' : 'My'} usual shift, ${shiftText(usualOf().usual_in, usualOf().usual_out)}`, usualOf().usual_in, usualOf().usual_out]);
      if (last) {
        const li = $('.t-in', last).value, lo = $('.t-out', last).value;
        if (!choices.some((c) => c[2] === li && c[3] === lo)) choices.push(['last', `Same as ${last.dataset.label}, ${shiftText(li, lo)}`, li, lo]);
      }
      if (!choices.length) {
        openModal(`<h2>Fill in a shift</h2><p>Set ${other ? 'their' : 'your'} usual hours at the top of the form first, or fill in one day; then you can copy it to other days here.</p>
          <div class="row confirm-actions"><button type="button" class="btn primary" id="fill-ok">OK</button></div>`);
        $('#fill-ok').onclick = closeModal;
        return;
      }
      const days = firstRows.map((tr) => ({ iso: tr.dataset.date, label: tr.dataset.label, has: !!($('.t-in', tr).value || $('.t-out', tr).value) }));
      const wk = (i) => days.slice(i * 7, i * 7 + 7);
      openModal(`<h2>Fill in a shift</h2>
        <fieldset class="fill-shift"><legend>Shift</legend>${choices.map(([k, l], i) => `<label class="check"><input type="radio" name="fill-which" value="${k}" ${i ? '' : 'checked'}><span>${esc(l)}</span></label>`).join('')}</fieldset>
        <p class="hint">Tap the days you worked it. Days that already have times are left alone.</p>
        ${[0, 1].map((w) => wk(w).length ? `<div class="fill-week">${wk(w).map((d) => `<label class="fill-day${d.has ? ' is-filled' : ''}"><input type="checkbox" value="${d.iso}" ${d.has ? 'disabled' : ''}>
          <span class="fd-wd">${esc(fmtDay(d.iso))}</span><span class="fd-d">${esc(monthDay(d.iso))}</span>${d.has ? '<span class="fd-x">filled</span>' : ''}</label>`).join('')}</div>` : '').join('')}
        <div class="row confirm-actions"><button type="button" class="btn primary" id="fill-ok" disabled>Fill 0 days</button><button type="button" class="btn" id="fill-no">Cancel</button></div>`);
      const okBtn = $('#fill-ok');
      const count = () => { const n = $$('.fill-day input:checked').length; okBtn.disabled = !n; okBtn.textContent = `Fill ${n} day${n === 1 ? '' : 's'}`; };
      $$('.fill-day input').forEach((c) => c.addEventListener('change', count));
      $('#fill-no').onclick = closeModal;
      okBtn.onclick = () => {
        const which = $('input[name="fill-which"]:checked').value;
        const [, , fi, fo] = choices.find((c) => c[0] === which);
        $$('.fill-day input:checked').map((c) => c.value).forEach((iso) => {
          const tr = $(`#ts-rows tr.seg-first[data-date="${iso}"]`);
          if (!tr || $('.t-in', tr).value || $('.t-out', tr).value) return;
          $('.t-in', tr).value = fi; $('.t-out', tr).value = fo;
          tr.classList.remove('has-error');
        });
        closeModal();
        recalc(); queueDraft();
      };
    });
    // ★ usual: fill in the person's usual shift (both times from Time in; just the end from Time out)
    const applyUsual = (e) => {
      const sel = e.target;
      if (sel.value !== 'usual' || !hasUsual()) return;
      const tr = sel.closest('tr');
      if (sel.classList.contains('t-in')) {
        $('.t-in', tr).value = usualOf().usual_in;
        $('.t-out', tr).value = usualOf().usual_out;
      } else {
        sel.value = usualOf().usual_out;
      }
    };
    $('#ts-rows').addEventListener('input', applyUsual);
    $('#ts-rows').addEventListener('change', applyUsual);
    const isTimeField = (t) => !t.closest('#ts-usual') && t.id !== 'ts-period' && t.id !== 'ts-prep-note';
    $('#ts-form').addEventListener('input', (e) => { if (isTimeField(e.target)) { recalc(); queueDraft(); } });
    $('#ts-form').addEventListener('change', (e) => { if (isTimeField(e.target)) queueDraft(); });
    bindUsualPicker($('#ts-usual'), async () => {
      try {
        const u = readUsualPicker($('#ts-usual'));
        if (!u) return;
        const { error } = await sb.from('profiles').update(u).eq('id', me());
        if (error) throw error;
        Object.assign(state.profile, u);
        // refresh the ★ choice at the top of every time list
        $$('#ts-rows select.t-in, #ts-rows select.t-out').forEach((x) => {
          $('option[value="usual"]', x)?.remove();
          if (hasUsual()) x.options[0].insertAdjacentHTML('afterend', usualOption(x.classList.contains('t-in') ? 't-in' : 't-out'));
        });
        $('#ts-usual-hint').innerHTML = hasUsual() ? 'Saved. Pick <strong>★</strong> at the top of a day’s Time in list to fill in your usual shift.' : 'Usual hours cleared.';
      } catch (err) { toast(err.message || String(err), true); }
    });
    $('#ts-rows').addEventListener('click', (e) => {
      const add = e.target.closest('.add-seg'), del = e.target.closest('.del-seg'), note = e.target.closest('.note-btn');
      if (note) {
        const tr = note.closest('tr');
        tr.classList.add('note-open');
        $('.t-expl', tr).focus();
      } else if (add) {
        const iso = add.closest('tr').dataset.date;
        const rowsOfDay = $$(`#ts-rows tr[data-date="${iso}"]`);
        const prev = rowsOfDay[rowsOfDay.length - 1];
        prev.insertAdjacentHTML('afterend', segRow(iso, { in: $('.t-out', prev).value || '' }, false));
        prev.nextElementSibling.querySelector('.t-out').focus();
        recalc();
        queueDraft();
      } else if (del) {
        del.closest('tr').remove();
        recalc();
        queueDraft();
      }
    });

    const periodInput = $('#ts-period');
    let existing = null;

    // Drafts: the form is saved as you type (not the signature), so nothing is lost if you're
    // signed out, close the page or switch devices. Deleted once the timesheet is submitted.
    const drafts = {};
    if (!dr.error) dr.data.forEach((r) => { drafts[r.period_start] = r; });   // no drafts table yet: carry on without
    let draftTimer = null, draftPeriod = null, draftSaving = Promise.resolve();
    const readDraft = () => ({
      entries: $$('#ts-rows tr').map((tr) => ({
        date: tr.dataset.date, in: $('.t-in', tr).value, out: $('.t-out', tr).value,
        explanation: $('.t-expl', tr).value, duty_id: $('.t-type', tr)?.value || ''
      })).filter((x) => x.in || x.out || x.explanation.trim() || x.duty_id),
      extras: Object.fromEntries(EXTRA_HOURS.map(([k]) => [k, $(`#x-${k}`).value])),
      duties: Object.fromEntries($$('.duty-input').map((i) => [i.dataset.duty, i.value]))
    });
    const draftState = (t) => { const x = $('#ts-draft'); if (x) x.textContent = t; };
    function queueDraft() {
      if (other) return;   // no drafts for someone else's timesheet
      draftPeriod = periodInput.value;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(flushDraft, 1200);
      draftState('Saving draft…');
    }
    function flushDraft() {
      clearTimeout(draftTimer);
      const p = draftPeriod;
      if (!p || !$('#ts-form')) return;
      draftPeriod = null;
      const data = readDraft();
      if (other) return;
      draftSaving = (async () => {
        const { data: row, error: err } = await sb.from('timesheet_drafts')
          .upsert({ user_id: me(), period_start: p, data }).select('period_start, data, updated_at').single();
        if (err) { draftState(''); return; }   // a draft is a convenience: never get in the way of the form
        drafts[p] = row;
        if (periodInput.value === p) draftState(`Draft saved ${fmtTime(row.updated_at)}`);
      })();
    }
    async function discardDraft(p) {
      if (other) return;
      clearTimeout(draftTimer);
      if (draftPeriod === p) draftPeriod = null;
      await draftSaving;
      delete drafts[p];
      await sb.from('timesheet_drafts').delete().eq('user_id', me()).eq('period_start', p);
    }
    state.flushDraft = flushDraft;

    const loadPeriod = () => {
      const p = periodInput.value;
      existing = mine.find((t) => t.period_start === p) || null;
      const note = $('#ts-status'), btn = $('#ts-submit'), form = $('#ts-form');
      let done = false;   // sent or locked: show the receipt, fold the form away
      btn.disabled = false;
      note.className = 'notice hidden';
      if (existing && other) {
        note.className = 'notice';
        note.textContent = {
          approved: `This timesheet is approved. If you change it, ${first} has to sign it again and it needs approval again.`,
          needs_signature: `Waiting for ${first} to sign (you or another manager filled it in${existing.prepared_at ? ' on ' + fmtDateTime(existing.prepared_at) : ''}). You can still change it.`,
          rejected: `This timesheet was sent back. Fixing it sends it to ${first} to sign again.`
        }[existing.status] || `${first} already submitted this one. If you change it, they have to sign it again.`;
      } else if (existing) {
        note.className = 'notice';
        if (existing.status === 'approved') {
          note.className = 'notice ok receipt';
          note.innerHTML = `${icon('check')}<div><strong>Approved and locked${existing.reviewed_at ? ` ${esc(fmtDateTime(existing.reviewed_at))}` : ''}.</strong>
            Nothing more to do for this pay period. <button type="button" class="btn-link" id="ts-view-sub">View or print it</button></div>`;
          $('#ts-view-sub').onclick = () => openTimesheet(existing);
          btn.disabled = true; done = true;
        } else if (existing.status === 'needs_signature') {
          note.className = 'notice warn';
          note.innerHTML = `<strong>${esc(personName(existing.prepared_by, 'A manager'))}</strong> filled in this timesheet for you${existing.prepared_note ? `: <em>“${esc(existing.prepared_note)}”</em>` : '.'} Check it, change anything that’s wrong, then sign and submit.`;
        } else if (existing.status === 'rejected') {
          note.innerHTML = `This timesheet was sent back${existing.manager_note ? `: <em>${esc(existing.manager_note)}</em>` : '.'} Fix it and sign again to resubmit.`;
        } else {
          const just = state.tsJustSubmitted === p;
          note.className = 'notice ok receipt';
          note.innerHTML = `${icon('check')}<div><strong>${just ? 'Signed and submitted' : 'Submitted'} ${esc(fmtDateTime(existing.signed_at))}.</strong>
            Waiting for approval. <button type="button" class="btn-link" id="ts-view-sub">View or print it</button>
            <div class="receipt-edit">Need to change something? <button type="button" class="btn small" id="ts-edit">Edit and re-sign</button>
            <span class="hint">Signing again replaces what you sent.</span></div></div>`;
          $('#ts-view-sub').onclick = () => openTimesheet(existing);
          $('#ts-edit').onclick = () => { form.classList.remove('ts-done'); $('.receipt-edit', note)?.remove(); $('#ts-fill').focus(); };
          done = true;
        }
        state.tsJustSubmitted = null;
      }
      buildRows(p, existing?.entries || []);
      EXTRA_HOURS.forEach(([k]) => { $(`#x-${k}`).value = existing && Number(existing[k]) ? Number(existing[k]) : ''; });
      // Paid holidays in this pay period
      const hs = holidaysIn(p), holNote = $('#ts-holiday');
      const holTotal = hs.reduce((s, h) => s + h.hours, 0);
      const holList = hs.map((h) => `${esc(h.title)} (${esc(fmtShort(h.date))}, ${hrs(h.hours)} hrs)`).join(', ');
      holNote.classList.toggle('hidden', !hs.length);
      if (hs.length && !existing) {
        $('#x-holiday_hours').value = holTotal || '';
        hs.forEach((h) => {
          const expl = $(`#ts-rows tr[data-date="${h.date}"] .t-expl`);
          if (expl && !expl.value) expl.value = `Holiday: ${h.title}`;
        });
        holNote.innerHTML = `🗓️ Paid holiday this pay period: ${holList}. <strong>${hrs(holTotal)} hours</strong> were added to Total Holiday Hours. Change it if your holiday pay is different.`;
      } else if (hs.length) {
        holNote.innerHTML = `🗓️ Paid holiday this pay period: ${holList}.${Number(existing.holiday_hours) !== holTotal ? ` Your timesheet has ${hrs(existing.holiday_hours)} holiday hours.` : ''}`;
      }
      myDuties.forEach((d) => {
        const saved = existing ? (existing.duty_hours || []).find((x) => x.duty_id === d.id) : null;
        const v = existing ? Number(saved?.hours) || 0 : Number(d.default_hours) || 0;  // new sheet: pre-fill automatic hours
        $(`#d-${d.id}`).value = v ? v : '';
      });
      // An unsubmitted draft newer than what was signed takes over the form
      const draft = drafts[p], draftNote = $('#ts-draft-note');
      draftNote.className = 'notice hidden';
      draftState('');
      if (draft && (existing?.status === 'approved' || (existing && new Date(draft.updated_at) <= new Date(existing.prepared_at && existing.status === 'needs_signature' ? existing.prepared_at : existing.signed_at)))) {
        discardDraft(p);   // already signed or locked since it was saved
      } else if (draft) {
        done = false;   // unsent edits on top of what was sent: keep the form open
        const d = draft.data || {};
        buildRows(p, d.entries || []);
        EXTRA_HOURS.forEach(([k]) => { $(`#x-${k}`).value = d.extras?.[k] ?? ''; });
        $$('.duty-input').forEach((i) => { i.value = d.duties?.[i.dataset.duty] ?? ''; });
        draftNote.className = 'notice';
        draftNote.innerHTML = `Picked up where you left off (saved ${esc(fmtDateTime(draft.updated_at))}).
          ${existing ? 'Your submitted timesheet hasn’t changed. These edits only count once you sign and submit again.' : 'Sign and submit when you’re done.'}
          <button type="button" class="btn-link" id="ts-discard">${existing ? 'Discard these edits' : 'Start over'}</button>`;
        $('#ts-discard').onclick = async () => {
          if (!(await askConfirm(existing ? { title: 'Discard your unsubmitted edits?', body: '<p>You’ll go back to the timesheet you submitted.</p>', ok: 'Discard edits', danger: true }
            : { title: 'Clear this timesheet and start over?', ok: 'Start over', danger: true }))) return;
          await discardDraft(p);
          loadPeriod();
        };
      }
      form.classList.toggle('ts-done', done);
      recalc();
    };
    loadPeriod();
    periodInput.onchange = () => { flushDraft(); loadPeriod(); };

    $('#ts-form').onsubmit = (e) => {
      e.preventDefault();
      withBusy($('#ts-submit'), async () => {
        const entries = [];
        const blocksByDay = {};
        for (const tr of $$('#ts-rows tr')) {
          const i = $('.t-in', tr).value, o = $('.t-out', tr).value;
          const expl = $('.t-expl', tr).value.trim();
          const type = $('.t-type', tr)?.value || '';
          if ((i && !o) || (!i && o)) throw new FieldError(`Enter both time in and time out for ${tr.dataset.label}.`, tr);
          if ((i && !isHalfHourTime(i)) || (o && !isHalfHourTime(o))) throw new FieldError(`Times must be in 15-minute steps (:00, :15, :30 or :45). Check ${tr.dataset.label}.`, tr);
          if (!i && !expl) continue;
          const leave = type.startsWith('leave:') ? type.slice(6) : '';
          if (!i && type) throw new FieldError(`Add times for the ${leave ? leaveName(leave) : segDuties.find((d) => d.id === type)?.name || 'special'} block on ${tr.dataset.label}.`, tr);
          const entry = { date: tr.dataset.date, in: i, out: o, hours: round2(calcHours(i, o)), explanation: expl };
          if (leave) entry.leave = leave;
          else if (type) entry.duty_id = type;
          entries.push(entry);
          if (i) (blocksByDay[tr.dataset.date] ||= []).push({ label: tr.dataset.label, m: segMinutes(i, o), tr });
        }
        for (const blocks of Object.values(blocksByDay)) {
          blocks.sort((p, q) => p.m[0] - q.m[0]);
          for (let k = 1; k < blocks.length; k++) {
            if (blocks[k].m[0] < blocks[k - 1].m[1]) throw new FieldError(`Two time blocks overlap on ${blocks[k].label}. Check the times.`, blocks[k].tr);
          }
        }
        const extras = readExtras();
        const duty_hours = readDuties();
        const badExtra = EXTRA_HOURS.find(([k]) => !isHalfStep(extras[k]));
        if (badExtra) throw new FieldError(`${badExtra[1]} must be in quarter-hour steps (for example 4, 4.25 or 4.5).`, $(`#x-${badExtra[0]}`));
        const badDuty = duty_hours.find((d) => !isHalfStep(d.hours));
        if (badDuty) throw new FieldError(`${state.duties.find((x) => x.id === badDuty.duty_id)?.label || 'Special duty hours'} must be in quarter-hour steps (for example 4, 4.25 or 4.5).`, $(`#d-${badDuty.duty_id}`));
        const anyHours = entries.some((x) => x.hours > 0) || Object.values(extras).some((v) => v > 0)
          || duty_hours.some((d) => d.hours > 0);
        if (!anyHours) throw new FieldError('Enter at least one day worked or some vacation, holiday or sick hours.', $('#ts-rows tr'));
        if (other) {
          const prepared_note = $('#ts-prep-note').value.trim();
          if (!prepared_note) throw new FieldError(`Say what you filled in or changed, so ${first} knows what to check.`, $('#ts-prep-note'));
          const row = { period_start: periodInput.value, entries, ...extras, duty_hours, traffic_ot_hours: 0, k9_hours: 0, prepared_note };
          const res = existing
            ? await sb.from('timesheets').update(row).eq('id', existing.id)
            : await sb.from('timesheets').insert({ ...row, user_id: other.id });
          if (res.error) throw res.error;
          toast(`Saved. ${first} will see it on their timesheets to check and sign.`);
          openProfile(other.id);
          return;
        }
        const signed = await signTimesheet({ period: periodInput.value, entries, worked: entries.filter((x) => !x.leave && !x.duty_id).reduce((a, x) => a + x.hours, 0),
          extras, duty_hours, paid: num($('#ts-paid').textContent), replacing: !!existing });
        if (!signed) return;

        const row = {
          period_start: periodInput.value,
          entries,
          ...extras,
          duty_hours,
          traffic_ot_hours: 0,
          k9_hours: 0,
          signature_data: signed.signature,
          signed_name: signed.name,
          status: 'submitted'
        };
        const res = existing
          ? await sb.from('timesheets').update(row).eq('id', existing.id)
          : await sb.from('timesheets').insert({ ...row, user_id: me() });
        if (res.error) throw res.error;
        await discardDraft(row.period_start);
        state.tsJustSubmitted = row.period_start;
        state.tsPeriod = row.period_start;
        toast('Timesheet signed and submitted.');
        await showView('timesheets');
        window.scrollTo({ top: 0 });
      });
    };
  };

  /* ---------------- timesheets: lists & printable sheet ---------------- */
  function timesheetTable(list, mgr, bulk = false, awaiting = false) {
    if (!list.length) return '<p class="muted">Nothing here yet.</p>';
    return `<div class="table-wrap"><table class="list${bulk ? ' bulk' : ''}">
      <thead><tr>${bulk ? '<th class="pick"><input type="checkbox" id="ts-pick-all" aria-label="Select all"></th>' : ''}${mgr && mgr !== 'person' ? '<th>Employee</th>' : ''}<th>Pay period</th><th class="num">Worked</th><th title="Special-duty and grant-funded overtime hours (K9, Traffic OT…)">Special duty</th><th class="num">To be paid</th>${awaiting ? '' : '<th>Status</th>'}<th>Signed</th><th></th></tr></thead>
      <tbody>${list.map((t) => `<tr>
        ${bulk ? `<td class="pick" data-label=""><input type="checkbox" class="ts-pick" value="${t.id}" aria-label="Select ${esc(personName(t.user_id, 'this timesheet'))}"></td>` : ''}
        ${mgr && mgr !== 'person' ? `<td>${esc(personName(t.user_id, 'Unknown'))}</td>` : ''}
        <td>${esc(periodLabel(t.period_start))}</td>
        <td class="num">${hrs(t.total_hours)}</td>
        ${dutyChips(t) ? `<td>${dutyChips(t)}</td>` : '<td class="none"><span class="muted">—</span></td>'}
        <td class="num">${hrs(t.total_paid_hours)}</td>
        ${awaiting ? '' : `<td>${badge(t.status)}</td>`}
        <td>${esc(fmtDateTime(t.signed_at))}</td>
        <td class="right"><button class="btn small" data-ts="${t.id}">${mgr && t.status === 'submitted' ? 'Review' : 'View / Print'}</button></td>
      </tr>`).join('')}</tbody></table></div>`;
  }

  function bindTimesheetButtons(el, list, queue = null) {
    $$('[data-ts]', el).forEach((b) => {
      b.onclick = () => openTimesheet(list.find((t) => t.id === b.dataset.ts), queue);
    });
  }

  // The printable form, laid out like the paper Deputies Daily Report
  function sheetHTML(t) {
    const sigOk = typeof t.signature_data === 'string' && t.signature_data.startsWith('data:image/png;base64,');
    const blankIfZero = (v) => Number(v) ? hrs(v) : '';
    const dutyName = (id) => (t.duty_hours || []).find((d) => d.duty_id === id)?.name || state.duties.find((d) => d.id === id)?.name || 'Special';
    const dayRows = periodDays(t.period_start).map((iso) => {
      const segs = (t.entries || []).filter((x) => x.date === iso);
      const timed = segs.filter((x) => x.in);
      const lines = (f) => timed.map(f).join('<br>');
      const expl = segs.map((x) => {
        const name = x.leave ? leaveName(x.leave) : x.duty_id ? dutyName(x.duty_id) : '';
        const tag = name ? `<strong>${esc(name)}${x.in ? ` ${esc(clock(x.in))}–${esc(clock(x.out))}` : ''}</strong>` : '';
        return [tag, esc(x.explanation || '')].filter(Boolean).join(' — ');
      }).filter(Boolean).join('; ');
      return `<tr class="d ${timed.length > 1 ? 'multi' : ''}">
        <td class="c-date">${esc(fmtShort(iso))}</td>
        <td class="c">${lines((x) => esc(clock(x.in)))}</td>
        <td class="c">${lines((x) => esc(clock(x.out)))}</td>
        <td class="c">${lines((x) => (x.duty_id || x.leave ? `<span class="seg-duty">${hrs(x.hours)}*</span>` : hrs(x.hours)))}</td>
        <td class="c-expl">${expl}</td></tr>`;
    }).join('');
    const hasDutyBlocks = (t.entries || []).some((x) => x.duty_id || x.leave);
    const sumRow = (label, value, note, cls = '') =>
      `<tr class="s ${cls}"><th colspan="3">${esc(label)}</th><td class="c">${value}</td><td class="s-note">${esc(note)}</td></tr>`;
    const duties = dutyLines(t);
    const special = duties.filter((d) => d.hours > 0);
    const extraLines = duties.length + (special.length ? 1 : 0) + (hasDutyBlocks ? 1 : 0);
    const compact = extraLines > 5 ? ' compact tight' : extraLines > 3 ? ' compact' : '';

    return `<div class="sheet fill${compact}">
      <div class="sheet-head">
        <div class="org">${esc(ORG)}</div>
        <div class="title">${esc(REPORT_TITLE)}</div>
        <div class="emp">${esc(personName(t.user_id, t.signed_name).toUpperCase())}</div>
        ${special.length ? `<div class="special-flag">SPECIAL / GRANT OT: ${special.map((d) => `${esc(d.name)} ${hrs(d.hours)}`).join(' · ')}</div>` : ''}
      </div>
      <table class="sheet-table">
        <colgroup><col style="width:18%"><col style="width:9.5%"><col style="width:9.5%"><col style="width:11%"><col></colgroup>
        <thead><tr><th>Date</th><th>Time In</th><th>Time Out</th><th>Total Hours Worked</th><th>Explanation of Overtime or Absences</th></tr></thead>
        <tbody>
          ${dayRows}
          ${sumRow('Total Hours Worked', hrs(t.total_hours), 'This is the number of hours you actually worked.')}
          ${EXTRA_HOURS.map(([k, label, note]) => sumRow(label, blankIfZero(t[k]), note, k === 'sick_hours' ? 'tall' : '')).join('')}
          ${duties.map((d) => sumRow(d.label, blankIfZero(d.hours), d.note, d.hours > 0 ? 'duty hl' : 'duty')).join('')}
          ${Number(t.cap_comp_hours) ? sumRow(`Comp Time Earned (over ${hrs(t.hours_cap)} hours)`, hrs(t.cap_comp_hours), 'Not paid. Kept by HR as comp time.', 'duty hl') : ''}
          ${sumRow('Total Hours To Be Paid', hrs(t.total_paid_hours), '')}
        </tbody>
      </table>
      ${hasDutyBlocks ? '<div class="sheet-foot">* Special-duty or time-off hours (shown in the explanation). They are totaled on their own line above, not in Total Hours Worked.</div>' : ''}
      <div class="sheet-sign">
        <div class="red">${esc(SIGN_STATEMENT)}</div>
        <div class="sig-line">
          <span class="red">Employee Signature:</span>
          <span class="sig-space">${sigOk ? `<img src="${t.signature_data}" alt="Signature of ${esc(t.signed_name)}">` : ''}</span>
        </div>
        <div class="sig-meta">${t.status === 'needs_signature' ? 'NOT SIGNED YET — waiting for the employee to check and sign.' : `Electronically signed by ${esc(t.signed_name)} on ${esc(fmtDateTime(t.signed_at))}`}${t.prepared_by
          ? `<br>Filled in / corrected by ${esc(personName(t.prepared_by, 'a manager'))} on ${esc(fmtDateTime(t.prepared_at))}${t.prepared_note ? ` — “${esc(t.prepared_note)}”` : ''}` : ''}</div>
      </div>
    </div>
    ${t.status === 'approved' && t.reviewed_at
      ? `<div class="sheet-after">Approved by ${esc(personName(t.reviewed_by, 'manager'))} on ${esc(fmtDateTime(t.reviewed_at))}${t.manager_note ? ` — ${esc(t.manager_note)}` : ''}</div>`
      : ''}`;
  }

  function reviewInfo(r) {
    if (!r.reviewed_at) return '';
    const by = personName(r.reviewed_by);
    return `<p class="muted">${esc(r.status[0].toUpperCase() + r.status.slice(1))}${by ? ` by ${esc(by)}` : ''} on ${esc(fmtDateTime(r.reviewed_at))}
      ${r.manager_note ? `<br>Manager note: ${esc(r.manager_note)}` : ''}</p>`;
  }

  function reviewControls(denyLabel, approveLabel = 'Approve', next = null) {
    return `<div class="review no-print">
      <label>Note to employee <span class="muted">(needed to ${esc(denyLabel.toLowerCase())})</span><textarea id="rv-note" rows="2"></textarea></label>
      <div class="actions">
        <button class="btn primary" id="rv-approve">${esc(approveLabel)}</button>
        ${next ? `<button class="btn" id="rv-approve-next" title="Approve this one, then open ${esc(next)}’s">Approve, then open next</button>` : ''}
        <button class="btn danger" id="rv-deny">${denyLabel}</button>
      </div></div>`;
  }

  function bindReview(table, id, denyStatus, { who = '', next = null } = {}) {
    const act = (status, btn, goNext = false) => withBusy(btn, async () => {
      if (status !== 'approved' && !$('#rv-note').value.trim())
        throw new FieldError(table === 'timesheets' ? 'Say what needs fixing, so they know what to change.' : 'Say why, so they know.', $('#rv-note'));
      // Approving a timesheet locks it: one question first, the same as approving several at once
      if (status === 'approved' && table === 'timesheets'
        && !(await askConfirm({ title: `Approve and lock ${who ? `${who}’s` : 'this'} timesheet?`, body: '<p>Once it’s locked, changing it means fixing it for them, and it goes back to them to sign.</p>', ok: 'Approve and lock' }))) return;
      const { error } = await sb.from(table)
        .update({ status, manager_note: $('#rv-note').value.trim() || null }).eq('id', id);
      if (error) throw error;
      if (table === 'time_off_requests') notify('timeoff_decision', id);
      else if (status === 'rejected') notify('timesheet_returned', id);
      closeModal();
      toast(status === 'approved' ? 'Approved.' : 'Sent back to employee.');
      await showView(state.view);
      if (goNext && next) next();
    });
    $('#rv-approve').onclick = (e) => act('approved', e.target);
    $('#rv-approve-next')?.addEventListener('click', (e) => act('approved', e.target, true));
    $('#rv-deny').onclick = (e) => act(denyStatus, e.target);
  }

  // The numbers a reviewer checks, for screens too small to read the paper form
  function sheetSummary(t) {
    const days = new Set((t.entries || []).filter((x) => x.in && !x.leave && !x.duty_id).map((x) => x.date)).size;
    const row = (l, v, cls = '') => `<div class="sum-row ${cls}"><dt>${esc(l)}</dt><dd>${hrs(v)}</dd></div>`;
    const flags = [
      Number(t.sick_hours) > 0 && `${hrs(t.sick_hours)} sick hours`,
      Number(t.cap_comp_hours) > 0 && `${hrs(t.cap_comp_hours)} over the hours cap (comp)`,
      t.prepared_by && `Filled in by ${personName(t.prepared_by, 'a manager')}`,
      (t.entries || []).some((x) => x.explanation) && 'Has explanations'
    ].filter(Boolean);
    return `<div class="ts-summary no-print">
      <dl>${row(`Worked (${days} day${days === 1 ? '' : 's'})`, t.total_hours)}
        ${EXTRA_HOURS.filter(([k]) => Number(t[k]) > 0).map(([k, l]) => row(l.replace(/^Total /, ''), t[k])).join('')}
        ${dutyLines(t).filter((d) => d.hours > 0).map((d) => row(d.name, d.hours)).join('')}
        ${row('To be paid', t.total_paid_hours, 'sum-total')}</dl>
      ${flags.length ? `<p class="sum-flags">${flags.map((f) => `<span class="chip muted-chip">${esc(f)}</span>`).join(' ')}</p>` : ''}
      <p class="hint">Signed by ${esc(t.signed_name || '—')}${t.signed_at ? `, ${esc(fmtDateTime(t.signed_at))}` : ''}.</p>
      <button type="button" class="btn small sheet-show" id="sheet-show">View as printed</button>
    </div>`;
  }
  function openTimesheet(t, queue = null) {
    const canReview = isManager() && t.status === 'submitted';
    // from the waiting list: the next one still waiting after this
    const rest = canReview && queue ? queue.filter((x) => x.id !== t.id && x.status === 'submitted') : [];
    const nextT = rest[0] || null;
    openModal(`
      <div class="modal-head no-print">
        <strong>${esc(personName(t.user_id, 'Employee'))}</strong> · ${esc(periodLabel(t.period_start))} ${badge(t.status)}
        ${t.status === 'rejected' && t.manager_note ? `<div class="muted">Sent back: ${esc(t.manager_note)}</div>` : ''}
      </div>
      ${sheetSummary(t)}
      <div class="print-area sheet-scroll"><div class="sheet-page">${sheetHTML(t)}</div></div>
      ${canReview ? reviewControls('Send back', 'Approve and lock', nextT ? personName(nextT.user_id, 'the next one') : null) : ''}
      <div class="actions no-print"><button class="btn" id="print-btn">Print / Save PDF</button>
        ${isManager() && t.user_id !== me() && state.people[t.user_id]?.active !== false ? '<button class="btn" id="ts-fix">Fix this timesheet</button>' : ''}</div>`);
    $('#print-btn').onclick = () => window.print();
    $('#sheet-show').onclick = (e) => { const on = $('#modal-body').classList.toggle('show-sheet'); e.target.textContent = on ? 'Hide printed form' : 'View as printed'; };
    $('#ts-fix')?.addEventListener('click', () => { closeModal(); fillOutFor(t.user_id, t.period_start); });
    if (canReview) bindReview('timesheets', t.id, 'rejected', { who: personName(t.user_id, ''), next: nextT ? () => openTimesheet(nextT, rest) : null });
  }

  function openManySheets(list, title) {
    openModal(`
      <div class="modal-head no-print">
        <strong>${esc(title)}</strong> · ${list.length} timesheet${list.length === 1 ? '' : 's'}
        <div class="actions"><button class="btn primary" id="print-btn">Print all</button></div>
      </div>
      <div class="print-area">${list.map((t) => `<div class="sheet-page">${sheetHTML(t)}</div>`).join('')}</div>`);
    $('#print-btn').onclick = () => window.print();
  }

  /* ---------------- time off ---------------- */
  // What people can ask for now (older requests may have other types; typeLabel still names them)
  const requestTypes = () => [['vacation', 'Vacation'], ['sick', 'Sick'], ['comp', 'Comp time (use)']].filter(([k]) => k !== 'comp' || hasComp(state.profile));
  const isComp = (t) => t === 'comp' || t === 'comp_earned';
  // Comp time is earned at time and a half, rounded to the quarter hour. The database does the same math (time_off_guard).
  const COMP_RATE = 1.5;
  const compCredit = (worked) => Math.round(worked * COMP_RATE * 4) / 4;
  const compHoursText = (r) => r.hours == null ? '—'
    : r.type === 'comp_earned' && r.hours_worked != null
      ? `${hrs(r.hours_worked)} worked × ${COMP_RATE} = ${hrs(r.hours)} comp hours` : hrs(r.hours);
  const hoursText = (r) => r.hours == null
    ? `${dayCount(r.start_date, r.end_date)} day${dayCount(r.start_date, r.end_date) > 1 ? 's' : ''}`
    : `${hrs(r.hours)} hrs`;
  async function compBalances() {
    const { data, error } = await sb.rpc('comp_balances');
    if (error) throw error;
    return data || [];
  }

  views.timeoff = async (el) => {
    const since = isoDate(addDays(new Date(), -30));
    const [reqs, bals, adj, , shiftR] = await Promise.all([
      sb.from('time_off_requests').select('*').eq('user_id', me()).order('start_date', { ascending: false }),
      compBalances(),
      sb.from('comp_adjustments').select('*').eq('user_id', me()).order('created_at', { ascending: false }),
      isManager() ? loadPeople() : loadDirectory().catch(() => []),   // names (who approved, who's asking)
      // a shift supervisor: their shift's requests (waiting, and decided in the last 30 days)
      isShiftSupervisor() ? sb.from('time_off_requests').select('*').neq('user_id', me()).in('type', ['vacation', 'sick', 'comp'])
        .or(`status.eq.pending,end_date.gte.${since}`).order('start_date') : { data: [] }
    ]);
    if (reqs.error) throw reqs.error;
    if (shiftR.error) throw shiftR.error;
    const shiftReqs = shiftR.data.filter(shiftCanDecide);
    const shiftWaiting = shiftReqs.filter((r) => r.status === 'pending');
    const shiftDecided = shiftReqs.filter((r) => ['approved', 'denied'].includes(r.status));
    if (adj.error) throw adj.error;
    const data = reqs.data;
    const b = bals.find((x) => x.user_id === me()) || { balance: 0, pending_earned: 0, pending_used: 0 };
    const balance = Number(b.balance) || 0, pEarn = Number(b.pending_earned) || 0, pUse = Number(b.pending_used) || 0;
    const available = balance - pUse;

    // Comp history: approved comp requests and manager adjustments, newest first, with a running balance
    const ledger = [
      ...data.filter((r) => isComp(r.type) && r.status === 'approved' && r.hours != null).map((r) => ({
        when: r.reviewed_at || r.created_at, date: r.start_date,
        what: r.type === 'comp_earned' ? `Earned${r.reason ? ': ' + r.reason : ''}` : `Used${r.start_date !== r.end_date ? ' (' + dateRange(r.start_date, r.end_date) + ')' : ''}`,
        hours: r.type === 'comp_earned' ? Number(r.hours) : -Number(r.hours) })),
      ...adj.data.map((a) => ({ when: a.created_at, date: isoDate(new Date(a.created_at)), what: `Adjustment: ${a.note}`, hours: Number(a.hours) }))
    ].sort((x, y) => String(x.when).localeCompare(String(y.when)));
    let run = 0;
    ledger.forEach((l) => { run += l.hours; l.after = run; });
    ledger.reverse();

    const supBulk = shiftWaiting.filter((r) => r.status === 'pending').length > 1;
    const supCard = isShiftSupervisor() ? `<section class="card" id="shift-reqs"><div class="card-head"><h2>${esc(state.profile.shift)} Shift requests to approve <span class="count${shiftWaiting.length ? '' : ' muted-count'}">${shiftWaiting.length}</span></h2>
          ${supBulk ? '<button type="button" class="btn small" id="to-bulk" disabled>Approve selected</button>' : ''}</div>
        <div id="shift-waiting">${shiftWaiting.length ? timeOffTable(shiftWaiting, true, supBulk, true) : '<p class="muted">Nothing waiting.</p>'}</div>
        ${shiftDecided.length ? `<details class="fold"><summary><h3>Recently decided</h3></summary><div id="shift-decided">${timeOffTable(shiftDecided, true)}</div></details>` : ''}
      </section>` : '';
    el.innerHTML = `${shiftWaiting.length ? supCard : ''}${hasComp(state.profile) ? `
      <section class="card comp-card">
        <div class="comp-head">
          <div>
            <h2>Comp time</h2>
            <div class="comp-balance"><span class="comp-num">${hrs(balance)}</span> hrs available</div>
            <div class="hint" style="margin:0">${pEarn || pUse
              ? `Waiting for approval: ${pEarn ? `+${hrs(pEarn)} earned` : ''}${pEarn && pUse ? ', ' : ''}${pUse ? `−${hrs(pUse)} used` : ''}.`
              : ''}</div>
          </div>
        </div>
        ${ledger.length ? `<details class="fold">
          <summary><h3>Comp history</h3></summary>
          <div class="table-wrap"><table class="list">
            <thead><tr><th>Date</th><th>What</th><th class="num">Hours</th><th class="num">Balance</th></tr></thead>
            <tbody>${ledger.map((l) => `<tr><td>${esc(fmtShort(l.date))}</td><td>${esc(l.what)}</td>
              <td class="num">${l.hours > 0 ? '+' : '−'}${hrs(Math.abs(l.hours))}</td><td class="num">${hrs(l.after)}</td></tr>`).join('')}</tbody>
          </table></div>
        </details>` : ''}
      </section>` : ''}

      <section class="card">
        ${hasComp(state.profile) ? `<h2>What do you want to do?</h2>
        <div class="seg-toggle to-mode" role="group" aria-label="What do you want to do?">
          <button type="button" data-mode="off" class="on">Request time off</button><button type="button" data-mode="use">Use comp time</button><button type="button" data-mode="earn">Log comp time earned</button>
        </div>` : '<h2>Request time off</h2>'}
        <form id="to-form" autocomplete="off" novalidate>
          <div class="row">
            <label class="m-off">Type<select name="type">${requestTypes().filter(([k]) => k !== 'comp').map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
            <label class="m-off m-use">First day<input type="date" name="start"></label>
            <label class="m-off m-use">Last day<input type="date" name="end"></label>
            <label class="m-earn" hidden>Day worked<input type="date" name="worked" max="${esc(localToday())}"></label>
            <label class="narrow"><span id="to-hours-label">Total hours</span><input type="number" name="hours" min="0.25" step="0.25" inputmode="decimal" required placeholder="e.g. 12"></label>
          </div>
          <p class="hint" id="to-hint" style="margin-top:-.4rem"></p>
          <label><span id="to-reason-label">Reason (optional)</span><textarea name="reason" rows="2"></textarea></label>
          <button class="btn primary" type="submit" id="to-submit">Submit request</button>
        </form>
      </section>
      ${shiftWaiting.length ? '' : supCard}
      <section class="card"><h2>My requests</h2>${timeOffTable(data, false)}</section>`;

    // One form, three things: request time off, use comp time, or log comp time earned
    const form = $('#to-form');
    const hint = $('#to-hint');
    let mode = 'off';
    const MODES = {
      off: { hours: 'Total hours', reason: 'Reason (optional)', placeholder: '', submit: 'Submit request' },
      use: { hours: 'Comp hours to use', reason: 'Reason (optional)', placeholder: '', submit: 'Request comp time off' },
      earn: { hours: 'Hours worked', reason: 'What for', placeholder: 'e.g. Court after shift, held over on a call', submit: 'Submit comp time earned' }
    };
    // Total hours from the dates: days × the person's usual shift, until they type their own
    let autoHours = null;
    const shiftLen = () => (state.profile.usual_in && state.profile.usual_out ? calcHours(state.profile.usual_in, state.profile.usual_out) : 0);
    function fillHours() {
      if (mode === 'earn' || !shiftLen() || !form.start.value) return;
      if (form.hours.value && !autoHours) return;   // they typed their own
      const days = dayCount(form.start.value, form.end.value || form.start.value);
      if (!(days > 0)) return;
      autoHours = { days };
      form.hours.value = round2(days * shiftLen());
      updateHint();
    }
    const updateHint = () => {
      hint.classList.remove('error-text');
      const want = Number(form.hours.value) || 0;
      if (mode === 'off' || (mode === 'use' && autoHours)) {
        const s = shiftLen();
        if (autoHours && want) { hint.textContent = `Filled in as ${autoHours.days} day${autoHours.days === 1 ? '' : 's'} × ${hrs(s)} hours. Change it if you’re off on any of those days.`; if (mode === 'off') return; }
        else if (mode === 'off') { hint.textContent = s ? `Your usual shift is ${hrs(s)} hours. Pick the dates and the total fills in.` : 'Total hours: 12 for one shift, 24 for two.'; return; }
      }
      if (mode === 'earn') {
        hint.textContent = want
          ? `${hrs(want)} worked × ${COMP_RATE} = ${hrs(compCredit(want))} comp hours once approved (${hrs(balance + compCredit(want))} hrs after).`
          : `You get time and a half: each hour worked is ${COMP_RATE} comp hours.`;
        return;
      }
      hint.textContent = `You have ${hrs(available)} comp hours you can use${pUse ? ` (${hrs(balance)} minus ${hrs(pUse)} already requested)` : ''}.${want && want <= available ? ` ${hrs(available - want)} left after this.` : ''}`;
      if (want > available) {
        hint.textContent += ` This request is ${hrs(want - available)} more than that.`;
        hint.classList.add('error-text');
      }
    };
    const setMode = (m) => {
      mode = m;
      $$('.to-mode button', el).forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
      $$('.m-off, .m-use, .m-earn', form).forEach((l) => { l.hidden = !l.classList.contains(`m-${m}`); });
      form.start.required = form.end.required = m !== 'earn';
      form.worked.required = m === 'earn';
      form.reason.required = m === 'earn';
      $('#to-hours-label').textContent = MODES[m].hours;
      $('#to-reason-label').textContent = MODES[m].reason;
      form.reason.placeholder = MODES[m].placeholder;
      $('#to-submit').textContent = MODES[m].submit;
      updateHint();
    };
    $$('.to-mode button', el).forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
    form.hours.oninput = updateHint;
    form.start.onchange = () => { if (!form.end.value || form.end.value < form.start.value) form.end.value = form.start.value; fillHours(); };
    form.end.addEventListener('change', fillHours);
    form.hours.addEventListener('input', () => { autoHours = null; });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const hours = Number(form.hours.value);
      if (mode === 'use' && hours > available
          && !(await askConfirm({ title: 'Not enough comp time', body: `<p>You only have ${hrs(available)} comp hours available. Send the request for ${hrs(hours)} hours anyway?</p>`, ok: 'Send anyway' }))) return;
      withBusy($('#to-submit'), async () => {
        const badHours = () => !(hours > 0) || !isHalfStep(hours);
        const hoursErr = () => new FieldError(hours > 0 ? 'Hours must be in quarter-hour steps (for example 4, 4.25 or 12).' : 'Enter the hours.', form.hours);
        let row;
        if (mode === 'earn') {
          if (!form.worked.value) throw new FieldError('Pick the day you worked.', form.worked);
          if (badHours()) throw hoursErr();
          if (!form.reason.value.trim()) throw new FieldError('Say what the comp time was earned for.', form.reason);
          // hours worked; the database credits time and a half
          row = { type: 'comp_earned', start_date: form.worked.value, end_date: form.worked.value, hours, hours_worked: hours, reason: form.reason.value.trim() };
        } else {
          if (!form.start.value) throw new FieldError('Pick the first day.', form.start);
          if (form.end.value && form.end.value < form.start.value) throw new FieldError('Last day must be on or after the first day.', form.end);
          if (badHours()) throw hoursErr();
          row = { type: mode === 'use' ? 'comp' : form.type.value, start_date: form.start.value, end_date: form.end.value || form.start.value,
                  hours, reason: form.reason.value.trim() || null };
        }
        const { data: req, error } = await sb.from('time_off_requests').insert({ user_id: me(), ...row }).select('id').single();
        if (error) throw error;
        alertApprovers(req.id);
        toast(mode === 'earn' ? `${hrs(compCredit(hours))} comp hours submitted for approval.` : 'Request submitted.');
        showView('timeoff');
      });
    };
    setMode('off');
    bindTimeOffButtons(el, data.concat(shiftReqs));
    if ($('#shift-reqs')) bindTimeOffBulk($('#shift-reqs'), shiftWaiting);
  };

  function timeOffTable(list, mgr, bulk = false, awaiting = false) {
    if (!list.length) return '<p class="muted">Nothing here yet.</p>';
    return `<div class="table-wrap"><table class="list${bulk ? ' bulk' : ''}">
      <thead><tr>${bulk ? '<th class="pick"><input type="checkbox" id="to-pick-all" aria-label="Select all"></th>' : ''}${mgr && mgr !== 'person' ? '<th>Employee</th>' : ''}<th>Dates</th><th class="num">Hours</th><th>Type</th>${awaiting ? '' : '<th>Status</th>'}<th>Note</th><th></th></tr></thead>
      <tbody>${list.map((r) => {
        let action = '';
        if (mgr && r.status === 'pending' && canDecide(r)) action = `<button class="btn small" data-to="${r.id}">Review</button>`;
        else if (mgr) action = `<button class="btn small" data-to="${r.id}">View</button>`;
        else action = `<button class="btn small" data-to="${r.id}">View</button>${r.status === 'pending' ? ` <button class="btn-link danger-link" data-cancel="${r.id}">Cancel request</button>` : ''}`;
        const pick = bulk && r.status === 'pending' && canDecide(r) && r.type !== 'comp_earned';
        return `<tr>
          ${bulk ? `<td class="pick" data-label="">${pick ? `<input type="checkbox" class="to-pick" value="${r.id}" aria-label="Select ${esc(personName(r.user_id, 'this request'))}">` : ''}</td>` : ''}
          ${mgr && mgr !== 'person' ? `<td>${esc(personName(r.user_id, 'Unknown'))}</td>` : ''}
          <td>${esc(r.type === 'comp_earned' ? fmtDate(r.start_date) : dateRange(r.start_date, r.end_date))}</td>
          <td class="num">${esc(hoursText(r))}</td>
          <td>${esc(typeLabel(r.type))}</td>
          ${awaiting ? '' : `<td>${badge(r.status)}</td>`}
          <td class="note">${esc(r.manager_note || (mgr || r.type === 'comp_earned' ? r.reason : '') || '')}</td>
          <td class="right">${action}</td></tr>`;
      }).join('')}</tbody></table></div>`;
  }

  // Approve several time-off requests at once (ticked in a timeOffTable(..., bulk) list)
  function bindTimeOffBulk(root, list) {
    const btn = $('#to-bulk', root); if (!btn) return;
    const picked = () => $$('.to-pick:checked', root).map((c) => c.value);
    const sync = () => { const n = picked().length; btn.disabled = !n; btn.textContent = n ? `Approve ${n}` : 'Approve selected'; $('#to-pick-all', root).checked = n === $$('.to-pick', root).length; };
    $$('.to-pick', root).forEach((c) => c.addEventListener('change', sync));
    $('#to-pick-all', root)?.addEventListener('change', (e) => { $$('.to-pick', root).forEach((c) => { c.checked = e.target.checked; }); sync(); });
    btn.onclick = () => withBusy(btn, async () => {
      const ids = picked(); if (!ids.length) return;
      const chosen = list.filter((r) => ids.includes(r.id));
      const lines = chosen.map((r) => `${personName(r.user_id, 'Unknown')}: ${typeLabel(r.type)}, ${dateRange(r.start_date, r.end_date)} (${hoursText(r)})`);
      if (!(await askConfirm({ title: `Approve ${ids.length} time-off request${ids.length === 1 ? '' : 's'}?`, body: `<ul class="confirm-list">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`, ok: 'Approve' }))) return;
      // one at a time, so a request the database turns down (e.g. not enough comp time) doesn't stop the rest
      const failed = [];
      for (const r of chosen) {
        const { error } = await sb.from('time_off_requests').update({ status: 'approved', manager_note: null }).eq('id', r.id).eq('status', 'pending');
        if (error) failed.push(`${personName(r.user_id, 'Unknown')}: ${friendlyError(error)}`); else notify('timeoff_decision', r.id);
      }
      const ok = chosen.length - failed.length;
      toast(failed.length ? `Approved ${ok}. Not approved: ${failed.join('; ')}` : `Approved ${ok} request${ok === 1 ? '' : 's'}.`, !!failed.length);
      showView(state.view);
    });
  }

  function bindTimeOffButtons(el, list) {
    $$('[data-cancel]', el).forEach((b) => {
      b.onclick = async () => {
        if (!(await askConfirm({ title: 'Cancel this time-off request?', ok: 'Cancel request', cancel: 'Keep it', danger: true }))) return;
        withBusy(b, async () => {
          const { error } = await sb.from('time_off_requests').update({ status: 'cancelled' }).eq('id', b.dataset.cancel);
          if (error) throw error;
          toast('Request cancelled.');
          showView(state.view);
        });
      };
    });
    $$('[data-to]', el).forEach((b) => {
      b.onclick = () => openTimeOff(list.find((r) => r.id === b.dataset.to));
    });
  }

  // Printable one-page form for a time-off request or comp time earned
  function timeOffSheetHTML(r) {
    const earned = r.type === 'comp_earned';
    const days = dayCount(r.start_date, r.end_date);
    const decided = ['approved', 'denied'].includes(r.status) && r.reviewed_at;
    const row = (label, value) => `<tr><th>${esc(label)}</th><td>${value}</td></tr>`;
    return `<div class="sheet to-sheet">
      <div class="sheet-head">
        <div class="org">${esc(ORG)}</div>
        <div class="title">${earned ? 'COMP TIME EARNED' : 'TIME-OFF REQUEST'}</div>
        <div class="emp">${esc(personName(r.user_id, 'Employee').toUpperCase())}</div>
      </div>
      <table class="to-table"><tbody>
        ${row('Type', esc(typeLabel(r.type)))}
        ${row(earned ? 'Day worked' : 'Dates', esc(earned ? fmtDate(r.start_date) : dateRange(r.start_date, r.end_date)) + (earned ? '' : ` (${days} day${days > 1 ? 's' : ''})`))}
        ${row('Hours', esc(compHoursText(r)))}
        ${row(earned ? 'What for' : 'Reason', esc(r.reason || '—'))}
        ${row('Requested', esc(fmtDateTime(r.created_at)))}
        ${row('Status', esc(r.status[0].toUpperCase() + r.status.slice(1)))}
        ${decided ? row(r.status === 'approved' ? 'Approved by' : 'Denied by', `${esc(personName(r.reviewed_by, 'Manager'))} on ${esc(fmtDateTime(r.reviewed_at))}`) : ''}
        ${r.manager_note ? row('Manager note', esc(r.manager_note)) : ''}
      </tbody></table>
      <div class="sheet-sign"><div class="sig-meta">Submitted electronically by ${esc(personName(r.user_id, 'the employee'))} through the Employee Portal on ${esc(fmtDateTime(r.created_at))}.${decided
        ? ` ${r.status === 'approved' ? 'Approved' : 'Denied'} electronically on ${esc(fmtDateTime(r.reviewed_at))}.` : ' Not yet approved.'}</div></div>
    </div>
    <div class="sheet-after">Printed ${esc(new Date().toLocaleString())}</div>`;
  }

  function openTimeOff(r) {
    // The sheriff / chief deputy can reverse a decision made by mistake (approved ⇄ denied)
    const canChange = canDecide(r) && ['approved', 'denied'].includes(r.status);
    const flipTo = r.status === 'approved' ? 'denied' : 'approved';
    openModal(`
      <div class="print-area print-only"><div class="sheet-page">${timeOffSheetHTML(r)}</div></div>
      <div class="doc no-print">
        <h2>${r.type === 'comp_earned' ? 'Comp time earned' : 'Time-off request'}</h2>
        <p><strong>${esc(personName(r.user_id, 'Employee'))}</strong> ${badge(r.status)}</p>
        <dl class="details">
          <dt>Type</dt><dd>${esc(typeLabel(r.type))}</dd>
          <dt>${r.type === 'comp_earned' ? 'Day worked' : 'Dates'}</dt><dd>${esc(r.type === 'comp_earned' ? fmtDate(r.start_date) : dateRange(r.start_date, r.end_date))}${r.type === 'comp_earned' ? '' : ` (${dayCount(r.start_date, r.end_date)} day${dayCount(r.start_date, r.end_date) > 1 ? 's' : ''})`}</dd>
          <dt>Hours</dt><dd>${esc(compHoursText(r))}</dd>
          <dt>${r.type === 'comp_earned' ? 'What for' : 'Reason'}</dt><dd>${esc(r.reason || '—')}</dd>
          ${isComp(r.type) ? '<dt>Comp balance</dt><dd id="to-bal">…</dd>' : ''}
          <dt>Requested</dt><dd>${esc(fmtDateTime(r.created_at))}</dd>
        </dl>
        ${reviewInfo(r)}
      </div>
      ${r.status !== 'pending' ? '' : canDecide(r) ? reviewControls('Deny')
        : isManager() ? `<p class="notice no-print">Waiting on ${esc(approverNames())} to approve or deny.</p>` : ''}
      ${canChange ? `<details class="fold review no-print" id="to-change"><summary><h3>Change decision</h3></summary>
        <p class="hint">Made a mistake? This changes it to <strong>${flipTo === 'denied' ? 'denied' : 'approved'}</strong> and emails ${esc(personName(r.user_id, 'the employee'))}. The Audit Log keeps both decisions.</p>
        <label>Note to employee${flipTo === 'denied' ? ' (why it’s being denied)' : ' (optional)'}<textarea id="rv-change-note" rows="2"></textarea></label>
        <div class="actions"><button class="btn ${flipTo === 'denied' ? 'danger' : 'primary'}" id="rv-change">${flipTo === 'denied' ? 'Deny instead' : 'Approve instead'}</button></div></details>` : ''}
      <div class="actions no-print"><button class="btn" id="print-btn">Print / Save PDF</button></div>`);
    $('#print-btn').onclick = () => window.print();
    if (r.status === 'pending' && canDecide(r)) bindReview('time_off_requests', r.id, 'denied');
    if (canChange) {
      $('#rv-change').onclick = async (e) => {
        const note = $('#rv-change-note').value.trim();
        if (flipTo === 'denied' && !note) { toast('Add a note saying why, so they know why it changed.', true); return; }
        if (!(await askConfirm({ title: `Change this from ${r.status} to ${flipTo}?`, body: `<p>${esc(personName(r.user_id, 'The employee'))} will get an email.</p>`, ok: `Change to ${flipTo}` }))) return;
        withBusy(e.target, async () => {
          const { error } = await sb.from('time_off_requests').update({ status: flipTo, manager_note: note || null }).eq('id', r.id);
          if (error) throw error;
          notify('timeoff_decision', r.id);
          closeModal();
          toast(flipTo === 'denied' ? 'Changed to denied.' : 'Changed to approved.');
          showView(state.view);
        });
      };
    }
    if (isComp(r.type) && r.hours != null) {
      compBalances().then((list) => {
        const b = list.find((x) => x.user_id === r.user_id);
        const cell = $('#to-bal');
        if (!b || !cell) return;
        const bal = Number(b.balance) || 0, h = Number(r.hours) || 0;
        const after = r.type === 'comp_earned' ? bal + h : bal - h;
        cell.innerHTML = `${esc(hrs(bal))} hrs now${r.status === 'pending'
          ? ` → <strong${after < 0 ? ' class="error-text"' : ''}>${esc(hrs(after))} hrs</strong> if approved` : ''}`;
      }).catch(() => { const cell = $('#to-bal'); if (cell) cell.textContent = '?'; });
    }
  }

  /* ---------------- uniforms: yearly allowance for Galls orders ---------------- */
  const money = (n) => Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const fyLabel = (fy) => { const y = Number(String(fy || '').slice(0, 4)) || new Date().getFullYear(); return `Oct 1, ${y} – Sep 30, ${y + 1}`; };
  async function uniformBalances() {
    const { data, error } = await sb.rpc('uniform_balances');
    if (error) throw error;
    return data || [];
  }
  // Status shown for an order: approved ones move on to Ordered and Received
  const uniformStatus = (o) => (o.status === 'approved' ? (o.received_at ? 'Received' : o.ordered_at ? 'Ordered' : 'Approved')
    : o.status[0].toUpperCase() + o.status.slice(1));
  const uniformBadge = (o) => `<span class="badge badge-${o.status === 'approved' ? 'approved' : o.status === 'pending' ? 'pending' : o.status === 'denied' ? 'denied' : 'cancelled'}">${esc(uniformStatus(o))}</span>`;
  const uniformSummary = (o) => (o.items || []).map((x) => `${x.description}${x.qty > 1 ? ` ×${x.qty}` : ''}`).join(', ');
  const uniformAmount = (o) => (o.status === 'approved' ? o.approved_total : o.total);

  function uniformTable(list, mgr) {
    if (!list.length) return '<p class="muted">Nothing here yet.</p>';
    return `<div class="table-wrap"><table class="list">
      <thead><tr>${mgr && mgr !== 'person' ? '<th>Employee</th>' : ''}<th>Requested</th><th>Items</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead>
      <tbody>${list.map((o) => `<tr>
        ${mgr && mgr !== 'person' ? `<td>${esc(personName(o.user_id, 'Unknown'))}</td>` : ''}
        <td>${esc(fmtDate(isoDate(new Date(o.created_at))))}</td>
        <td class="note">${esc(uniformSummary(o))}</td>
        <td class="num">${money(uniformAmount(o))}</td>
        <td>${uniformBadge(o)}</td>
        <td class="right"><button class="btn small" data-uo="${o.id}">${mgr && o.status === 'pending' && canApproveTimeOff() ? 'Review' : 'View'}</button>${!mgr && o.status === 'pending' ? ` <button class="btn-link danger-link" data-uo-cancel="${o.id}">Cancel request</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`;
  }
  function bindUniformButtons(el, list) {
    $$('[data-uo]', el).forEach((b) => { b.onclick = () => openUniform(list.find((o) => o.id === b.dataset.uo)); });
    $$('[data-uo-cancel]', el).forEach((b) => {
      b.onclick = async () => {
        if (!(await askConfirm({ title: 'Cancel this uniform request?', ok: 'Cancel request', cancel: 'Keep it', danger: true }))) return;
        withBusy(b, async () => {
          const { error } = await sb.from('uniform_orders').update({ status: 'cancelled' }).eq('id', b.dataset.uoCancel);
          if (error) throw error;
          toast('Request cancelled.');
          showView(state.view);
        });
      };
    });
  }

  // One order: a printable form (for placing the Galls order), plus approve / track controls
  function uniformSheetHTML(o) {
    const isLink = (t) => /^https?:\/\//i.test(t || '');
    const rows = (o.items || []).map((x) => `<tr>
      <td>${isLink(x.item) ? `<a href="${esc(x.item)}" target="_blank" rel="noopener">Galls link</a>` : esc(x.item || '')}</td>
      <td>${esc(x.description)}</td><td>${esc(x.size || '')}</td><td class="c">${esc(x.qty)}</td>
      <td class="r">${money(x.price)}</td><td class="r">${money(x.qty * x.price)}</td></tr>`).join('');
    const decided = ['approved', 'denied'].includes(o.status) && o.reviewed_at;
    const row = (label, value) => `<tr><th>${esc(label)}</th><td>${value}</td></tr>`;
    return `<div class="sheet to-sheet uo-sheet">
      <div class="sheet-head">
        <div class="org">${esc(ORG)}</div>
        <div class="title">UNIFORM / EQUIPMENT ORDER</div>
        <div class="emp">${esc(personName(o.user_id, 'Employee').toUpperCase())}</div>
      </div>
      <table class="uo-items"><thead><tr><th>Galls item #</th><th>Description</th><th>Size</th><th class="c">Qty</th><th class="r">Price</th><th class="r">Total</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><th colspan="5" class="r">Requested total</th><th class="r">${money(o.total)}</th></tr>
          ${o.status === 'approved' && Number(o.approved_total) !== Number(o.total) ? `<tr><th colspan="5" class="r">Approved amount</th><th class="r">${money(o.approved_total)}</th></tr>` : ''}</tfoot>
      </table>
      <table class="to-table"><tbody>
        ${o.note ? row('Note', esc(o.note)) : ''}
        ${o.entered_by ? row('Entered by', `${esc(personName(o.entered_by, 'Manager'))} on ${esc(fmtDateTime(o.created_at))}`) : row('Requested', esc(fmtDateTime(o.created_at)))}
        ${row('Status', esc(uniformStatus(o)))}
        ${decided ? row(o.status === 'approved' ? 'Approved by' : 'Denied by', `${esc(personName(o.reviewed_by, 'Manager'))} on ${esc(fmtDateTime(o.reviewed_at))}`) : ''}
        ${o.ordered_at ? row('Ordered', esc(fmtDateTime(o.ordered_at))) : ''}
        ${o.received_at ? row('Received', esc(fmtDateTime(o.received_at))) : ''}
        ${o.manager_note ? row('Manager note', esc(o.manager_note)) : ''}
        ${row('Allowance year', esc(fyLabel(o.fy_start)))}
      </tbody></table>
    </div>
    <div class="sheet-after">Printed ${esc(new Date().toLocaleString())}</div>`;
  }

  function openUniform(o) {
    const approver = canApproveTimeOff();
    openModal(`
      <div class="print-area"><div class="sheet-page">${uniformSheetHTML(o)}</div></div>
      ${o.status === 'pending' && approver ? `<div class="review no-print">
        <div class="row"><label class="narrow">Amount to take out<input type="number" id="uo-approved" min="0.01" step="0.01" value="${esc(Number(o.total).toFixed(2))}" inputmode="decimal"></label>
          <p class="hint" id="uo-bal" style="align-self:end">Checking their balance…</p></div>
        <label>Note to employee (optional)<textarea id="rv-note" rows="2"></textarea></label>
        <div class="actions"><button class="btn primary" id="rv-approve">Approve</button><button class="btn danger" id="rv-deny">Deny</button></div></div>` : ''}
      ${o.status === 'pending' && isManager() && !approver ? `<p class="notice no-print">Waiting on ${esc(approverNames())} to approve or deny.</p>` : ''}
      ${o.status === 'approved' && approver ? `<div class="review no-print">
        <div class="row end"><label class="narrow">Actual amount<input type="number" id="uo-amount" min="0.01" step="0.01" value="${esc(Number(o.approved_total).toFixed(2))}" inputmode="decimal"></label>
          <button class="btn" id="uo-amount-save" type="button">Update amount</button></div>
        <p class="hint" id="uo-amount-hint">Change this to the real Galls invoice total. Their balance updates to match.</p></div>
      <div class="actions no-print">
        <button class="btn" id="uo-ordered">${o.ordered_at ? 'Undo “ordered”' : 'Mark ordered from Galls'}</button>
        ${o.ordered_at ? `<button class="btn" id="uo-received">${o.received_at ? 'Undo “received”' : 'Mark received'}</button>` : ''}</div>` : ''}
      <div class="actions no-print"><button class="btn" id="print-btn">Print / Save PDF</button></div>`);
    $('#print-btn').onclick = () => window.print();
    if (o.status === 'pending' && approver) {
      uniformBalances().then((list) => {
        const b = list.find((x) => x.user_id === o.user_id), cell = $('#uo-bal');
        if (cell && b) cell.textContent = `${money(b.balance)} left in their allowance (this request isn’t taken out yet).`;
      }).catch(() => {});
      const act = (status, btn) => withBusy(btn, async () => {
        const upd = { status, manager_note: $('#rv-note').value.trim() || null };
        if (status === 'approved') {
          const amt = Number($('#uo-approved').value);
          if (!(amt > 0)) throw new Error('Enter the amount to take out of their allowance.');
          upd.approved_total = Math.round(amt * 100) / 100;
        }
        const { error } = await sb.from('uniform_orders').update(upd).eq('id', o.id);
        if (error) throw error;
        notify('uniform_decision', o.id);
        closeModal();
        toast(status === 'approved' ? 'Approved and taken out of their allowance.' : 'Denied.');
        showView(state.view);
      });
      $('#rv-approve').onclick = (e) => act('approved', e.target);
      $('#rv-deny').onclick = (e) => act('denied', e.target);
    }
    const track = (field, btn) => withBusy(btn, async () => {
      const upd = { [field]: o[field] ? null : new Date().toISOString() };
      if (field === 'ordered_at' && o.ordered_at) upd.received_at = null;   // undoing "ordered" undoes "received" too
      const { error } = await sb.from('uniform_orders').update(upd).eq('id', o.id);
      if (error) throw error;
      closeModal();
      toast('Saved.');
      showView(state.view);
    });
    $('#uo-ordered')?.addEventListener('click', (e) => track('ordered_at', e.target));
    $('#uo-amount-save')?.addEventListener('click', (e) => withBusy(e.target, async () => {
      const amt = Math.round(Number($('#uo-amount').value) * 100) / 100;
      if (!(amt > 0)) throw new Error('Enter the actual amount (more than $0).');
      if (amt === Number(o.approved_total)) { toast('That’s already the amount.'); return; }
      const { error } = await sb.from('uniform_orders').update({ approved_total: amt }).eq('id', o.id);
      if (error) throw error;
      notify('uniform_decision', o.id);   // tells them the amount taken out now
      closeModal();
      toast(`Amount updated to ${money(amt)}.`);
      showView(state.view);
    }));
    if ($('#uo-amount')) {
      uniformBalances().then((list) => {
        const b = list.find((x) => x.user_id === o.user_id), hint = $('#uo-amount-hint');
        if (hint && b) hint.textContent = `Change this to the real Galls invoice total. They can have up to ${money(Number(b.balance) + Number(o.approved_total))} for this order; their balance updates to match.`;
      }).catch(() => {});
    }
    $('#uo-received')?.addEventListener('click', (e) => track('received_at', e.target));
  }

  views.uniforms = async (el) => {
    const [bals, ordersR, adjR] = await Promise.all([
      uniformBalances(),
      sb.from('uniform_orders').select('*').eq('user_id', me()).order('created_at', { ascending: false }),
      sb.from('uniform_adjustments').select('*').eq('user_id', me()).order('created_at', { ascending: false }),
      isManager() ? null : loadDirectory().catch(() => [])   // names of who approved, for printouts
    ]);
    if (ordersR.error) throw ordersR.error;
    const b = bals.find((x) => x.user_id === me()) || { allowance: 500, balance: 500, pending: 0, spent: 0, adjusted: 0 };
    const fy = b.fy_start;
    const available = Math.max(0, Number(b.balance) - Number(b.pending));
    // The sheriff and chief deputy can also enter an order for someone else (approved right away)
    const approver = canApproveTimeOff();
    const others = approver ? bals.filter((x) => x.user_id !== me() && x.active !== false) : [];
    let forId = me();
    const avail = () => {
      if (forId === me()) return available;
      const x = bals.find((y) => y.user_id === forId);
      return x ? Math.max(0, Number(x.balance)) : 0;
    };
    const adjThisYear = (adjR.data || []).filter((a) => a.fy_start === fy);
    const lineRow = () => `<tr>
      <td class="it"><label class="uo-l"><span class="uo-cap">Galls item # or link</span><input class="uo-item" placeholder="e.g. GL123" maxlength="300"></label></td>
      <td class="de"><label class="uo-l"><span class="uo-cap">Description &amp; color</span><input class="uo-desc" placeholder="e.g. Duty pants, black" maxlength="200"></label></td>
      <td><label class="uo-l"><span class="uo-cap">Size</span><input class="uo-size" maxlength="40"></label></td>
      <td><label class="uo-l"><span class="uo-cap">Qty</span><input class="uo-qty" type="number" min="1" max="99" step="1" value="1" inputmode="numeric"></label></td>
      <td><label class="uo-l"><span class="uo-cap">Price each</span><input class="uo-price" type="number" min="0" step="0.01" placeholder="$" inputmode="decimal"></label></td>
      <td class="num uo-line"></td>
      <td><button type="button" class="btn-link uo-del" aria-label="Remove this item">✕</button></td></tr>`;

    el.innerHTML = `
      <section class="card comp-card">
        <h2>Uniform allowance</h2>
        <div class="comp-balance">You can request up to <span class="comp-num">${money(available)}</span></div>
        <div class="hint allow-break">${money(b.allowance)} allowance${Number(b.adjusted) ? ` ${Number(b.adjusted) > 0 ? '+' : '−'} ${money(Math.abs(b.adjusted))} adjusted` : ''} · ${money(b.spent)} spent${Number(b.pending) ? ` · ${money(b.pending)} waiting for approval` : ''}. ${esc(fyLabel(fy))}; resets Oct 1.</div>
        ${adjThisYear.length ? `<details class="fold"><summary><h3>Adjustments</h3></summary>
          <ul class="plain">${adjThisYear.map((a) => `<li>${Number(a.amount) > 0 ? '+' : '−'}${money(Math.abs(a.amount))} — ${esc(a.note)}</li>`).join('')}</ul></details>` : ''}
      </section>
      <section class="card">
        <h2>Request uniforms or equipment</h2>
        <p class="hint">One line per Galls item.</p>
        <form id="uo-form" autocomplete="off">
          ${others.length ? `<label class="uo-for">Order for<select id="uo-for"><option value="">Myself (request)</option>${others.map((x) =>
            `<option value="${esc(x.user_id)}">${esc(x.full_name || 'Unnamed')} (${money(Math.max(0, Number(x.balance)))} left)</option>`).join('')}</select></label>
          <p class="hint" id="uo-for-hint" hidden>For an order placed on paper or by phone. It’s saved as approved and taken out of their allowance right away.</p>` : ''}
          <div class="table-wrap"><table class="grid uo-lines">
            <thead><tr><th>Galls item # or link</th><th>Description</th><th>Size</th><th>Qty</th><th>Price each</th><th class="num">Total</th><th></th></tr></thead>
            <tbody id="uo-rows">${lineRow()}</tbody>
          </table></div>
          <div class="uo-foot"><button type="button" class="btn small" id="uo-add">+ Add another item</button>
            <p class="uo-total">Total: <strong id="uo-total">${money(0)}</strong> <span class="hint" id="uo-left">You have ${money(available)} available.</span></p></div>
          <label>Note (optional)<textarea name="note" rows="2" maxlength="1000"></textarea></label>
          <button class="btn primary" type="submit" id="uo-submit">Submit request</button>
        </form>
      </section>
      <section class="card"><h2>My requests</h2><div id="uo-mine">${uniformTable(ordersR.data, false)}</div></section>`;

    bindUniformButtons($('#uo-mine'), ordersR.data);
    const f = $('#uo-form');
    const readLines = () => $$('#uo-rows tr').map((tr) => ({
      item: $('.uo-item', tr).value.trim(), description: $('.uo-desc', tr).value.trim(), size: $('.uo-size', tr).value.trim(),
      qty: Number($('.uo-qty', tr).value), price: $('.uo-price', tr).value === '' ? null : Number($('.uo-price', tr).value)
    }));
    const recalc = () => {
      let total = 0;
      $$('#uo-rows tr').forEach((tr) => {
        const q = Number($('.uo-qty', tr).value) || 0, pr = Number($('.uo-price', tr).value) || 0;
        $('.uo-line', tr).textContent = q && pr ? money(q * pr) : '';
        total += q * pr;
      });
      total = Math.round(total * 100) / 100;
      $('#uo-total').textContent = money(total);
      const a = avail(), them = forId !== me();
      const over = total > a + 0.004;
      const left = $('#uo-left');
      left.textContent = over ? `That’s ${money(total - a)} more than the ${money(a)} ${them ? 'they have' : 'you have'} available.` : `${money(a - total)} left after this.`;
      left.classList.toggle('error-text', over);
      $('#uo-submit').disabled = over;
    };
    f.addEventListener('input', recalc);
    $('#uo-for')?.addEventListener('change', (e) => {
      forId = e.target.value || me();
      $('#uo-for-hint').hidden = forId === me();
      $('#uo-submit').textContent = forId === me() ? 'Submit request' : 'Save approved order';
      recalc();
    });
    if (state.uoFor && $('#uo-for') && others.some((x) => x.user_id === state.uoFor)) {
      $('#uo-for').value = state.uoFor;
      $('#uo-for').dispatchEvent(new Event('change'));
      $('#uo-for').scrollIntoView({ block: 'center' });
    }
    state.uoFor = null;
    $('#uo-add').onclick = () => { $('#uo-rows').insertAdjacentHTML('beforeend', lineRow()); $('#uo-rows tr:last-child .uo-item').focus(); };
    $('#uo-rows').addEventListener('click', (e) => {
      if (!e.target.closest('.uo-del')) return;
      if ($$('#uo-rows tr').length > 1) e.target.closest('tr').remove(); else $$('input', e.target.closest('tr')).forEach((i) => { i.value = i.classList.contains('uo-qty') ? 1 : ''; });
      recalc();
    });
    f.onsubmit = (e) => {
      e.preventDefault();
      withBusy($('#uo-submit'), async () => {
        const items = readLines().filter((x) => x.item || x.description || x.size || x.price != null);
        if (!items.length) throw new Error('Add at least one item.');
        for (const x of items) {
          if (!x.description) throw new Error('Each item needs a description.');
          if (!(x.qty >= 1 && x.qty <= 99 && Number.isInteger(x.qty))) throw new Error(`Check the quantity for “${x.description}” (1 to 99).`);
          if (!(x.price > 0)) throw new Error(`Enter the price for “${x.description}”.`);
        }
        const forOther = forId !== me();
        const { data: o, error } = await sb.from('uniform_orders').insert({
          ...(forOther ? { user_id: forId } : {}),
          items: items.map((x) => ({ ...x, price: x.price.toFixed(2) })), note: f.note.value.trim() || null
        }).select('id, total').single();
        if (error) throw error;
        if (forOther) {
          toast(`Order saved for ${bals.find((x) => x.user_id === forId)?.full_name || 'them'}. ${money(o.total)} taken out of their allowance.`);
        } else {
          notifyQuiet('uniform_request', o.id);
          toast('Request sent for approval.');
        }
        showView('uniforms');
      });
    };
    recalc();
  };

  // Email alert that shouldn't bother the person if it fails (the request is saved either way)
  async function notifyQuiet(type, id) {
    try {
      const { data, error } = await sb.functions.invoke('notify', { body: { type, id } });
      if (error) throw new Error(await functionError(error, 'notify'));
      if (data?.error) throw new Error(data.error);
    } catch (err) { console.warn('Email alert not sent:', err.message); }
  }

  /* ---------------- manager: approvals (only what's waiting) ---------------- */
  /* ---------------- manager: Admin home (what needs attention, and where everything is) ---------------- */
  views.adminhome = async (el) => {
    const people = await loadPeople();
    const approver = canApproveTimeOff();
    const count = (q) => q.then((r) => { if (r.error) throw r.error; return r.count || 0; });
    const [nTs, nTo, nUo, nPlace, toSign, { missing, missingCount }] = await Promise.all([
      count(sb.from('timesheets').select('id', { count: 'exact', head: true }).eq('status', 'submitted')),
      approver ? count(sb.from('time_off_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending')) : 0,
      approver && on('uniforms') ? count(sb.from('uniform_orders').select('id', { count: 'exact', head: true }).eq('status', 'pending')) : 0,
      on('uniforms') ? count(sb.from('uniform_orders').select('id', { count: 'exact', head: true }).eq('status', 'approved').is('ordered_at', null)) : 0,
      sb.from('timesheets').select('user_id, period_start').eq('status', 'needs_signature').then((r) => { if (r.error) throw r.error; return r.data; }),
      missingTimesheets(people)
    ]);
    const nApprove = nTs + nTo + nUo;
    const parts = [nTs && `${nTs} timesheet${nTs > 1 ? 's' : ''}`, nTo && `${nTo} time off`, nUo && `${nUo} uniform order${nUo > 1 ? 's' : ''}`].filter(Boolean);
    const names = (list) => list.slice(0, 3).map((x) => (x.full_name || personName(x.user_id) || '').split(' ')[0]).join(', ') + (list.length > 3 ? ` +${list.length - 3}` : '');
    const todo = [
      nApprove && ['review', '', nApprove, 'waiting for your approval', parts.join(' · '), 'Review'],
      missingCount && ['review', 'missing', missingCount, `${missingCount === 1 ? 'person hasn’t' : 'people haven’t'} submitted a timesheet`, `${names(missing.flatMap((g) => g.list))} · ${periodLabel(missing[0].p)}`, 'See who'],
      on('uniforms') && nPlace && ['uniadmin', '', nPlace, `uniform order${nPlace === 1 ? '' : 's'} to place with Galls`, 'Approved, not ordered yet', 'Open'],
      toSign.length && ['payroll', '', toSign.length, `fixed timesheet${toSign.length === 1 ? '' : 's'} waiting on a signature`, names(toSign), 'See']
    ].filter(Boolean);
    el.innerHTML = `
      <section class="card todo-card"><h2>Needs your attention</h2>
        ${todo.length ? `<ul class="todo">${todo.map(([view, scroll, n, what, sub, go]) => `<li><button type="button" class="todo-item" data-go="${view}"${scroll ? ` data-scroll="${scroll}"` : ''}>
          <span class="todo-n">${n}</span><span class="todo-t"><strong>${esc(what)}</strong><span>${esc(sub)}</span></span><span class="todo-go">${esc(go)} →</span></button></li>`).join('')}</ul>`
          : `<p class="todo-clear">${icon('check')}You’re all caught up. Nothing is waiting on you.</p>`}
      </section>
      <section class="card whos-off" id="whos-off">
        <div class="card-head"><h2>Who’s off</h2>
          <label class="wo-from">Two weeks starting<input type="date" id="wo-from" value="${isoDate(new Date())}"></label></div>
        <div id="wo-list"><div class="hint">Loading…</div></div>
      </section>
`;
    $$('[data-go]', el).forEach((b) => { b.onclick = () => { state.scrollTo = b.dataset.scroll || null; showView(b.dataset.go); window.scrollTo(0, 0); }; });
    const from = $('#wo-from');
    from.onchange = () => { if (from.value) whosOff($('#wo-list'), from.value); };
    whosOff($('#wo-list'), from.value);
  };

  // Work schedules, so "who's off" only lists days someone was scheduled to work.
  // A and B shifts work a 2-2-3 (Pitman) rotation, opposite each other; everyone else works Monday–Friday.
  // Where the rotation starts is worked out from recent A/B timesheets (or set as ROTATION_A_START in config.js).
  const PITMAN = [1, 1, 0, 0, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0];   // A shift, day 0–13 of the cycle
  const dayNum = (iso) => Math.round((parseDate(iso) - parseDate('2026-01-04')) / 86400000);
  const cycleDay = (iso, start) => (((dayNum(iso) - dayNum(start)) % 14) + 14) % 14;
  async function shiftRotation() {
    if (state.rotationStart !== undefined) return state.rotationStart;
    if (cfg.ROTATION_A_START) return (state.rotationStart = cfg.ROTATION_A_START);
    state.rotationStart = null;
    try {
      const people = Object.keys(state.people).length ? Object.values(state.people) : await loadPeople();
      const shiftOf = Object.fromEntries(people.filter((x) => x.shift === 'A' || x.shift === 'B').map((x) => [x.id, x.shift]));
      if (!Object.keys(shiftOf).length) return null;
      const since = isoDate(addDays(new Date(), -120));
      const { data, error } = await sb.from('timesheets').select('user_id, entries').in('user_id', Object.keys(shiftOf)).gte('period_start', since);
      if (error || !data) return null;
      // Regular (not special-duty) days worked by A and B people
      const worked = [];
      for (const t of data) for (const e of t.entries || []) if (e.date && Number(e.hours) > 0 && !e.duty_id) worked.push([e.date, shiftOf[t.user_id]]);
      if (worked.length < 10) return null;
      // Try each of the 14 possible starting days; keep the one that matches the most worked days
      let best = null, bestScore = -1;
      for (let k = 0; k < 14; k++) {
        const start = isoDate(addDays(parseDate('2026-01-04'), k));
        const score = worked.reduce((n, [iso, sh]) => n + (PITMAN[cycleDay(iso, start)] === (sh === 'A' ? 1 : 0) ? 1 : 0), 0);
        if (score > bestScore) { bestScore = score; best = start; }
      }
      if (bestScore / worked.length >= 0.8) state.rotationStart = best;   // only trust a clear match
    } catch (_) { /* fall back to showing every day */ }
    return state.rotationStart;
  }
  // Is this person scheduled to work that day? (null = don't know)
  function scheduledOn(id, iso, rotStart) {
    const p = state.people[id];
    if (!p) return null;
    if (p.shift === 'A' || p.shift === 'B') return rotStart ? PITMAN[cycleDay(iso, rotStart)] === (p.shift === 'A' ? 1 : 0) : null;
    const dow = parseDate(iso).getDay();
    return dow >= 1 && dow <= 5;
  }
  // The days of a time-off request someone was scheduled to work. If none of them are (e.g. a traded shift), all of its days.
  function offDays(r, rotStart) {
    const days = [];
    for (let d = parseDate(r.start_date); isoDate(d) <= r.end_date; d = addDays(d, 1)) days.push(isoDate(d));
    const work = days.filter((iso) => scheduledOn(r.user_id, iso, rotStart) !== false);
    return work.length ? work : days;
  }

  // Who's off: approved (and still-pending) time off for each day of a two-week stretch, so nobody has to dig through requests
  const OFF_DAYS = 14;
  async function whosOff(box, fromIso) {
    const toIso = isoDate(addDays(parseDate(fromIso), OFF_DAYS - 1));
    const { data, error } = await sb.from('time_off_requests').select('id, user_id, type, start_date, end_date, hours, status')
      .in('status', ['approved', 'pending']).neq('type', 'comp_earned').lte('start_date', toIso).gte('end_date', fromIso);
    if (!box.isConnected) return;
    if (error) { box.innerHTML = `<p class="error-text">${esc(error.message)}</p>`; return; }
    const rot = await shiftRotation();
    const offOn = Object.fromEntries((data || []).map((r) => [r.id, new Set(offDays(r, rot))]));
    const today = isoDate(new Date());
    const offLabel = (r) => r.type === 'comp' ? 'Comp' : typeLabel(r.type);
    const days = [...Array(OFF_DAYS)].map((_, i) => isoDate(addDays(parseDate(fromIso), i))).map((iso) => ({
      iso, list: (data || []).filter((r) => offOn[r.id].has(iso))
        .sort((a, b) => (a.status === 'pending') - (b.status === 'pending') || personName(a.user_id).localeCompare(personName(b.user_id)))
    }));
    const any = days.some((x) => x.list.length);
    box.innerHTML = !any ? `<p class="hint" style="margin:0">Nobody is off ${esc(fmtShort(fromIso))} – ${esc(fmtShort(toIso))}.</p>` : `<ul class="wo-days">${days.map(({ iso, list }) => `
      <li class="wo-day${iso === today ? ' wo-today' : ''}${list.length ? '' : ' wo-none'}">
        <div class="wo-date"><strong>${iso === today ? 'Today' : esc(fmtDay(iso))}</strong> ${esc(monthDay(iso))}</div>
        <div class="wo-people">${list.length ? list.map((r) => `<button type="button" class="wo-chip${r.status === 'pending' ? ' pending' : ''}" data-wo="${r.id}"
          title="${esc(dateRange(r.start_date, r.end_date))}">${esc(personName(r.user_id, 'Unknown'))} <span>${esc(offLabel(r))}${r.status === 'pending' ? ' · pending' : ''}</span></button>`).join('')
          : '<span class="hint">No one off</span>'}</div>
      </li>`).join('')}</ul>
      <p class="hint wo-key">Approved vacation, sick and comp time, on the days each person was scheduled to work${rot ? '' : '. A and B shift requests show on every day until there are enough recent timesheets to tell which days each shift works'}. Pending requests are shown dashed. Tap a name to open the request.</p>`;
    $$('[data-wo]', box).forEach((b) => { b.onclick = () => openOffRequest(b.dataset.wo); });
  }
  async function openOffRequest(id) {
    const { data: r, error } = await sb.from('time_off_requests').select('*').eq('id', id).single();
    if (error) return toast(error.message, true);
    openTimeOff(r);
  }

  // Who still owes a timesheet: last pay period (once it's over), and the current one on its last day
  async function missingTimesheets(people) {
    const cur = currentPeriod(), prev = previousPeriod(), today = isoDate(new Date());
    const due = [...(prev !== cur ? [prev] : []), ...(periodEnd(cur) === today ? [cur] : [])];
    const dueTs = due.length ? await sb.from('timesheets').select('user_id, period_start, status').in('period_start', due) : { data: [] };
    if (dueTs.error) throw dueTs.error;
    const missing = due.map((p) => {
      const status = Object.fromEntries(dueTs.data.filter((t) => t.period_start === p).map((t) => [t.user_id, t.status]));
      const joinedBy = (x) => !x.created_at || isoDate(new Date(x.created_at)) <= periodEnd(p);   // not people who started after it
      // (a timesheet a manager fixed that only needs the employee's signature isn't listed as missing)
      const list = people.filter((x) => x.active !== false && !x.no_timesheet && joinedBy(x) && !['submitted', 'approved', 'needs_signature'].includes(status[x.id]))
        .map((x) => ({ ...x, sentBack: status[x.id] === 'rejected' }));
      return { p, list };
    }).filter((g) => g.list.length);
    return { missing, missingCount: missing.reduce((n, g) => n + g.list.length, 0), today };
  }

  views.review = async (el) => {
    const people = await loadPeople();
    const [ts, to, uo, { missing, missingCount, today }] = await Promise.all([
      sb.from('timesheets').select('*').eq('status', 'submitted').order('period_start'),
      sb.from('time_off_requests').select('*').eq('status', 'pending').order('start_date'),
      on('uniforms') ? sb.from('uniform_orders').select('*').eq('status', 'pending').order('created_at') : { data: [] },
      missingTimesheets(people)
    ]);
    for (const r of [ts, to, uo]) if (r.error) throw r.error;
    const toBulk = to.data.filter((r) => canDecide(r) && r.type !== 'comp_earned').length > 1;
    el.innerHTML = `
      ${missingCount ? `<section class="card" id="missing"><h2>Haven’t submitted a timesheet <span class="count">${missingCount}</span></h2>
        ${missing.map(({ p, list }) => `<h3 class="due-period">${esc(periodLabel(p))} <span class="muted">${periodEnd(p) === today ? 'due today' : `was due ${esc(fmtShort(periodEnd(p)))}`}</span></h3>
          <div class="due-people">${list.map((x) => `<button type="button" class="chip chip-btn ${x.sentBack ? '' : 'muted-chip'}" data-person="${esc(x.id)}" title="${x.sentBack ? 'Sent back, not resubmitted yet' : 'Not submitted'}: open their profile to fill it out for them">${esc(x.full_name || x.email)}${x.id === me() ? ' (you)' : ''}${x.sentBack ? ' (sent back)' : ''}</button>`).join(' ')}</div>`).join('')}
        <p class="hint">Tap a name to open their profile, where you can fill it out for them.</p>
      </section>` : ''}
      <section class="card"><div class="card-head"><h2>Timesheets awaiting approval <span class="count">${ts.data.length}</span></h2>
          ${ts.data.length > 1 ? '<button type="button" class="btn small" id="ts-bulk" disabled>Approve and lock selected</button>' : ''}</div>
        <div id="ts-pending">${ts.data.length ? timesheetTable(ts.data, true, ts.data.length > 1, true) : '<p class="muted">Nothing waiting.</p>'}</div>
        ${ts.data.length > 1 ? '<p class="hint">Tick the ones you’ve checked to approve them together. Open one to read it or send it back.</p>' : ''}
        <p class="hint desk-only">On a computer: <kbd>j</kbd> and <kbd>k</kbd> move through the lists, <kbd>Enter</kbd> opens one, <kbd>?</kbd> shows all shortcuts.</p></section>
      <section class="card"><div class="card-head"><h2>Time off awaiting approval <span class="count">${to.data.length}</span></h2>
          ${toBulk ? '<button type="button" class="btn small" id="to-bulk" disabled>Approve selected</button>' : ''}</div>
        ${timeOffApprovers().length ? `<p class="hint">Approved or denied by ${esc(approverNames())}.</p>` : ''}
        <div id="to-pending">${to.data.length ? timeOffTable(to.data, true, toBulk, true) : '<p class="muted">Nothing waiting.</p>'}</div>
        ${toBulk ? '<p class="hint">Tick the ones you’ve checked to approve them together. Open one to see the details or deny it. Comp earned is always opened one at a time.</p>' : ''}</section>
      ${on('uniforms') ? `<section class="card"><h2>Uniform orders awaiting approval <span class="count">${uo.data.length}</span></h2>
        <div id="uo-pending">${uo.data.length ? uniformTable(uo.data, true) : '<p class="muted">Nothing waiting.</p>'}</div></section>` : ''}`;
    bindTimesheetButtons($('#ts-pending'), ts.data, ts.data);
    $$('#missing [data-person]').forEach((b) => { b.onclick = () => openProfile(b.dataset.person); });
    bindTimeOffBulk(el, to.data);
    if ($('#ts-bulk')) {
      const picked = () => $$('.ts-pick:checked').map((c) => c.value);
      const sync = () => { const n = picked().length; $('#ts-bulk').disabled = !n; $('#ts-bulk').textContent = n ? `Approve and lock ${n}` : 'Approve and lock selected'; $('#ts-pick-all').checked = n === ts.data.length; };
      $$('.ts-pick').forEach((c) => c.addEventListener('change', sync));
      $('#ts-pick-all').addEventListener('change', (e) => { $$('.ts-pick').forEach((c) => { c.checked = e.target.checked; }); sync(); });
      $('#ts-bulk').onclick = (e) => withBusy(e.target, async () => {
        const ids = picked(); if (!ids.length) return;
        const names = ts.data.filter((t) => ids.includes(t.id)).map((t) => personName(t.user_id, 'Unknown'));
        if (!(await askConfirm({ title: `Approve and lock ${ids.length} timesheet${ids.length === 1 ? '' : 's'}?`, body: `<p>${esc(names.join(', '))}. Approved timesheets are locked.</p>`, ok: 'Approve and lock' }))) return;
        const { error } = await sb.from('timesheets').update({ status: 'approved', manager_note: null }).in('id', ids).eq('status', 'submitted');
        if (error) throw error;
        toast(`Approved ${ids.length} timesheet${ids.length === 1 ? '' : 's'}.`);
        showView('review');
      });
    }
    bindTimeOffButtons($('#to-pending'), to.data);
    if ($('#uo-pending')) bindUniformButtons($('#uo-pending'), uo.data);
    if (state.scrollTo) { $(`#${state.scrollTo}`)?.scrollIntoView(); state.scrollTo = null; }
  };

  /* ---------------- manager: uniforms (orders to place, allowances) ---------------- */
  views.uniadmin = async (el) => {
    await loadPeople();
    const [uBals, uOpen, uDone] = await Promise.all([
      uniformBalances(),
      // approved orders still to place with Galls or still to arrive
      sb.from('uniform_orders').select('*').eq('status', 'approved').is('received_at', null).order('reviewed_at'),
      sb.from('uniform_orders').select('*').neq('status', 'pending').order('created_at', { ascending: false }).limit(25)
    ]);
    for (const r of [uOpen, uDone]) if (r.error) throw r.error;
    const uRows = uBals.filter((b) => b.active !== false);
    const nameBtn = (id, name) => `<button type="button" class="btn-link name-link" data-person="${esc(id)}">${esc(name || personName(id))}</button>`;
    el.innerHTML = `
      <section class="card"><h2>Approved orders to place or receive <span class="count${uOpen.data.length ? '' : ' muted-count'}">${uOpen.data.length}</span></h2>
        <div id="uo-open">${uOpen.data.length ? uniformTable(uOpen.data, true) : '<p class="muted">Nothing to place or receive.</p>'}</div>
        <p class="hint">Requests waiting for approval are on Approvals. To enter an order for someone, use their profile (Enter an order).</p></section>
      <section class="card"><h2>Recent orders</h2><div id="uo-done">${uniformTable(uDone.data, true)}</div></section>
      <section class="card">
        <details class="fold">
          <summary><h2>Allowances</h2></summary>
          <p class="muted">${esc(fyLabel(uBals[0]?.fy_start))}. Everyone gets ${money(uBals[0]?.allowance ?? 500)}, reset every October 1. Click a name to adjust it on their profile.</p>
          <div class="table-wrap"><table class="list">
            <thead><tr><th>Name</th><th class="num">Left</th><th class="num">Spent</th><th class="num">Waiting</th><th class="num">Adjusted</th></tr></thead>
            <tbody>${uRows.map((b) => `<tr><td>${nameBtn(b.user_id, b.full_name)}</td>
              <td class="num"><strong>${money(b.balance)}</strong></td><td class="num">${money(b.spent)}</td>
              <td class="num">${Number(b.pending) ? money(b.pending) : '—'}</td><td class="num">${Number(b.adjusted) ? money(b.adjusted) : '—'}</td></tr>`).join('')}</tbody>
          </table></div>
          <button class="btn small" id="uo-csv" type="button">Download CSV</button>
        </details>
      </section>`;
    bindUniformButtons($('#uo-open'), uOpen.data);
    bindUniformButtons($('#uo-done'), uDone.data);
    $('#uo-csv').onclick = () => downloadCSV(`uniform-allowance-${localToday()}.csv`, [
      ['Name', 'Allowance year starts', 'Allowance', 'Adjusted', 'Spent (approved)', 'Waiting for approval', 'Left'],
      ...uRows.map((b) => [b.full_name, b.fy_start, Number(b.allowance), Number(b.adjusted), Number(b.spent), Number(b.pending), Number(b.balance)])
    ]);
  };

  /* ---------------- manager: payroll ---------------- */
  views.payroll = async (el) => {
    await Promise.all([loadPeople(), loadDuties()]);
    const dutyNames = [...new Set(state.duties.map((d) => d.name).concat(LEGACY_HOURS.map(([, name]) => name)))].sort();
    const [tsDone, toDone] = await Promise.all([
      sb.from('timesheets').select('*').neq('status', 'submitted').order('period_start', { ascending: false }).limit(25),
      sb.from('time_off_requests').select('*').neq('status', 'pending').order('start_date', { ascending: false }).limit(25)
    ]);
    for (const r of [tsDone, toDone]) if (r.error) throw r.error;

    el.innerHTML = `
      <section class="card"><h2>Print or export a pay period</h2>
        <form id="exp" class="row end">
          <label>Pay period${periodSelect('exp-period', previousPeriod())}</label>
          <label>Include<select id="exp-status"><option value="approved">Approved only</option><option value="all">All statuses</option></select></label>
          <label>Special duty<select id="exp-duty"><option value="">All timesheets</option>${dutyNames.map((n) => `<option value="${esc(n)}">Only ${esc(n)}</option>`).join('')}</select></label>
          <label>CSV layout<select id="exp-layout"><option value="summary">One row per person</option><option value="daily">One row per day</option></select></label>
        </form>
        <div class="readiness" id="exp-ready" aria-live="polite"><span class="hint">Checking who’s in…</span></div>
        <div class="actions">
          <button class="btn primary" id="exp-print">Print all timesheets</button>
          <button class="btn" id="exp-csv">Download CSV</button>
        </div></section>
      <section class="card"><h2>Recent timesheets</h2><div id="ts-done">${timesheetTable(tsDone.data, true)}</div>
        <p class="hint">Everything for one person is on their profile under People.</p></section>
      <section class="card"><h2>Recent time off</h2><div id="to-done">${timeOffTable(toDone.data, true)}</div></section>`;

    bindTimesheetButtons($('#ts-done'), tsDone.data);
    bindTimeOffButtons($('#to-done'), toDone.data);

    async function fetchPeriod() {
      const p = $('#exp-period').value;
      let q = sb.from('timesheets').select('*').eq('period_start', p);
      if ($('#exp-status').value === 'approved') q = q.eq('status', 'approved');
      const { data, error } = await q;
      if (error) throw error;
      // Only the timesheets with hours on the chosen special duty (e.g. Traffic OT)
      const duty = $('#exp-duty').value;
      const rows = duty ? data.filter((t) => dutyLines(t).some((d) => d.name === duty && d.hours > 0)) : data;
      if (!rows.length) throw new Error(`No ${$('#exp-status').value === 'approved' ? 'approved ' : ''}timesheets${duty ? ` with ${duty} hours` : ''} for ${periodLabel(p)}.`);
      rows.sort((a, b) => personName(a.user_id).localeCompare(personName(b.user_id)));
      return { p, data: rows, duty };
    }

    // Who's in for the chosen pay period, so an export never quietly leaves anyone out
    let ready = null;
    async function checkReady() {
      const p = $('#exp-period').value, box = $('#exp-ready');
      const { data, error } = await sb.from('timesheets').select('user_id, status').eq('period_start', p);
      if (!box.isConnected || $('#exp-period').value !== p) return;
      if (error) { box.innerHTML = ''; ready = null; return; }
      const st = Object.fromEntries(data.map((t) => [t.user_id, t.status]));
      const joinedBy = (x) => !x.created_at || isoDate(new Date(x.created_at)) <= periodEnd(p);
      const due = Object.values(state.people).filter((x) => x.active !== false && !x.no_timesheet && joinedBy(x));
      const group = (fn) => due.filter((x) => fn(st[x.id]));
      ready = { p, approved: group((s) => s === 'approved'), waiting: group((s) => s === 'submitted'),
        other: group((s) => s === 'needs_signature' || s === 'rejected'), missing: group((s) => !s) };
      const part = (list, label, cls) => list.length ? `<span class="rd ${cls}"><strong>${list.length}</strong> ${label}</span>` : '';
      const notIn = ready.waiting.length + ready.other.length + ready.missing.length;
      box.innerHTML = `<div class="rd-line">${part(ready.approved, 'approved', 'rd-ok')}${part(ready.waiting, 'waiting for approval', 'rd-wait')}${part(ready.other, 'sent back or waiting on a signature', 'rd-wait')}${part(ready.missing, 'not submitted', 'rd-miss')}</div>
        ${notIn ? `<div class="hint">Not approved yet: ${esc([...ready.waiting, ...ready.other, ...ready.missing].map((x) => x.full_name || x.email).join(', '))}${ready.waiting.length ? ' · <button type="button" class="btn-link" id="rd-go">Go to Approvals</button>' : ''}</div>`
          : '<div class="hint">Everyone’s timesheet is approved for this pay period.</div>'}`;
      $('#rd-go')?.addEventListener('click', () => showView('review'));
    }
    // Before printing or exporting "Approved only" for an incomplete period, say who's left out
    async function okToExport() {
      const p = $('#exp-period').value, duty = $('#exp-duty').value;
      const names = (list) => esc(list.map((x) => x.full_name || x.email || personName(x.user_id, 'Unknown')).join(', '));
      if ($('#exp-status').value === 'all') {
        if (!ready || ready.p !== p) return true;
        const un = [...ready.waiting, ...ready.other];
        if (!un.length) return true;
        return askConfirm({ title: `This includes ${un.length} timesheet${un.length === 1 ? ' that isn’t' : 's that aren’t'} approved`, ok: 'Include them', cancel: 'Go back',
          body: `<p>${names(un)}. The Status column shows which ones. To send payroll approved hours only, choose <strong>Approved only</strong>.</p>` });
      }
      if (duty) {
        const { data, error } = await sb.from('timesheets').select('*').eq('period_start', p).neq('status', 'approved');
        if (error) return true;
        const out = data.filter((t) => dutyLines(t).some((d) => d.name === duty && d.hours > 0));
        if (!out.length) return true;
        return askConfirm({ title: `${out.length} ${duty} timesheet${out.length === 1 ? ' isn’t' : 's aren’t'} approved yet`, ok: 'Continue without them', cancel: 'Go back',
          body: `<p>${names(out)} ${out.length === 1 ? 'has' : 'have'} ${esc(duty)} hours on a timesheet that isn’t approved, so ${out.length === 1 ? 'it isn’t' : 'they aren’t'} included. People who haven’t submitted yet aren’t counted here.</p>` });
      }
      if (!ready || ready.p !== p) return true;
      const out = [...ready.waiting, ...ready.other, ...ready.missing];
      if (!out.length) return true;
      return askConfirm({ title: `${out.length} ${out.length === 1 ? 'person isn’t' : 'people aren’t'} included`, ok: 'Continue without them', cancel: 'Go back',
        body: `<p>Only approved timesheets are included. Not approved yet: ${esc(out.map((x) => x.full_name || x.email).join(', '))}.</p>` });
    }
    $('#exp-period').addEventListener('change', checkReady);
    checkReady();

    $('#exp').onsubmit = (e) => e.preventDefault();
    $('#exp-print').onclick = (e) => withBusy(e.target, async () => {
      if (!(await okToExport())) return;
      const { p, data, duty } = await fetchPeriod();
      openManySheets(data, `Pay period ${periodLabel(p)}${duty ? ` — ${duty}` : ''}`);
    });
    $('#exp-csv').onclick = (e) => withBusy(e.target, async () => {
      if (!(await okToExport())) return;
      const { p, data, duty } = await fetchPeriod();
      const extraHeads = EXTRA_HOURS.map(([, label]) => label.replace(/^Total /, ''));
      const extraVals = (t) => EXTRA_HOURS.map(([k]) => Number(t[k] || 0));
      let rows;
      if ($('#exp-layout').value === 'summary') {
        // one column per special duty that shows up in this pay period
        const dutyNames = [...new Set(data.flatMap((t) => dutyLines(t).filter((d) => d.hours > 0).map((d) => d.name)))];
        rows = [['Employee', 'Email', 'Period start', 'Period end', 'Hours worked', ...extraHeads, ...dutyNames, 'Comp earned (over cap)', 'Total to be paid', 'Status', 'Signed by', 'Signed at']];
        for (const t of data) {
          const lines = dutyLines(t);
          const dutyVals = dutyNames.map((n) => lines.filter((d) => d.name === n).reduce((a, d) => a + d.hours, 0));
          rows.push([personName(t.user_id), state.people[t.user_id]?.email || '', t.period_start, periodEnd(t.period_start),
            Number(t.total_hours), ...extraVals(t), ...dutyVals, Number(t.cap_comp_hours || 0), Number(t.total_paid_hours), t.status, t.signed_name, t.signed_at]);
        }
      } else {
        rows = [['Employee', 'Email', 'Date', 'Time in', 'Time out', 'Hours', 'Type', 'Explanation', 'Status']];
        for (const t of data) {
          for (const en of t.entries || []) {
            const type = en.leave ? leaveName(en.leave) : en.duty_id ? ((t.duty_hours || []).find((d) => d.duty_id === en.duty_id)?.name || 'Special') : 'Regular';
            rows.push([personName(t.user_id), state.people[t.user_id]?.email || '', en.date,
              en.in, en.out, en.hours, type, en.explanation || '', t.status]);
          }
        }
      }
      const file = `timesheets_${p}_to_${periodEnd(p)}${duty ? '_' + duty.replace(/[^\w]+/g, '-') : ''}.csv`;
      downloadCSV(file, rows);
      toast(`Downloaded ${data.length} timesheet${data.length === 1 ? '' : 's'} for ${periodLabel(p)} as ${file}.`);
    });
  };

  // Turns a Supabase Edge Function error into a plain-English message
  async function functionError(error, name) {
    const res = error.context;
    if (res && typeof res.status === 'number') {
      let body = '';
      try { body = await res.clone().text(); } catch (_) { /* no body */ }
      let detail = body;
      try { const j = JSON.parse(body); detail = j.error || j.message || j.msg || body; } catch (_) { /* not JSON */ }
      if (res.status === 404) return `Supabase can’t find a function named “${name}”. Check it’s deployed with exactly that name.`;
      if (res.status === 401 && /jwt|authorization/i.test(detail)) return `Supabase blocked the request (“${detail}”). Turn off “Verify JWT” for the ${name} function.`;
      return `${detail || error.message} (status ${res.status})`;
    }
    // No response at all: network problem, wrong project URL, or function missing
    return `Couldn’t reach the “${name}” function (${error.message}). Check it’s deployed in the same Supabase project as SUPABASE_URL in config.js, and that “Verify JWT” is off.`;
  }

  /* ---------------- email alerts ---------------- */
  // Tells the "notify" Edge Function what happened; it looks up the details and sends the emails.
  // Never blocks the action itself — if alerts aren't set up yet, it says so once.
  let alertWarned = false;
  async function notify(type, id, extra = {}) {
    try {
      const { data, error } = await sb.functions.invoke('notify', { body: { type, id, ...extra } });
      if (error) throw new Error(await functionError(error, 'notify'));
      return data;
    } catch (err) {
      console.warn('Email alert not sent:', err.message);
      if (!alertWarned) { alertWarned = true; setTimeout(() => toast('Saved — but the email alert couldn’t be sent (see README: “Email alerts”).', true), 1200); }
    }
  }

  // Email the sheriff / chief deputy about a new time-off request. Quiet if it fails: the
  // request is saved and shows on their Approvals tab either way.
  async function alertApprovers(id) {
    try {
      const { data, error } = await sb.functions.invoke('timeoff-alert', { body: { id } });
      if (error) throw new Error(await functionError(error, 'timeoff-alert'));
      if (data?.error) throw new Error(data.error);
    } catch (err) { console.warn('Time-off alert not sent:', err.message); }
  }

  /* ---------------- shared: names, dates & times ---------------- */
  async function loadDirectory() {
    const { data, error } = await sb.rpc('people_directory');
    if (error) throw error;
    state.dir = Object.fromEntries((data || []).map((p) => [p.id, p]));
    return data || [];
  }
  const dirName = (id) => state.dir[id]?.full_name || state.people[id]?.full_name || 'Unknown';
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const fmtWhen = (s, e, allDay) => {
    const d = new Date(s);
    const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    if (allDay) return `${day} · All day`;
    if (!e) return `${day} · ${fmtTime(s)}`;
    const sameDay = isoDate(new Date(s)) === isoDate(new Date(e));
    return sameDay ? `${day} · ${fmtTime(s)} – ${fmtTime(e)}`
      : `${day} ${fmtTime(s)} – ${new Date(e).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${fmtTime(e)}`;
  };
  const toLocalInput = (ts) => { if (!ts) return ['', '']; const d = new Date(ts); return [isoDate(d), `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`]; };
  const fromLocalInput = (date, time) => date ? new Date(`${date}T${time || '00:00'}`).toISOString() : null;
  const multiline = (s) => esc(s || '').replace(/\n/g, '<br>');
  const EVENT_KINDS = [['training', 'Training'], ['court', 'Court'], ['holiday', 'Paid holiday'], ['other', 'Other']];
  const kindLabel = (k) => (k === 'personal' ? 'My event' : k === 'offduty' ? 'Off-duty' : (EVENT_KINDS.find(([x]) => x === k) || [k, k])[1]);
  // A personal event someone else shared with you shows as theirs
  const evLabel = (e) => (e.kind === 'personal' && e.owner_id && e.owner_id !== me() ? `${dirName(e.owner_id)}’s event` : kindLabel(e.kind));
  const shareText = (e, tagged) => !e.owner_id ? ''
    : e.owner_id !== me() ? `Shared by ${dirName(e.owner_id)}.`
    : e.for_everyone ? 'Shared with everyone.'
    : tagged.length ? `Shared with ${tagged.length === 1 ? dirName(tagged[0]) : tagged.length + ' people'}.` : 'Only you can see this.';
  function peoplePicker(list, selected = new Set()) {
    return `<div class="picker-tools"><button type="button" class="btn small" data-pick="all">Select all</button><button type="button" class="btn small" data-pick="none">Clear</button><span class="hint picker-count"></span></div>
    <div class="people-picker">${list.filter((p) => p.active !== false).map((p) =>
      `<label class="chip-check"><input type="checkbox" value="${p.id}" ${selected.has(p.id) ? 'checked' : ''}><span>${esc(p.full_name || 'Unnamed')}</span></label>`).join('')}</div>`;
  }

  /* ---------------- calendar & announcements ---------------- */
  views.calendar = async (el) => {
    const now = new Date();
    const m = state.month || new Date(now.getFullYear(), now.getMonth(), 1);
    state.month = m;
    const gridStart = addDays(m, -m.getDay());                    // Sunday before the 1st
    const gridEnd = addDays(gridStart, 42);
    const soonEnd = addDays(now, 15);
    const today = isoDate(now);

    const [people, ann, monthEv, soonEv] = await Promise.all([
      loadDirectory(),
      sb.from('announcements').select('*').or(`show_until.is.null,show_until.gte.${today}`)
        .order('pinned', { ascending: false }).order('created_at', { ascending: false }).limit(30),
      sb.from('events').select('*').gte('starts_at', gridStart.toISOString()).lt('starts_at', gridEnd.toISOString()).order('starts_at'),
      sb.from('events').select('*').gte('starts_at', new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString())
        .lt('starts_at', soonEnd.toISOString()).order('starts_at').limit(60)
    ]);
    for (const r of [ann, monthEv, soonEv]) if (r.error) throw r.error;
    const allEv = [...new Map([...monthEv.data, ...soonEv.data].map((e) => [e.id, e])).values()];
    const tags = {};
    if (allEv.length) {
      const { data, error } = await sb.from('event_people').select('event_id, user_id').in('event_id', allEv.map((e) => e.id));
      if (error) throw error;
      data.forEach((t) => (tags[t.event_id] ||= []).push(t.user_id));
    }
    // Off-duty jobs: shown while spots are open (and not past), or to the people approved to work them
    const jobFrom = new Date(Math.min(gridStart, new Date(now.getFullYear(), now.getMonth(), now.getDate())));
    const jobTo = new Date(Math.max(gridEnd, soonEnd));
    const jobsR = on('offduty') ? await sb.from('offduty_jobs').select('*').neq('status', 'cancelled')
      .gte('starts_at', jobFrom.toISOString()).lt('starts_at', jobTo.toISOString()).order('starts_at') : { data: [] };
    let jobEv = [];
    if (!jobsR.error && jobsR.data.length) {
      const reqR = await sb.from('offduty_requests').select('job_id, user_id, status').in('job_id', jobsR.data.map((j) => j.id));
      const reqs = reqR.error ? [] : reqR.data;
      jobEv = jobsR.data.map((j) => {
        const approved = reqs.filter((r) => r.job_id === j.id && r.status === 'approved');
        const left = Math.max(0, j.spots - approved.length);
        const mineJob = approved.some((r) => r.user_id === me());
        const open = j.status === 'open' && left > 0 && new Date(j.starts_at) > now;
        return (open || mineJob) && { id: `job:${j.id}`, kind: 'offduty', isJob: true, job: j, left, mineJob,
          title: j.title, starts_at: j.starts_at, ends_at: j.ends_at, all_day: false, location: j.location, details: j.details };
      }).filter(Boolean);
    }
    const inRange = (e, a, z) => new Date(e.starts_at) >= a && new Date(e.starts_at) < z;
    monthEv.data.push(...jobEv.filter((e) => inRange(e, gridStart, gridEnd)));
    soonEv.data.push(...jobEv.filter((e) => inRange(e, new Date(now.getFullYear(), now.getMonth(), now.getDate()), soonEnd)));
    soonEv.data.sort((x, y) => x.starts_at.localeCompare(y.starts_at));
    allEv.push(...jobEv);
    const mine = (e) => (e.isJob ? e.mineJob : e.owner_id === me() || (tags[e.id] || []).includes(me()));
    // Deputies only ever receive their own + "everyone" events (the database filters them).
    // Managers see all, and can switch to just their own.
    const justMine = isManager() && state.calMine;
    const show = (e) => !justMine || mine(e) || e.for_everyone;
    monthEv.data = monthEv.data.filter(show);
    soonEv.data = soonEv.data.filter(show);
    const byDay = {};
    monthEv.data.forEach((e) => (byDay[isoDate(new Date(e.starts_at))] ||= []).push(e));
    // holidays, then other all-day events, then by time
    Object.values(byDay).forEach((list) => list.sort((x, y) =>
      (y.kind === 'holiday') - (x.kind === 'holiday') || (y.all_day ? 1 : 0) - (x.all_day ? 1 : 0) || x.starts_at.localeCompare(y.starts_at)));

    // Managers also see who's off each day (approved and pending vacation, sick and comp)
    const offByDay = {};
    if (isManager() && !state.calMine) {
      const offR = await sb.from('time_off_requests').select('id, user_id, type, start_date, end_date, status')
        .in('status', ['approved', 'pending']).neq('type', 'comp_earned').lte('start_date', isoDate(addDays(gridEnd, -1))).gte('end_date', isoDate(gridStart));
      if (!offR.error) {
        if (!Object.keys(state.people).length) await loadPeople().catch(() => {});
        const rot = await shiftRotation();
        for (const r of offR.data) for (const iso of offDays(r, rot)) if (iso >= isoDate(gridStart) && iso < isoDate(gridEnd)) (offByDay[iso] ||= []).push(r);
        Object.values(offByDay).forEach((list) => list.sort((a, b) => (a.status === 'pending') - (b.status === 'pending') || personName(a.user_id).localeCompare(personName(b.user_id))));
      }
    }
    const firstName = (id) => (personName(id, 'Unknown').split(' ')[0]);
    const offLine = (iso) => {
      const list = offByDay[iso];
      if (!list) return '';
      const shown = list.slice(0, 2).map((r) => esc(firstName(r.user_id)) + (r.status === 'pending' ? '?' : '')).join(', ');
      return `<button class="cal-off" data-off="${iso}" title="Who’s off">Off: ${shown}${list.length > 2 ? ` +${list.length - 2}` : ''}</button>`;
    };

    const annCard = (x) => `<article class="ann ${x.pinned ? 'pinned' : ''} ann-${x.kind}">
        <div class="ann-head">
          ${x.kind === 'training' ? '<span class="tag tag-training">Training</span>' : ''}${x.pinned ? '<span class="tag tag-pin">Pinned</span>' : ''}
          <strong>${esc(x.title)}</strong>
          <span class="muted ann-date">${esc(fmtDate(isoDate(new Date(x.created_at))))}</span>
          ${isManager() ? `<button class="btn-link small-link" data-ann="${x.id}">Edit</button>` : ''}
        </div>
        ${x.body ? `<div class="ann-body">${multiline(x.body)}</div>` : ''}
      </article>`;
    const general = ann.data;   // training announcements (older posts) show here too, tagged
    const monthName = m.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

    el.innerHTML = `
      <section class="card">
        <div class="card-head"><h2>Announcements</h2>${isManager() ? '<button class="btn small primary" id="ann-new">Post announcement</button>' : ''}</div>
        ${general.length ? general.map(annCard).join('') : '<p class="muted">No announcements right now.</p>'}
      </section>

      <section class="card">
        <div class="card-head cal-head">
          <div class="cal-nav">
            <button class="btn small" id="cal-prev" aria-label="Previous month">‹</button>
            <h2>${esc(monthName)}</h2>
            <button class="btn small" id="cal-next" aria-label="Next month">›</button>
            <button class="btn small" id="cal-today">Today</button>
          </div>
          <div class="cal-legend">${isManager() && !state.calMine ? '<span class="lg"><span class="ev-dot ev-off"></span>Who’s off</span>' : ''}<span class="lg"><span class="ev-dot ev-training"></span>Training</span><span class="lg"><span class="ev-dot ev-court"></span>Court</span><span class="lg"><span class="ev-dot ev-holiday"></span>Holiday</span><span class="lg"><span class="ev-dot ev-other"></span>Other and my events</span>${on('offduty') ? '<span class="lg"><span class="ev-dot ev-offduty"></span>Off-duty jobs</span>' : ''}<span class="lg"><span class="mine-dot"></span>You’re on it</span></div>
          <div class="cal-tools">
            ${isManager() ? `<div class="seg-toggle" role="group" aria-label="Whose events">
              <button class="${state.calMine ? '' : 'on'}" data-calmine="0">Everyone’s</button><button class="${state.calMine ? 'on' : ''}" data-calmine="1">Just mine</button>
            </div>` : ''}
             <button class="btn small" id="my-ev-new" title="Your own event: keep it private or share it">Add my event</button>
            ${isManager() ? '<button class="btn small primary" id="ev-new">Add event</button>' : ''}</div>
        </div>
        <div class="cal-grid">
          ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="cal-dow">${d}</div>`).join('')}
          ${[...Array(42)].map((_, i) => {
            const d = addDays(gridStart, i); const iso = isoDate(d);
            const evs = byDay[iso] || [];
            return `<div class="cal-day ${d.getMonth() !== m.getMonth() ? 'other-month' : ''} ${iso === today ? 'is-today' : ''} ${evs.some(mine) ? 'has-mine' : ''}" data-day="${iso}">
              <div class="cal-num">${d.getDate()}${evs.some(mine) ? '<span class="mine-dot" title="You’re on an event this day"></span>' : ''}</div>
              ${offLine(iso)}
              ${evs.slice(0, 3).map((e) => `<button class="ev ev-${e.kind === 'personal' ? 'other' : e.kind} ${mine(e) ? 'ev-is-mine' : ''}" data-ev="${e.id}" title="${esc(evLabel(e))}: ${esc(e.title)}${mine(e) ? ' (you’re on it)' : ''}">${mine(e) ? '<span class="mine-dot"></span>' : ''}${e.all_day ? '' : `<span class="ev-time">${esc(fmtTime(e.starts_at).replace(':00', '').replace(' ', '').toLowerCase())}</span> `}${esc(e.title)}</button>`).join('')}
              ${evs.length > 3 ? `<button class="ev-more" data-more="${iso}">+${evs.length - 3} more</button>` : ''}
            </div>`;
          }).join('')}
        </div>
        <p class="hint cal-tap-hint">Tap a day to see what’s on it. A ringed dot is an event you’re on.</p>
      </section>

      <section class="card">
        <h2>${isManager() && !state.calMine ? 'Coming up (next 15 days)' : 'Coming up for you (next 15 days)'}</h2>
                ${soonEv.data.length ? `<ul class="agenda">${soonEv.data.map((e) => `<li class="${mine(e) ? 'is-mine' : ''}">
            <button class="agenda-item" data-ev="${e.id}">
              <span class="tag tag-${e.kind}">${esc(evLabel(e))}</span>
              <span class="agenda-title">${esc(e.title)}${mine(e) && !e.owner_id ? ' <span class="tag tag-mine">You</span>' : ''}${e.isJob && !e.mineJob ? ` <span class="muted">${e.left} spot${e.left === 1 ? '' : 's'} open</span>` : ''}${e.for_everyone ? ' <span class="tag">Everyone</span>' : ''}</span>
              <span class="muted agenda-when">${esc(fmtWhen(e.starts_at, e.ends_at, e.all_day))}${e.location ? ` · ${esc(e.location)}` : ''}</span>
            </button></li>`).join('')}</ul>` : '<p class="muted">Nothing scheduled.</p>'}
      </section>`;

    const evById = Object.fromEntries(allEv.map((e) => [e.id, e]));
    $$('[data-ev]', el).forEach((b) => { b.onclick = () => openEvent(evById[b.dataset.ev], tags[b.dataset.ev] || [], people); });
    $$('[data-more]', el).forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); openDay(b.dataset.more, byDay[b.dataset.more], tags, people, offByDay[b.dataset.more]); }; });
    $$('[data-off]', el).forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); openDay(b.dataset.off, byDay[b.dataset.off] || [], tags, people, offByDay[b.dataset.off]); }; });
    // On phones the events are just colored bars, so tapping anywhere in a day opens that day
    $$('.cal-day', el).forEach((d) => {
      d.onclick = (ev) => {
        const evs = byDay[d.dataset.day], offs = offByDay[d.dataset.day];
        if ((!evs && !offs) || !window.matchMedia('(max-width: 760px)').matches) return;
        ev.preventDefault(); ev.stopPropagation();
        openDay(d.dataset.day, evs || [], tags, people, offs);
      };
    });
    $('#cal-prev').onclick = () => { state.month = new Date(m.getFullYear(), m.getMonth() - 1, 1); showView('calendar'); };
    $('#cal-next').onclick = () => { state.month = new Date(m.getFullYear(), m.getMonth() + 1, 1); showView('calendar'); };
    $('#cal-today').onclick = () => { state.month = null; showView('calendar'); };
    $$('[data-calmine]', el).forEach((b) => { b.onclick = () => { state.calMine = b.dataset.calmine === '1'; showView('calendar'); }; });
    $('#my-ev-new').onclick = () => editPersonal({ starts_at: fromLocalInput(today, '09:00') });
    if (isManager()) {
      $('#ann-new').onclick = () => editAnnouncement({ kind: 'general' });
      $('#ev-new').onclick = () => editEvent({ kind: 'court', starts_at: null }, [], people);
      $$('[data-ann]', el).forEach((b) => { b.onclick = () => editAnnouncement(ann.data.find((x) => x.id === b.dataset.ann)); });
      $$('.cal-day', el).forEach((d) => {
        d.ondblclick = (e) => { if (e.target.closest('.ev')) return; editEvent({ kind: 'court', starts_at: fromLocalInput(d.dataset.day, '09:00') }, [], people); };
      });
    }
  };

  function openDay(iso, evs, tags, people, offs = []) {
    const offType = (r) => (r.type === 'comp' ? 'Comp' : typeLabel(r.type)) + (r.status === 'pending' ? ' · pending' : '');
    openModal(`<h2>${esc(fmtDate(iso))}</h2>
      ${offs?.length ? `<h3 class="day-off-h">Who’s off</h3><div class="wo-people day-off">${offs.map((r) => `<button type="button" class="wo-chip${r.status === 'pending' ? ' pending' : ''}" data-wo="${r.id}"
        title="${esc(dateRange(r.start_date, r.end_date))}">${esc(personName(r.user_id, 'Unknown'))} <span>${esc(offType(r))}</span></button>`).join('')}</div>` : ''}
      ${evs.length ? `${offs?.length ? '<h3 class="day-off-h">Events</h3>' : ''}<ul class="agenda">${evs.map((e) => `<li>
      <button class="agenda-item" data-ev="${e.id}"><span class="tag tag-${e.kind}">${esc(evLabel(e))}</span>
      <span class="agenda-title">${esc(e.title)}</span><span class="muted agenda-when">${esc(fmtWhen(e.starts_at, e.ends_at, e.all_day))}</span></button></li>`).join('')}</ul>` : ''}
      <div class="actions"><button class="btn small" id="day-my-ev">Add my event this day</button></div>`);
    $$('#modal-body [data-wo]').forEach((b) => { b.onclick = () => openOffRequest(b.dataset.wo); });
    $$('#modal-body [data-ev]').forEach((b) => { b.onclick = () => openEvent(evs.find((e) => e.id === b.dataset.ev), tags[b.dataset.ev] || [], people); });
    $('#day-my-ev').onclick = () => editPersonal({ starts_at: fromLocalInput(iso, '09:00') });
  }

  function openEvent(e, tagged, people) {
    if (e.isJob) return openJobPeek(e);
    const names = tagged.map(dirName).sort();
    openModal(`
      <div class="doc">
        <span class="tag tag-${e.kind}">${esc(evLabel(e))}</span>${e.for_everyone ? ' <span class="tag">Everyone</span>' : ''}${e.owner_id ? ` <span class="muted">${esc(shareText(e, tagged))}</span>` : ''}
        <h2 style="margin-top:.4rem">${esc(e.title)}</h2>
        <dl class="details">
          <dt>When</dt><dd>${esc(fmtWhen(e.starts_at, e.ends_at, e.all_day))}</dd>
          ${e.kind === 'holiday' ? `<dt>Paid</dt><dd>${hrs(e.holiday_hours ?? 8)} hours (added to timesheets automatically)</dd>` : ''}
          ${e.location ? `<dt>Where</dt><dd>${esc(e.location)}</dd>` : ''}
          ${names.length ? `<dt>${e.kind === 'court' ? 'Deputies' : e.owner_id ? 'Shared with' : 'People'}</dt><dd>${names.map((n) => `<span class="chip ${tagged.includes(me()) && n === dirName(me()) ? '' : 'muted-chip'}">${esc(n)}</span>`).join(' ')}</dd>` : ''}
          ${e.details ? `<dt>Details</dt><dd>${multiline(e.details)}</dd>` : ''}
        </dl>
        <div class="actions">
          <button class="btn primary" id="ev-ics" type="button">Add to my calendar</button>
          ${(e.owner_id ? e.owner_id === me() : isManager()) ? '<button class="btn" id="ev-edit">Edit</button>' : ''}
        </div>
      </div>`);
    $('#ev-ics').onclick = (ev) => withBusy(ev.currentTarget, () => addToPhoneCalendar(e));
    $('#ev-edit')?.addEventListener('click', () => (e.owner_id ? editPersonal(e, tagged) : editEvent(e, tagged, people)));
  }

  // "Add to my calendar": a standard calendar file (.ics) that the phone's or computer's calendar
  // app opens, with its own reminder (1 hour before; 9 AM the day before for all-day events).
  function icsFor(e) {
    const pad = (n) => String(n).padStart(2, '0');
    const utc = (ts) => { const d = new Date(ts); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`; };
    const day = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    const text = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const fold = (line) => { const out = []; let l = line; while (l.length > 60) { out.push(l.slice(0, 60)); l = ' ' + l.slice(60); } out.push(l); return out.join('\r\n'); };
    const when = e.all_day
      ? [`DTSTART;VALUE=DATE:${day(new Date(e.starts_at))}`, `DTEND;VALUE=DATE:${day(addDays(new Date(e.ends_at || e.starts_at), 1))}`]
      : [`DTSTART:${utc(e.starts_at)}`, `DTEND:${utc(e.ends_at || new Date(new Date(e.starts_at).getTime() + 3600000))}`];
    const title = e.kind === 'court' ? `Court: ${e.title}` : e.title;
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CCSO//Employee Portal//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VEVENT', `UID:${e.id}@${location.hostname || 'ccsoportal.com'}`, `DTSTAMP:${utc(new Date())}`, ...when,
      `SUMMARY:${text(title)}`, e.location ? `LOCATION:${text(e.location)}` : '', e.details ? `DESCRIPTION:${text(e.details)}` : '',
      'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${text(title)}`, e.all_day ? 'TRIGGER:-PT15H' : 'TRIGGER:-PT1H', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR'].filter(Boolean).map(fold).join('\r\n') + '\r\n';
  }
  async function addToPhoneCalendar(e) {
    // iPhone / iPad: Safari only offers "Add to Calendar" for a calendar file loaded from a real web
    // address, so get a 10-minute pass for this event and open the event-ics function with it
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      const { data: t, error } = await sb.rpc('calendar_ticket', { p_kind: e.isJob ? 'job' : 'event', p_id: e.isJob ? (e.job?.id || e.id) : e.id });
      if (error) throw new Error('Couldn’t add it to your calendar right now. Try again in a moment.');
      location.href = `${cfg.SUPABASE_URL}/functions/v1/event-ics?t=${encodeURIComponent(t)}`;
      return;
    }
    // Computers and Android: download the calendar file, which opens in the calendar app
    const ics = icsFor(e);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
    a.download = `${(e.title || 'event').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'event'}.ics`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // An off-duty job on the calendar: details, and a way to the Off-Duty Jobs tab to request it
  function openJobPeek(e) {
    const j = e.job;
    openModal(`
      <div class="doc">
        <span class="tag tag-offduty">Off-duty job</span>${e.mineJob ? ' <span class="tag tag-mine">You’re working it</span>' : ''}
        <h2 style="margin-top:.4rem">${esc(j.title)}</h2>
        <dl class="details">
          <dt>When</dt><dd>${esc(fmtWhen(j.starts_at, j.ends_at, false))}</dd>
          ${j.location ? `<dt>Where</dt><dd>${esc(j.location)}</dd>` : ''}
          ${j.pay ? `<dt>Pay</dt><dd>${esc(j.pay)}</dd>` : ''}
          <dt>Spots</dt><dd>${e.left ? `${e.left} of ${j.spots} open` : `All ${j.spots} filled`}</dd>
          ${j.details ? `<dt>Details</dt><dd>${multiline(j.details)}</dd>` : ''}
        </dl>
        <div class="actions">
          <button class="btn primary" id="go-offduty" type="button">${e.mineJob ? 'View on Off-Duty Jobs' : 'Request it on Off-Duty Jobs'}</button>
          ${e.mineJob ? '<button class="btn" id="ev-ics" type="button">Add to my calendar</button>' : ''}
        </div>
      </div>`);
    $('#go-offduty').onclick = () => { closeModal(); showView('offduty'); };
    $('#ev-ics')?.addEventListener('click', (ev) => withBusy(ev.currentTarget, () => addToPhoneCalendar({ ...e, id: j.id, title: `Off-duty: ${j.title}` })));
  }

  // A personal event: private, shared with everyone, or shared with picked people (the database
  // enforces who sees it; only the owner can change it). No emails.
  function editPersonal(e, tagged = []) {
    const [sd, st] = toLocalInput(e.starts_at);
    const [ed, et] = toLocalInput(e.ends_at);
    const share = e.for_everyone ? 'everyone' : tagged.length ? 'pick' : 'me';
    const others = Object.values(state.dir).filter((x) => x.id !== me()).sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));
    openModal(`
      <h2>${e.id ? 'Edit my event' : 'Add my event'}</h2>
      <form id="pe-form" autocomplete="off">
        <label>Title<input name="title" required maxlength="200" value="${esc(e.title || '')}" placeholder="e.g. Training, Vacation, To-Do, etc."></label>
        <label class="check"><input type="checkbox" name="all_day" ${e.all_day ? 'checked' : ''}><span>All day</span></label>
        <div class="row">
          <label>Date<input type="date" name="sd" required value="${sd}"></label>
          <label class="time-f">Start time<input type="time" name="st" value="${e.all_day ? '' : st || '09:00'}"></label>
          <label>End date<input type="date" name="ed" value="${e.id ? ed : ''}"></label>
          <label class="time-f">End time<input type="time" name="et" value="${e.all_day ? '' : et}"></label>
        </div>
        <label>Location<input name="location" value="${esc(e.location || '')}"></label>
        <label>Notes<textarea name="details" rows="3">${esc(e.details || '')}</textarea></label>
        <fieldset class="person-set">
          <legend>Who can see this</legend>
          <label class="check"><input type="radio" name="share" value="me" ${share === 'me' ? 'checked' : ''}><span>Only me</span></label>
          <label class="check"><input type="radio" name="share" value="everyone" ${share === 'everyone' ? 'checked' : ''}><span>Everyone</span></label>
          <label class="check"><input type="radio" name="share" value="pick" ${share === 'pick' ? 'checked' : ''}><span>Pick people</span></label>
          <div id="pe-pick" ${share === 'pick' ? '' : 'hidden'}>${peoplePicker(others, new Set(tagged))}</div>
          <p class="hint">Others see it on their calendar with your name. Only you can change or delete it.</p>
        </fieldset>
        <div class="actions">
          <button class="btn primary" type="submit">${e.id ? 'Save' : 'Add to my calendar'}</button>
          ${e.id ? '<button class="btn danger" type="button" id="pe-del">Delete</button>' : ''}
        </div>
      </form>`);
    const f = $('#pe-form');
    const pick = $('#pe-pick');
    const count = () => { $('.picker-count', pick).textContent = `${$$('.people-picker input:checked', pick).length} picked`; };
    $$('[data-pick]', pick).forEach((b) => { b.onclick = () => { $$('.people-picker input', pick).forEach((c) => { c.checked = b.dataset.pick === 'all'; }); count(); }; });
    pick.addEventListener('change', count); count();
    $$('input[name=share]', f).forEach((r) => { r.onchange = () => { $('#pe-pick').hidden = f.share.value !== 'pick'; }; });
    const syncAllDay = () => { $$('.time-f', f).forEach((l) => l.classList.toggle('hidden', f.all_day.checked)); };
    f.all_day.onchange = syncAllDay; syncAllDay();
    f.onsubmit = (ev) => {
      ev.preventDefault();
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const allDay = f.all_day.checked;
        const row = {
          title: f.title.value.trim(), all_day: allDay,
          starts_at: fromLocalInput(f.sd.value, allDay ? '00:00' : f.st.value),
          ends_at: f.ed.value || (!allDay && f.et.value) ? fromLocalInput(f.ed.value || f.sd.value, allDay ? '23:59' : (f.et.value || f.st.value)) : null,
          location: f.location.value.trim() || null, details: f.details.value.trim() || null
        };
        if (!row.title) throw new Error('Give it a title.');
        if (row.ends_at && row.ends_at < row.starts_at) throw new Error('The end is before the start.');
        const mode = f.share.value;
        const picked = mode === 'pick' ? $$('#pe-pick input[type=checkbox]:checked').map((c) => c.value) : [];
        if (mode === 'pick' && !picked.length) throw new Error('Pick at least one person, or choose Only me.');
        row.for_everyone = mode === 'everyone';
        const r = e.id
          ? await sb.from('events').update({ ...row, updated_at: new Date().toISOString() }).eq('id', e.id).select('id').single()
          : await sb.from('events').insert({ ...row, kind: 'personal', owner_id: me(), created_by: me() }).select('id').single();
        if (r.error) throw r.error;
        // who it's shared with
        const id = r.data.id;
        const drop = tagged.filter((u) => !picked.includes(u)), add = picked.filter((u) => !tagged.includes(u));
        if (drop.length) { const d = await sb.from('event_people').delete().eq('event_id', id).in('user_id', drop); if (d.error) throw d.error; }
        if (add.length) { const a = await sb.from('event_people').insert(add.map((user_id) => ({ event_id: id, user_id }))); if (a.error) throw a.error; }
        closeModal();
        toast(e.id ? 'Saved.' : mode === 'me' ? 'Added to your calendar.' : 'Added and shared.');
        showView('calendar');
      });
    };
    $('#pe-del')?.addEventListener('click', async (ev) => {
      if (!(await askConfirm({ title: 'Delete this event?', ok: 'Delete', danger: true }))) return;
      withBusy(ev.currentTarget, async () => {
        const r = await sb.from('events').delete().eq('id', e.id);
        if (r.error) throw r.error;
        closeModal();
        toast('Deleted.');
        showView('calendar');
      });
    });
  }

  function editEvent(e, tagged, people) {
    const [sd, st] = toLocalInput(e.starts_at);
    const [ed, et] = toLocalInput(e.ends_at);
    openModal(`
      <h2>${e.id ? 'Edit event' : 'Add event'}</h2>
      <form id="ev-form" autocomplete="off">
        <div class="row">
          <label class="narrow-role">Type<select name="kind">${EVENT_KINDS.map(([k, l]) => `<option value="${k}" ${k === e.kind ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label>Title<input name="title" required value="${esc(e.title || '')}" placeholder="e.g. Circuit/District Court, Firearms qualification, etc."></label>
        </div>
        <label class="check not-holiday"><input type="checkbox" name="all_day" ${e.all_day ? 'checked' : ''}><span>All day</span></label>
        <div class="holiday-only notice"><label style="margin:0">Paid holiday hours<input type="number" name="holiday_hours" min="0" max="24" step="0.25" value="${e.holiday_hours ?? 8}" style="max-width:110px"></label>
          <p class="hint" style="margin:.4rem 0 0">Shows on everyone’s calendar. These hours are filled in automatically as Holiday Hours on timesheets for that pay period (deputies can adjust before signing).</p></div>
        <div class="row">
          <label>Date<input type="date" name="sd" required value="${sd}"></label>
          <label class="time-f">Start time<input type="time" name="st" value="${e.all_day ? '' : st || '09:00'}"></label>
          <label>End date<input type="date" name="ed" value="${ed}"></label>
          <label class="time-f">End time<input type="time" name="et" value="${e.all_day ? '' : et}"></label>
        </div>
        <p class="hint" style="margin-top:-.5rem">For court, use the case number in the title, not names.</p>
        <label>Location<input name="location" value="${esc(e.location || '')}" placeholder="e.g. Courthouse, Courtroom B"></label>
        <label>Details<textarea name="details" rows="3">${esc(e.details || '')}</textarea></label>
        <div class="not-holiday">
        <label class="check"><input type="checkbox" name="for_everyone" ${e.for_everyone ? 'checked' : ''}><span><strong>Show to everyone</strong> (office-wide training, meeting…)</span></label>
        <label>Deputies on this (court subpoena, required training…)</label>
        ${peoplePicker(people, new Set(tagged))}
        <p class="hint" id="ev-vis"></p>
        </div>
        <label class="check not-everyone-email"><input type="checkbox" name="email_people" checked><span>Email the deputies on this (when added, or if the time or place changes)</span></label>
        <label class="check everyone-email"><input type="checkbox" name="email_all" checked><span><strong>Email everyone about this</strong> (when added, or if the date, time or place changes)</span></label>
        <div class="actions">
          <button class="btn primary" type="submit">${e.id ? 'Save' : 'Add to calendar'}</button>
          ${e.id ? '<button class="btn danger" type="button" id="ev-del">Delete</button>' : ''}
        </div>
      </form>`);
    const f = $('#ev-form');
    const isHoliday = () => f.kind.value === 'holiday';
    const syncAllDay = () => { $$('.time-f', f).forEach((l) => l.classList.toggle('hidden', f.all_day.checked || isHoliday())); };
    const syncKind = () => {
      $$('.holiday-only', f).forEach((x) => x.classList.toggle('hidden', !isHoliday()));
      $$('.not-holiday', f).forEach((x) => x.classList.toggle('hidden', isHoliday()));
      if (isHoliday() && !f.title.value.trim()) f.title.placeholder = 'e.g. Labor Day';
      syncAllDay();   // (changing Type also fires the form's change event, which refreshes the email boxes)
    };
    f.all_day.onchange = syncAllDay; f.kind.addEventListener('change', syncKind); syncKind();
    $$('[data-pick]', f).forEach((b) => {
      b.onclick = () => {
        $$('.people-picker input', f).forEach((c) => { c.checked = b.dataset.pick === 'all'; });
        syncVis();
      };
    });
    const syncVis = () => {
      const all = f.for_everyone.checked && !isHoliday();   // paid holidays never email
      $$('.everyone-email', f).forEach((x) => x.classList.toggle('hidden', !all));
      $$('.not-everyone-email', f).forEach((x) => x.classList.toggle('hidden', isHoliday() || (all && !$$('.people-picker input:checked', f).length)));
      const n = $$('.people-picker input:checked', f).length;
      $('.picker-count', f).textContent = `${n} of ${$$('.people-picker input', f).length} selected`;
      $('#ev-vis').textContent = f.for_everyone.checked ? 'Everyone will see this on their calendar.'
        : n ? `Only the ${n === 1 ? 'deputy' : `${n} deputies`} checked (and managers) will see this.`
        : 'Nobody is checked — only managers will see this. Check deputies or “Show to everyone”.';
    };
    f.addEventListener('change', syncVis); syncVis();
    f.onsubmit = (ev) => {
      ev.preventDefault();
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const allDay = f.all_day.checked || isHoliday();
        const row = {
          kind: f.kind.value, title: f.title.value.trim(), all_day: allDay, for_everyone: f.for_everyone.checked || isHoliday(),
          holiday_hours: isHoliday() ? (Number(f.holiday_hours.value) || 0) : 8,
          starts_at: fromLocalInput(f.sd.value, allDay ? '00:00' : f.st.value),
          ends_at: f.ed.value || (!allDay && f.et.value) ? fromLocalInput(f.ed.value || f.sd.value, allDay ? '23:59' : (f.et.value || f.st.value)) : null,
          location: f.location.value.trim() || null, details: f.details.value.trim() || null
        };
        if (row.ends_at && row.ends_at < row.starts_at) throw new Error('The end is before the start.');
        let id = e.id;
        if (id) {
          const r = await sb.from('events').update({ ...row, updated_at: new Date().toISOString() }).eq('id', id);
          if (r.error) throw r.error;
        } else {
          const r = await sb.from('events').insert({ ...row, created_by: me() }).select('id').single();
          if (r.error) throw r.error;
          id = r.data.id;
        }
        const want = new Set(isHoliday() ? [] : $$('.people-picker input:checked', f).map((c) => c.value));
        const had = new Set(tagged);
        const add = [...want].filter((u) => !had.has(u)), del = [...had].filter((u) => !want.has(u));
        if (add.length) { const r = await sb.from('event_people').insert(add.map((user_id) => ({ event_id: id, user_id }))); if (r.error) throw r.error; }
        if (del.length) { const r = await sb.from('event_people').delete().eq('event_id', id).in('user_id', del); if (r.error) throw r.error; }
        const moved = e.id && (row.starts_at !== new Date(e.starts_at).toISOString() || (row.ends_at || null) !== (e.ends_at ? new Date(e.ends_at).toISOString() : null)
          || row.all_day !== !!e.all_day || (row.location || null) !== (e.location || null));
        if (isHoliday()) {
          // paid holidays: no emails
        } else if (row.for_everyone && f.email_all.checked) {
          // everyone gets it (this covers the tagged deputies too, so no second email)
          if (!e.id || !e.for_everyone) notify('event_tagged', id, { everyone: true });   // new, or just switched to "everyone"
          else if (moved) notify('event_changed', id, { everyone: true });
        } else if (f.email_people.checked && !isHoliday()) {
          if (add.length) notify('event_tagged', id, { user_ids: add });
          if (moved && [...want].some((u) => had.has(u))) notify('event_changed', id, { exclude_ids: add });
        }
        closeModal(); toast('Saved to calendar.');
        state.month = new Date(new Date(row.starts_at).getFullYear(), new Date(row.starts_at).getMonth(), 1);
        showView('calendar');
      });
    };
    if (e.id) $('#ev-del').onclick = async (btn) => {
      if (!(await askConfirm({ title: `Delete “${e.title}” from the calendar?`, ok: 'Delete', danger: true }))) return;
      const tellAll = e.for_everyone && e.kind !== 'holiday' && await askConfirm({ title: 'Email everyone that it was removed?', ok: 'Delete and email everyone', cancel: 'Delete without emailing' });
      withBusy(btn.target, async () => {
        if (tellAll) await notify('event_deleted', e.id, { everyone: true });
        else if (tagged.length && !e.for_everyone && e.kind !== 'holiday') await notify('event_deleted', e.id);
        const r = await sb.from('events').delete().eq('id', e.id);
        if (r.error) throw r.error;
        closeModal(); toast('Deleted.'); showView('calendar');
      });
    };
  }

  function editAnnouncement(x) {
    openModal(`
      <h2>${x.id ? 'Edit' : 'Post'} announcement</h2>
      <form id="ann-form" autocomplete="off">
        <div class="row">
          <input type="hidden" name="kind" value="${esc(x.kind || 'general')}">
          <label>Title<input name="title" required value="${esc(x.title || '')}"></label>
        </div>
        <label>Message<textarea name="body" rows="6">${esc(x.body || '')}</textarea></label>
        <div class="row">
          <label>Show until (optional)<input type="date" name="show_until" value="${esc(x.show_until || '')}"></label>
          <label class="check" style="align-self:center"><input type="checkbox" name="pinned" ${x.pinned ? 'checked' : ''}><span>Pin to the top</span></label>
        </div>
        ${x.id ? '' : '<label class="check"><input type="checkbox" name="email_all"><span>Also email this to everyone</span></label>'}
        <p class="hint">Trainings, court dates and holidays go on the calendar with <strong>Add event</strong>.</p>
        <div class="actions">
          <button class="btn primary" type="submit">${x.id ? 'Save' : 'Post'}</button>
          ${x.id ? '<button class="btn danger" type="button" id="ann-del">Delete</button>' : ''}
        </div>
      </form>`);
    const f = $('#ann-form');
    f.onsubmit = (ev) => {
      ev.preventDefault();
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const row = { kind: f.kind.value, title: f.title.value.trim(), body: f.body.value.trim(),
          show_until: f.show_until.value || null, pinned: f.pinned.checked };
        const r = x.id
          ? await sb.from('announcements').update({ ...row, updated_at: new Date().toISOString() }).eq('id', x.id)
          : await sb.from('announcements').insert({ ...row, posted_by: me() }).select('id').single();
        if (r.error) throw r.error;
        if (!x.id && f.email_all?.checked) notify('announcement', r.data.id);
        closeModal(); toast(x.id ? 'Saved.' : 'Posted.'); showView('calendar');
      });
    };
    if (x.id) $('#ann-del').onclick = async (btn) => {
      if (!(await askConfirm({ title: 'Delete this announcement?', ok: 'Delete', danger: true }))) return;
      withBusy(btn.target, async () => {
        const r = await sb.from('announcements').delete().eq('id', x.id);
        if (r.error) throw r.error;
        closeModal(); toast('Deleted.'); showView('calendar');
      });
    };
  }

  /* ---------------- info ---------------- */
  // Reference info for everyone; managers keep it up to date. Each row's fields live in info_rows.data.
  // field: [key, label, input type, required]
  const INFO_SECTIONS = {
    // On-call weeks run Wednesday through the following Tuesday; pick any day and it's set to that week
    oncall: { one: 'on-call week', fields: [['name', 'Investigator', 'text', true], ['start', 'Week of', 'date', true], ['notes', 'Notes', 'text']] },
    // District court settings (section 'court'): felony cases go by arrest-date range; misdemeanors pick a date within 60 days of arrest
    felony: { section: 'court', kind: 'felony', one: 'felony court setting', fields: [['from', 'Arrested from', 'date', true], ['to', 'Arrested through', 'date', true],
      ['date', 'Court date', 'date', true], ['time', 'Time', 'time'], ['notes', 'Notes', 'text']] },
    misd: { section: 'court', kind: 'misd', one: 'misdemeanor court date', fields: [['date', 'Court date', 'date', true], ['time', 'Time', 'time'], ['notes', 'Notes', 'text']] },
    // Bond schedule (section 'bond'): charges grouped by category, in the order set by `sort`, plus rules shown above it
    bond: { one: 'charge', fields: [['category', 'Group', 'text'], ['charge', 'Charge', 'text', true], ['class', 'Class', 'text'], ['amount', 'Bond', 'text', true],
      ['notes', 'Conditions', 'text']] },
    bondrule: { section: 'bond', kind: 'rule', one: 'bond rule', fields: [['text', 'Rule', 'textarea', true]] },
    doc: { one: 'form or document', fields: [['title', 'Title', 'text', true], ['url', 'Link', 'url', true], ['notes', 'Notes', 'text']] }
  };
  const MISD_DAYS = 60;   // misdemeanor cases are set within 60 days of arrest
  const infoSpecKey = (r) => r.section === 'court' ? (r.data?.kind === 'misd' ? 'misd' : 'felony')
    : r.section === 'bond' && r.data?.kind === 'rule' ? 'bondrule' : r.section;
  const courtDay = (iso) => iso ? `${fmtDay(iso)} ${fmtShort(iso)}` : '';
  const courtTime = (t) => t ? new Date(`2000-01-01T${t}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const safeUrl = (u) => /^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '';
  const oncallWed = (iso) => { const x = parseDate(iso.slice(0, 10)); return isoDate(addDays(x, -((x.getDay() + 4) % 7))); };   // Wednesday of that week
  const oncallDay = (iso) => iso ? `${fmtDay(iso.slice(0, 10))} ${monthDay(iso.slice(0, 10))}` : '';
  const oncallRange = (start) => `${oncallDay(start)} – ${oncallDay(isoDate(addDays(parseDate(start), 6)))}`;

  views.info = async (el) => {
    const [rowsR] = await Promise.all([
      sb.from('info_rows').select('*'),
      loadDirectory().catch(() => [])
    ]);
    if (rowsR.error) throw rowsR.error;
    const rows = rowsR.data || [];
    const by = (sec) => rows.filter((r) => r.section === sec);
    const d = (r, k) => String(r.data?.[k] ?? '');
    const byText = (k) => (a, b) => d(a, k).localeCompare(d(b, k), undefined, { numeric: true, sensitivity: 'base' });
    const mgr = isManager();
    const now = new Date(), today = isoDate(now);

    // Each week covers start (a Wednesday) through end (the Tuesday after), all day
    const sd = (r) => d(r, 'start').slice(0, 10), ed = (r) => d(r, 'end').slice(0, 10);
    const oncall = by('oncall').sort(byText('start'));
    const onNow = oncall.find((r) => sd(r) <= today && today <= ed(r));
    const nextUp = oncall.find((r) => sd(r) > today);
    const oncallUpcoming = oncall.filter((r) => ed(r) >= today);
    const oncallPast = oncall.filter((r) => ed(r) < today).reverse().slice(0, 10);
    const court = by('court').sort((a, b) => d(a, 'date').localeCompare(d(b, 'date')));
    const felony = court.filter((r) => d(r, 'kind') !== 'misd'), misd = court.filter((r) => d(r, 'kind') === 'misd');
    const upcoming = (list) => list.filter((r) => d(r, 'date') >= today);
    const past = (list) => list.filter((r) => d(r, 'date') < today).reverse();
    const nextCourt = upcoming(court)[0];
    const bySort = (a, b) => (a.sort || 0) - (b.sort || 0) || d(a, 'charge').localeCompare(d(b, 'charge'));
    // Groups stay in the order they first appear; a charge added later to a group shows at the end of that group
    const bondRows = by('bond').filter((r) => d(r, 'kind') !== 'rule');
    const catOrder = {};
    bondRows.forEach((r) => { const c = d(r, 'category'); catOrder[c] = Math.min(catOrder[c] ?? Infinity, r.sort || 0); });
    const bonds = bondRows.sort((a, b) => catOrder[d(a, 'category')] - catOrder[d(b, 'category')] || bySort(a, b)), bondRules = by('bond').filter((r) => d(r, 'kind') === 'rule').sort(bySort);
    const bondAmount = (r) => /no bond/i.test(d(r, 'amount')) ? '<span class="nobond">No bond</span>' : esc(d(r, 'amount'));
    const bondTable = () => {
      if (!bonds.length) return table(['Charge', 'Class', 'Bond', 'Conditions'], [], () => '', 'No bonds listed yet.');
      const cols = 4 + (mgr ? 1 : 0);
      let html = '', group = null;
      for (const r of bonds) {
        if (d(r, 'category') !== group) { group = d(r, 'category'); if (group) html += `<tr class="info-group"><td colspan="${cols}">${esc(group)}</td></tr>`; }
        html += `<tr data-info-row="${r.id}"><td><strong>${esc(d(r, 'charge'))}</strong></td><td>${esc(d(r, 'class'))}</td><td>${bondAmount(r)}</td><td>${esc(d(r, 'notes'))}</td>${editCell(r)}</tr>`;
      }
      return `<div class="table-wrap"><table class="list info-table bond-table"><thead><tr><th>Charge</th><th>Class</th><th>Bond</th><th>Conditions</th>${editHead}</tr></thead><tbody>${html}</tbody></table></div>`;
    };
    const docs = by('doc').sort(byText('title'));

    const updated = (...secs) => {
      const last = rows.filter((r) => secs.includes(r.section)).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
      if (!last) return '';
      const who = last.updated_by ? dirName(last.updated_by) : '';
      return `<p class="hint info-updated">Updated ${esc(fmtDate(isoDate(new Date(last.updated_at))))}${who && who !== 'Unknown' ? ` by ${esc(who)}` : ''}</p>`;
    };
    const addBtn = (sec, label) => mgr ? `<button type="button" class="btn small" data-info-add="${sec}">${label}</button>` : '';
    const editCell = (r) => mgr ? `<td class="info-edit"><button type="button" class="btn-link" data-info-edit="${r.id}" aria-label="Edit">✎ Edit</button></td>` : '';
    const editHead = mgr ? '<th></th>' : '';
    const none = (cols, msg) => `<tr><td colspan="${cols + (mgr ? 1 : 0)}" class="hint">${msg}</td></tr>`;
    const table = (heads, list, cells, empty, cls = '') => `<div class="table-wrap"><table class="list info-table ${cls}">
      <thead><tr>${heads.map((h) => `<th>${h}</th>`).join('')}${editHead}</tr></thead>
      <tbody>${list.length ? list.map((r) => `<tr data-info-row="${r.id}"${r === onNow ? ' class="info-now"' : ''}>${cells(r)}${editCell(r)}</tr>`).join('') : none(heads.length, empty)}</tbody>
    </table></div>`;
    const searchable = (r) => esc(Object.entries(r.data || {}).filter(([k]) => k !== 'category').map(([, x]) => x).join(' ').toLowerCase());

    const oncallCells = (r) => `<td><strong>${esc(d(r, 'name'))}</strong>${r === onNow ? ' <span class="chip">On call now</span>' : ''}</td>
      <td>${esc(oncallDay(d(r, 'start')))}</td><td>${esc(oncallDay(d(r, 'end')))}</td><td>${esc(d(r, 'notes'))}</td>`;
    const felonyCells = (r) => `<td>${esc(fmtShort(d(r, 'from')))} – ${esc(fmtShort(d(r, 'to')))}</td>
      <td><strong>${esc(courtDay(d(r, 'date')))}</strong>${r === nextCourt ? ' <span class="chip">Next</span>' : ''}</td><td>${esc(courtTime(d(r, 'time')))}</td><td>${esc(d(r, 'notes'))}</td>`;
    const misdCells = (r) => `<td><strong>${esc(courtDay(d(r, 'date')))}</strong>${r === nextCourt ? ' <span class="chip">Next</span>' : ''}</td><td>${esc(courtTime(d(r, 'time')))}</td><td>${esc(d(r, 'notes'))}</td>`;
    const FEL_HEAD = ['Arrest date between', 'Court date', 'Time', 'Notes'], MISD_HEAD = ['Court date', 'Time', 'Notes'];

    el.innerHTML = `
      <nav class="info-jump" aria-label="Jump to">
        <a href="#info-oncall">On call</a><a href="#info-court">Court</a><a href="#info-bonds">Bonds</a><a href="#info-docs">Forms</a>
      </nav>
      <section class="card info-now-card" id="info-oncall">
        <div class="card-head"><h2>Investigator on call</h2>${addBtn('oncall', '+ Add week')}</div>
        ${onNow ? `<div class="info-oncall-now">
            <div><div class="info-oncall-name">${esc(d(onNow, 'name'))}</div>
              <div class="hint" style="margin:0">On call through ${esc(oncallDay(d(onNow, 'end')))}${d(onNow, 'notes') ? ` · ${esc(d(onNow, 'notes'))}` : ''}</div></div>
          </div>` : `<p class="info-oncall-none">No one is on the schedule right now.${mgr ? ' Add a week below.' : ''}</p>`}
        ${nextUp ? `<p class="hint">Next: <strong>${esc(d(nextUp, 'name'))}</strong> starting ${esc(oncallDay(d(nextUp, 'start')))}</p>` : ''}
        <details class="fold" ${mgr ? 'open' : ''}><summary><h3>Schedule</h3></summary>
          ${table(['Investigator', 'From', 'To', 'Notes'], oncallUpcoming, oncallCells, 'Nothing scheduled yet.')}
          ${oncallPast.length ? `<details class="fold"><summary><h3>Past weeks</h3></summary>${table(['Investigator', 'From', 'To', 'Notes'], oncallPast, oncallCells, '')}</details>` : ''}
        </details>
        ${updated('oncall')}
      </section>
      <section class="card" id="info-court">
        <div class="card-head"><h2>District court settings</h2></div>
        <div class="court-find">
          <h3>Find the court date for an arrest</h3>
          <div class="court-find-row">
            <label>Arrest date<input type="date" id="cf-date" value="${today}"></label>
            <div class="cf-seg" role="group" aria-label="Case type">
              <button type="button" class="cf-btn on" data-cf="felony">Felony</button><button type="button" class="cf-btn" data-cf="misd">Misdemeanor</button>
            </div>
          </div>
          <div id="cf-out" class="court-find-out" aria-live="polite"></div>
        </div>
        <div class="card-head info-sub"><h3>Felony cases</h3>${addBtn('felony', '+ Add setting')}</div>
        ${table(FEL_HEAD, upcoming(felony), felonyCells, 'No upcoming felony court dates.')}
        ${past(felony).length ? `<details class="fold"><summary><h3>Earlier felony settings</h3></summary>${table(FEL_HEAD, past(felony), felonyCells, '')}</details>` : ''}
        <div class="card-head info-sub"><h3>Misdemeanor cases</h3>${addBtn('misd', '+ Add date')}</div>
        <p class="hint" style="margin-top:0">Misdemeanor cases should be set within ${MISD_DAYS} days of arrest.</p>
        ${table(MISD_HEAD, upcoming(misd), misdCells, 'No upcoming misdemeanor court dates.')}
        ${past(misd).length ? `<details class="fold"><summary><h3>Earlier misdemeanor dates</h3></summary>${table(MISD_HEAD, past(misd), misdCells, '')}</details>` : ''}
        ${updated('court')}
      </section>
      <section class="card" id="info-bonds">
        <div class="card-head"><h2>Bond schedule</h2>${addBtn('bond', '+ Add charge')}</div>
        ${bondRules.length || mgr ? `<div class="bond-rules"><ul>${bondRules.map((r) => `<li>${esc(d(r, 'text'))}${mgr ? ` <button type="button" class="btn-link" data-info-edit="${r.id}">✎ Edit</button>` : ''}</li>`).join('')}</ul>
          ${mgr ? addBtn('bondrule', '+ Add rule') : ''}</div>` : ''}
        <input type="search" class="info-search" data-for="info-bond-t" placeholder="Search charges (e.g. theft, DUI, assault)" aria-label="Search charges">
        <div id="info-bond-t">${bondTable()}</div>
        ${updated('bond')}
      </section>
      <section class="card" id="info-docs">
        <div class="card-head"><h2>Forms &amp; documents</h2>${addBtn('doc', '+ Add link')}</div>
        ${table(['Form', 'Notes'], docs, (r) => {
          const u = safeUrl(d(r, 'url'));
          return `<td>${u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer"><strong>${esc(d(r, 'title'))}</strong> ↗</a>` : `<strong>${esc(d(r, 'title'))}</strong>`}</td><td>${esc(d(r, 'notes'))}</td>`;
        }, 'No forms linked yet.')}
        ${updated('doc')}
      </section>`;

    // Search boxes filter their table as you type
    $$('.info-search', el).forEach((inp) => {
      inp.oninput = () => {
        const q = inp.value.trim().toLowerCase();
        $$(`#${inp.dataset.for} tbody tr[data-info-row]`, el).forEach((tr) => {
          const r = rows.find((x) => x.id === tr.dataset.infoRow);
          tr.hidden = !!q && !searchable(r).includes(esc(q));
        });
        // hide a group's heading when none of its charges match
        $$(`#${inp.dataset.for} tbody tr.info-group`, el).forEach((g) => {
          let n = g.nextElementSibling, any = false;
          while (n && !n.classList.contains('info-group')) { if (!n.hidden) any = true; n = n.nextElementSibling; }
          g.hidden = !any;
        });
      };
    });
    $$('.info-jump a', el).forEach((a) => {
      a.onclick = (e) => { e.preventDefault(); $(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    });
    // Court date lookup: felony → the setting whose arrest dates cover it; misdemeanor → dates within 60 days after the arrest
    let cfKind = 'felony';
    const findCourt = () => {
      const a = $('#cf-date').value, out = $('#cf-out');
      if (!a) { out.innerHTML = ''; return; }
      const when = (r) => `<strong>${esc(courtDay(d(r, 'date')))}</strong>${d(r, 'time') ? ` at ${esc(courtTime(d(r, 'time')))}` : ''}`;
      if (cfKind === 'felony') {
        const r = felony.find((x) => d(x, 'from') <= a && a <= d(x, 'to'));
        out.innerHTML = r ? `Felony court date: ${when(r)}${d(r, 'notes') ? ` <span class="hint">· ${esc(d(r, 'notes'))}</span>` : ''}`
          : '<span class="hint">No felony setting on the schedule covers that arrest date.</span>';
      } else {
        const last = isoDate(addDays(parseDate(a), MISD_DAYS));
        const fits = misd.filter((x) => d(x, 'date') > a && d(x, 'date') <= last);
        out.innerHTML = fits.length ? `Misdemeanor court ${fits.length > 1 ? 'dates' : 'date'} within ${MISD_DAYS} days (by ${esc(fmtShort(last))}): ${fits.map(when).join(' or ')}`
          : `<span class="hint">No misdemeanor date on the schedule is within ${MISD_DAYS} days of that arrest (by ${esc(fmtShort(last))}).</span>`;
      }
    };
    $('#cf-date').oninput = findCourt;
    $$('[data-cf]', el).forEach((b) => { b.onclick = () => { cfKind = b.dataset.cf; $$('[data-cf]', el).forEach((x) => x.classList.toggle('on', x === b)); findCourt(); }; });
    findCourt();
    if (!mgr) return;
    $$('[data-info-edit]', el).forEach((b) => { b.onclick = () => { const r = rows.find((x) => x.id === b.dataset.infoEdit); editInfo(infoSpecKey(r), { ...r, cats: Object.keys(catOrder).filter(Boolean) }); }; });
    $$('[data-info-add]', el).forEach((b) => {
      b.onclick = () => {
        const sec = b.dataset.infoAdd;
        const prefill = {};
        if (sec === 'oncall') {
          // The Wednesday after the last week on the schedule (or this week's Wednesday)
          const last = oncall[oncall.length - 1];
          prefill.start = last && ed(last) >= today ? isoDate(addDays(parseDate(sd(last)), 7)) : oncallWed(today);
        }
        // A new felony setting picks up the day after the last one's arrest dates
        if (sec === 'felony') { const last = felony[felony.length - 1]; prefill.time = '09:00'; if (last) prefill.from = isoDate(addDays(parseDate(d(last, 'to')), 1)); }
        const sorted = by(INFO_SECTIONS[sec].section || sec);
        editInfo(sec, { data: prefill, cats: Object.keys(catOrder).filter(Boolean), sort: sorted.reduce((m, x) => Math.max(m, x.sort || 0), 0) + 1 });
      };
    });
  };

  function editInfo(sec, r) {
    const spec = INFO_SECTIONS[sec];
    const v = (k) => esc(r.data?.[k] ?? '');
    const people = Object.values(state.dir).filter((p) => p.full_name).sort((a, b) => a.full_name.localeCompare(b.full_name));
    openModal(`
      <h2>${r.id ? 'Edit' : 'Add'} ${esc(spec.one)}</h2>
      <form id="info-form" autocomplete="off">
        ${spec.fields.map(([k, label, type, req]) => `<label>${esc(label)}${req ? '' : ' <span class="hint">(optional)</span>'}
          ${type === 'textarea' ? `<textarea name="${k}" rows="4" maxlength="1000" ${req ? 'required' : ''}>${v(k)}</textarea>`
          : `<input name="${k}" type="${type}" ${req ? 'required' : ''} maxlength="${type === 'url' ? 1000 : 300}" value="${v(k)}"
            ${sec === 'oncall' && k === 'name' ? 'list="info-people"' : sec === 'bond' && k === 'category' ? 'list="info-cats"' : ''} ${type === 'url' ? 'placeholder="https://…"' : ''}>`}</label>`).join('')}
        ${sec === 'bond' ? `<datalist id="info-cats">${[...new Set((r.cats || []))].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>` : ''}
        ${sec === 'oncall' ? `<p class="hint" id="info-week"></p><datalist id="info-people">${people.map((p) => `<option value="${esc(p.full_name)}">`).join('')}</datalist>` : ''}
        <div class="actions">
          <button class="btn primary" type="submit">Save</button>
          ${r.id ? '<button class="btn danger" type="button" id="info-del">Delete</button>' : ''}
        </div>
      </form>`);
    const f = $('#info-form');
    if (sec === 'oncall') {
      const show = () => { $('#info-week').textContent = f.start.value ? `On call ${oncallRange(oncallWed(f.start.value))} (Wednesday through Tuesday)` : 'Pick any day; the week runs Wednesday through Tuesday.'; };
      f.start.oninput = show; f.start.onchange = show; show();
    }
    f.onsubmit = (ev) => {
      ev.preventDefault();
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const data = {};
        spec.fields.forEach(([k]) => { const x = f[k].value.trim(); if (x) data[k] = x; });
        if (sec === 'oncall') { data.start = oncallWed(data.start); data.end = isoDate(addDays(parseDate(data.start), 6)); }
        if (sec === 'doc' && !safeUrl(data.url)) throw new Error('The link has to start with https://');
        if (spec.kind) data.kind = spec.kind;
        if (sec === 'felony' && data.to < data.from) throw new Error('“Arrested through” has to be on or after “Arrested from”.');
        const q = r.id ? sb.from('info_rows').update({ data }).eq('id', r.id) : sb.from('info_rows').insert({ section: spec.section || sec, data, sort: r.sort || 0 });
        const res = await q;
        if (res.error) throw res.error;
        closeModal(); toast('Saved.'); showView('info');
      });
    };
    if (r.id) $('#info-del').onclick = async (e) => {
      if (!(await askConfirm({ title: `Delete this ${spec.one}?`, ok: 'Delete', danger: true }))) return;
      withBusy(e.target, async () => {
        const res = await sb.from('info_rows').delete().eq('id', r.id);
        if (res.error) throw res.error;
        closeModal(); toast('Deleted.'); showView('info');
      });
    };
  }

  /* ---------------- off-duty jobs ---------------- */
  const REQ_LABEL = { requested: 'Requested', approved: 'Approved', declined: 'Declined', withdrawn: 'Withdrawn' };
  views.offduty = async (el) => {
    const since = addDays(new Date(), -1).toISOString();
    const [people, jobsR, reqR] = await Promise.all([
      loadDirectory(),
      sb.from('offduty_jobs').select('*').gte('starts_at', since).order('starts_at'),
      sb.from('offduty_requests').select('*')
    ]);
    if (jobsR.error) throw jobsR.error;
    if (reqR.error) throw reqR.error;
    const reqs = {};
    reqR.data.forEach((r) => (reqs[r.job_id] ||= []).push(r));
    const jobs = jobsR.data;
    const upcoming = jobs.filter((j) => j.status !== 'cancelled');

    const jobCard = (j) => {
      const rs = reqs[j.id] || [];
      const approved = rs.filter((r) => r.status === 'approved');
      const pending = rs.filter((r) => r.status === 'requested');
      const mineR = rs.find((r) => r.user_id === me());
      const full = approved.length >= j.spots;
      const past = new Date(j.starts_at) < new Date();
      let action = '';
      if (!mineR || mineR.status === 'withdrawn') {
        action = j.status === 'open' && !past ? `<button class="btn primary small" data-req="${j.id}">${full ? 'Request (waitlist)' : 'Request this job'}</button>` : '';
      } else if (mineR.status === 'requested' || mineR.status === 'approved') {
        action = `<button class="btn small" data-withdraw="${mineR.id}" data-approved="${mineR.status === 'approved' ? 1 : ''}">Withdraw</button>`;
      }
      return `<article class="job ${full ? 'is-full' : ''} ${j.status !== 'open' ? 'is-closed' : ''}">
        <div class="job-main">
          <div class="job-title"><strong>${esc(j.title)}</strong>
            ${j.status === 'closed' ? '<span class="tag">Closed</span>' : ''}${j.status === 'cancelled' ? '<span class="tag tag-danger">Cancelled</span>' : ''}
            ${mineR && mineR.status !== 'withdrawn' ? `<span class="badge badge-${mineR.status === 'requested' ? 'pending' : mineR.status === 'declined' ? 'denied' : 'approved'}">${REQ_LABEL[mineR.status]}</span>` : ''}</div>
          <div class="muted">${esc(fmtWhen(j.starts_at, j.ends_at, false))}${j.location ? ` · ${esc(j.location)}` : ''}${j.pay ? ` · <strong class="pay">${esc(j.pay)}</strong>` : ''}</div>
          ${j.details ? `<div class="job-details">${multiline(j.details)}</div>` : ''}
          <div class="job-spots"><span class="spots ${full ? 'full' : ''}">${full ? `All ${j.spots} spot${j.spots === 1 ? '' : 's'} filled` : `${j.spots - approved.length} of ${j.spots} spot${j.spots === 1 ? '' : 's'} open`}</span>
            ${approved.length ? ` · ${approved.map((r) => `<span class="chip muted-chip">${esc(dirName(r.user_id))}</span>`).join(' ')}` : ''}</div>
          ${isManager() && pending.length ? `<div class="job-requests"><strong>Requests (${pending.length}):</strong>
            ${pending.map((r) => `<div class="req-row"><span>${esc(dirName(r.user_id))}${r.note ? ` <span class="muted">— ${esc(r.note)}</span>` : ''} <span class="muted">· ${esc(fmtDateTime(r.created_at))}</span></span>
              ${canApproveTimeOff() ? `<span><button class="btn small primary" data-decide="${r.id}" data-to="approved" ${full ? 'disabled title="All spots are filled"' : ''}>Approve</button>
              <button class="btn small danger" data-decide="${r.id}" data-to="declined">Decline</button></span>` : ''}</div>`).join('')}</div>` : ''}
          ${isManager() && approved.length ? `<div class="job-requests muted-block">${approved.map((r) => `<div class="req-row"><span>✓ ${esc(dirName(r.user_id))}</span>${canApproveTimeOff() ? `<button class="btn-link small-link" data-decide="${r.id}" data-to="requested">Undo approval</button>` : ''}</div>`).join('')}</div>` : ''}
        </div>
        <div class="job-actions">${action}${isManager() ? `<button class="btn small" data-editjob="${j.id}">Edit</button>` : ''}</div>
      </article>`;
    };

    const myReqs = reqR.data.filter((r) => r.user_id === me() && r.status !== 'withdrawn');
    const jobById = Object.fromEntries(jobs.map((j) => [j.id, j]));

    el.innerHTML = `
      <section class="card">
        <div class="card-head"><h2>Off-duty jobs</h2>${isManager() ? '<button class="btn small primary" id="job-new">Post a job</button>' : ''}</div>
        <p class="hint">You’ll see “Approved” once you’re on a job.</p>
        ${upcoming.length ? upcoming.map(jobCard).join('') : '<p class="muted">No off-duty jobs posted right now.</p>'}
      </section>
      ${myReqs.length ? `<section class="card"><h2>My requests</h2>
        <div class="table-wrap"><table class="list"><thead><tr><th>Job</th><th>When</th><th>Status</th></tr></thead><tbody>
        ${myReqs.filter((r) => jobById[r.job_id]).map((r) => `<tr><td>${esc(jobById[r.job_id].title)}</td><td>${esc(fmtWhen(jobById[r.job_id].starts_at, jobById[r.job_id].ends_at, false))}</td>
          <td><span class="badge badge-${r.status === 'requested' ? 'pending' : r.status === 'declined' ? 'denied' : 'approved'}">${REQ_LABEL[r.status]}</span></td></tr>`).join('')}
        </tbody></table></div></section>` : ''}`;

    $$('[data-req]', el).forEach((b) => {
      b.onclick = () => {
        const note = prompt('Optional note for the manager (or leave blank):', '');
        if (note === null) return;
        withBusy(b, async () => {
          const existing = (reqs[b.dataset.req] || []).find((r) => r.user_id === me());
          const r = existing
            ? await sb.from('offduty_requests').update({ status: 'requested', note: note.trim() || null }).eq('id', existing.id).select('id').single()
            : await sb.from('offduty_requests').insert({ job_id: b.dataset.req, user_id: me(), note: note.trim() || null }).select('id').single();
          if (r.error) throw r.error;
          notify('offduty_request', r.data.id);
          toast('Request sent.'); showView('offduty');
        });
      };
    });
    $$('[data-withdraw]', el).forEach((b) => {
      b.onclick = async () => {
        if (!(await askConfirm(b.dataset.approved ? { title: 'Withdraw from this job?', body: '<p>You’re approved for it. Let your supervisor know you’re withdrawing.</p>', ok: 'Withdraw', danger: true }
          : { title: 'Withdraw your request?', ok: 'Withdraw', danger: true }))) return;
        withBusy(b, async () => {
          const r = await sb.from('offduty_requests').update({ status: 'withdrawn' }).eq('id', b.dataset.withdraw);
          if (r.error) throw r.error;
          toast('Withdrawn.'); showView('offduty');
        });
      };
    });
    $$('[data-decide]', el).forEach((b) => {
      b.onclick = () => withBusy(b, async () => {
        const r = await sb.from('offduty_requests').update({ status: b.dataset.to }).eq('id', b.dataset.decide);
        if (r.error) throw r.error;
        if (b.dataset.to === 'approved' || b.dataset.to === 'declined') notify('offduty_decision', b.dataset.decide);
        toast(b.dataset.to === 'approved' ? 'Approved.' : b.dataset.to === 'declined' ? 'Declined.' : 'Moved back to requests.');
        showView('offduty');
      });
    });
    if (isManager()) {
      $('#job-new').onclick = () => editJob({ spots: 1, status: 'open' });
      $$('[data-editjob]', el).forEach((b) => { b.onclick = () => editJob(jobById[b.dataset.editjob]); });
    }
  };

  function editJob(j) {
    const [sd, st] = toLocalInput(j.starts_at);
    const [ed, et] = toLocalInput(j.ends_at);
    openModal(`
      <h2>${j.id ? 'Edit off-duty job' : 'Post an off-duty job'}</h2>
      <form id="job-form" autocomplete="off">
        <label>Job<input name="title" required value="${esc(j.title || '')}" placeholder="e.g. Football game security — Cleburne County High"></label>
        <div class="row">
          <label>Date<input type="date" name="sd" required value="${sd}"></label>
          <label>Start<input type="time" name="st" required value="${st}"></label>
          <label>End date<input type="date" name="ed" value="${ed}"></label>
          <label>End<input type="time" name="et" value="${et}"></label>
        </div>
        <div class="row">
          <label>Location<input name="location" value="${esc(j.location || '')}"></label>
          <label class="narrow-role">Pay<input name="pay" value="${esc(j.pay || '')}" placeholder="$35/hr"></label>
          <label class="narrow-role">Spots<input type="number" name="spots" min="1" max="50" required value="${j.spots || 1}"></label>
        </div>
        <label>Details<textarea name="details" rows="3" placeholder="Uniform, contact person, parking…">${esc(j.details || '')}</textarea></label>
        ${j.id ? '' : '<label class="check"><input type="checkbox" name="email_all" checked><span>Email everyone about this job</span></label>'}
        ${j.id ? `<label class="narrow-role">Status<select name="status">
          <option value="open" ${j.status === 'open' ? 'selected' : ''}>Open for requests</option>
          <option value="closed" ${j.status === 'closed' ? 'selected' : ''}>Closed (no new requests)</option>
          <option value="cancelled" ${j.status === 'cancelled' ? 'selected' : ''}>Cancelled</option></select></label>` : ''}
        <div class="actions">
          <button class="btn primary" type="submit">${j.id ? 'Save' : 'Post job'}</button>
          ${j.id ? '<button class="btn danger" type="button" id="job-del">Delete</button>' : ''}
        </div>
      </form>`);
    const f = $('#job-form');
    f.onsubmit = (ev) => {
      ev.preventDefault();
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const row = {
          title: f.title.value.trim(), location: f.location.value.trim() || null, pay: f.pay.value.trim() || null,
          spots: Number(f.spots.value) || 1, details: f.details.value.trim() || null,
          starts_at: fromLocalInput(f.sd.value, f.st.value),
          ends_at: f.et.value ? fromLocalInput(f.ed.value || f.sd.value, f.et.value) : null
        };
        if (row.ends_at && row.ends_at < row.starts_at) row.ends_at = new Date(new Date(row.ends_at).getTime() + 86400000).toISOString(); // overnight
        if (f.status) row.status = f.status.value;
        const r = j.id
          ? await sb.from('offduty_jobs').update({ ...row, updated_at: new Date().toISOString() }).eq('id', j.id)
          : await sb.from('offduty_jobs').insert({ ...row, posted_by: me() }).select('id').single();
        if (r.error) throw r.error;
        if (!j.id && f.email_all?.checked) notify('offduty_new_job', r.data.id);
        closeModal(); toast(j.id ? 'Saved.' : 'Job posted.'); showView('offduty');
      });
    };
    if (j.id) $('#job-del').onclick = async (btn) => {
      if (!(await askConfirm({ title: 'Delete this job and all its requests?', body: '<p>To keep a record, set Status to Cancelled instead.</p>', ok: 'Delete', danger: true }))) return;
      withBusy(btn.target, async () => {
        const r = await sb.from('offduty_jobs').delete().eq('id', j.id);
        if (r.error) throw r.error;
        closeModal(); toast('Deleted.'); showView('offduty');
      });
    };
  }

  /* ---------------- case numbers ---------------- */
  const CASES_PER_PAGE = 30;
  const KINDS = ['A', 'I/O'];
  const KIND_NAMES = { A: 'Arrest', 'I/O': 'Incident/Offense Report' };
  const kindOptions = (cur = '') => KINDS.map((k) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${k} – ${KIND_NAMES[k]}</option>`).join('');
  const localToday = () => isoDate(new Date());
  const myInitials = () => (state.profile.full_name || '').split(/\s+/).filter(Boolean)
    .map((w) => w[0]).filter((c) => /[a-z]/i.test(c)).slice(0, 3).join('').toUpperCase();
  const cleanSearch = (s) => s.replace(/[,()*%\\"'.:]/g, ' ').trim();
  const canEditCase = (c) => isManager() || c.reserved_by === me();

  function caseQuery(cs, withCount) {
    let q = sb.from('case_numbers').select('*', withCount ? { count: 'exact' } : undefined).eq('year', cs.year);
    const s = cleanSearch(cs.q);
    if (s) q = q.or(['case_number', 'victim_defendant', 'charge', 'initials'].map((c) => `${c}.ilike.*${s}*`).join(','));
    return q;
  }

  views.cases = async (el) => {
    const cs = state.cases;
    const thisYear = new Date().getFullYear();
    cs.year = cs.year || thisYear;
    const from = cs.page * CASES_PER_PAGE;
    const [list, counter] = await Promise.all([
      caseQuery(cs, true).order('seq', { ascending: false }).range(from, from + CASES_PER_PAGE - 1),
      sb.from('case_counters').select('next_seq').eq('year', thisYear).maybeSingle()
    ]);
    if (list.error) throw list.error;
    if (counter.error) throw counter.error;
    const total = list.count || 0;
    const pages = Math.max(1, Math.ceil(total / CASES_PER_PAGE));
    if (cs.page >= pages && cs.page > 0) { cs.page = pages - 1; return views.cases(el); }
    const nextSeq = counter.data?.next_seq || 1;
    const years = [...Array(thisYear - 2024)].map((_, i) => thisYear - i);

    el.innerHTML = `
      <section class="card">
        <h2>Reserve a case number</h2>
        <form id="case-form" class="case-form" autocomplete="off">
          <div class="row">
            <label>Date<input type="date" name="case_date" value="${localToday()}" required></label>
            <label class="narrow" title="Your initials">INTS<input name="initials" value="${esc(myInitials())}" maxlength="4" required aria-label="INTS (your initials)"></label>
            <label class="kind-label">A – I/O<select name="kind"><option value="">Pick one</option>${kindOptions()}</select></label>
          </div>
          <div class="row">
            <label>Victim / Defendant<input name="victim_defendant"></label>
            <label>Charge<input name="charge"></label>
          </div>
          <div class="actions">
            <button class="btn primary" type="submit">Reserve next case number</button>
            <span class="hint">Next up: about <strong>${esc(localToday().replace(/-/g, ''))}${String(nextSeq).padStart(4, '0')}</strong>. You can fill in details later.</span>
          </div>
        </form>
        <div id="case-result"></div>
      </section>

      <section class="card">
        <div class="case-log-head">
          <h2>Case number log</h2>
          <form id="case-search" class="row end">
            <label class="narrow">Year<select name="year">${years.map((y) => `<option ${y === cs.year ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
            <label>Search<input name="q" value="${esc(cs.q)}" placeholder="Case #, name, charge or initials"></label>
            <button class="btn" type="submit">Search</button>
            ${cs.q ? '<button class="btn" type="button" id="case-clear">Clear</button>' : ''}
          </form>
        </div>
        ${caseTable(list.data)}
        <div class="pager">
          <button class="btn small" id="pg-prev" ${cs.page === 0 ? 'disabled' : ''}>‹ Newer</button>
          <span>Page ${cs.page + 1} of ${pages} · ${total} number${total === 1 ? '' : 's'}${cs.q ? ' found' : ''}</span>
          <button class="btn small" id="pg-next" ${cs.page + 1 >= pages ? 'disabled' : ''}>Older ›</button>
          <button class="btn small" id="case-print">Print log</button>
        </div>
      </section>

      ${isManager() ? `<section class="card">
        <h2>Case number settings</h2>
        <form id="case-next" class="row end">
          <label>Next count for ${thisYear}<input type="number" name="next" min="1" step="1" value="${nextSeq}"></label>
          <button class="btn" type="submit">Save</button>
        </form>
        <p class="hint">The last 4 digits of the next number reserved. Set this right before you go live so numbering continues from your paper log — e.g. if the last number used was …0933, enter 934. It can only move forward.</p>
      </section>` : ''}`;

    $('#case-form').onsubmit = (e) => {
      e.preventDefault();
      const f = e.target;
      withBusy(f.querySelector('button[type=submit]'), async () => {
        const { data, error } = await sb.rpc('reserve_case_number', {
          p_case_date: f.case_date.value || null, p_initials: f.initials.value,
          p_victim_defendant: f.victim_defendant.value, p_kind: f.kind.value, p_charge: f.charge.value
        });
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        cs.q = ''; cs.page = 0; cs.year = thisYear;
        await showView('cases');
        $('#case-result').innerHTML = `<div class="case-result">
          <div>Your case number</div>
          <div class="case-big">${esc(row.case_number)}</div>
          <button class="btn small" id="case-copy">Copy</button></div>`;
        $('#case-copy').onclick = () => navigator.clipboard?.writeText(row.case_number).then(() => toast('Copied.'));
        $('#case-result').scrollIntoView({ block: 'nearest' });
      });
    };
    $('#case-search').onsubmit = (e) => {
      e.preventDefault();
      cs.q = e.target.q.value.trim(); cs.year = Number(e.target.year.value); cs.page = 0;
      showView('cases');
    };
    $('#case-search').year.onchange = () => $('#case-search').requestSubmit();
    if (cs.q) $('#case-clear').onclick = () => { cs.q = ''; cs.page = 0; showView('cases'); };
    $('#pg-prev').onclick = () => { cs.page--; showView('cases'); };
    $('#pg-next').onclick = () => { cs.page++; showView('cases'); };
    $('#case-print').onclick = (e) => printCaseLog(e.target, total);
    $$('[data-case]', el).forEach((b) => { b.onclick = () => openCase(list.data.find((c) => c.id === b.dataset.case)); });
    if (isManager()) {
      $('#case-next').onsubmit = (e) => {
        e.preventDefault();
        withBusy(e.target.querySelector('button'), async () => {
          const { error } = await sb.rpc('set_next_case_seq', { p_year: thisYear, p_next: Number(e.target.next.value) });
          if (error) throw error;
          toast('Saved.');
          showView('cases');
        });
      };
    }
  };

  function caseTable(rows) {
    if (!rows.length) return '<p class="muted">No case numbers yet.</p>';
    return `<div class="table-wrap"><table class="list case-log">
      <thead><tr><th>Date</th><th title="Initials">INTS</th><th>Victim / Defendant</th><th title="A = Arrest, I/O = Incident/Offense Report">A – I/O</th><th>Charge</th><th class="num">Case #</th><th></th></tr></thead>
      <tbody>${rows.map((c) => `<tr class="${c.void ? 'is-void' : ''}">
        <td>${esc(fmtShort(c.case_date))}</td>
        <td>${esc(c.initials)}</td>
        <td>${esc(c.victim_defendant || '')}</td>
        <td>${esc(c.kind || '')}</td>
        <td>${c.void ? `<span class="badge badge-denied">Void</span> ${esc(c.void_reason || '')}` : esc(c.charge || '')}</td>
        <td class="num case-no">${esc(c.case_number)}</td>
        <td class="right">${canEditCase(c) ? `<button class="btn small" data-case="${c.id}">${c.void && !isManager() ? 'View' : 'Edit'}</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>`;
  }

  function openCase(c) {
    const locked = c.void && !isManager();
    const dis = locked ? 'disabled' : '';
    openModal(`
      <div class="doc">
        <h2>Case # ${esc(c.case_number)} ${c.void ? '<span class="badge badge-denied">Void</span>' : ''}</h2>
        <p class="muted">Reserved ${esc(fmtDateTime(c.reserved_at))}${isManager() ? ` by ${esc(personName(c.reserved_by, c.initials))}` : ''}${c.updated_at ? ` · last changed ${esc(fmtDateTime(c.updated_at))}` : ''}</p>
        ${c.void ? `<div class="notice warn">Voided${c.voided_at ? ` ${esc(fmtDateTime(c.voided_at))}` : ''}${isManager() && c.voided_by ? ` by ${esc(personName(c.voided_by))}` : ''}: ${esc(c.void_reason || '')}</div>` : ''}
        <form id="case-edit" autocomplete="off">
          <div class="row">
            <label>Date<input type="date" name="case_date" value="${esc(c.case_date)}" required ${dis}></label>
            <label class="narrow" title="Initials">INTS<input name="initials" value="${esc(c.initials)}" maxlength="4" ${dis} aria-label="INTS (initials)"></label>
            <label class="kind-label">A – I/O<select name="kind" ${dis}><option value=""></option>${kindOptions(c.kind)}</select></label>
          </div>
          <label>Victim / Defendant<input name="victim_defendant" value="${esc(c.victim_defendant || '')}" ${dis}></label>
          <label>Charge<input name="charge" value="${esc(c.charge || '')}" ${dis}></label>
          ${locked ? '' : '<button class="btn primary" type="submit">Save changes</button>'}
        </form>
        ${!c.void ? `<div class="review">
          <label>Void this number — reason (required)<input id="void-reason" placeholder="e.g. Reserved by mistake / duplicate"></label>
          <button class="btn danger" id="case-void">Void case number</button>
          <p class="hint">Voided numbers stay in the log and are never reused.</p>
        </div>` : ''}
        ${c.void && isManager() ? '<div class="review"><button class="btn" id="case-restore">Restore (un-void)</button></div>' : ''}
      </div>`);
    const save = (patch, msg, btn) => withBusy(btn, async () => {
      const { error } = await sb.from('case_numbers').update(patch).eq('id', c.id);
      if (error) throw error;
      closeModal(); toast(msg); showView('cases');
    });
    const f = $('#case-edit');
    f.onsubmit = (e) => {
      e.preventDefault();
      if (locked) return;
      save({ case_date: f.case_date.value, initials: f.initials.value, kind: f.kind.value || null,
        victim_defendant: f.victim_defendant.value.trim() || null, charge: f.charge.value.trim() || null },
        'Saved.', f.querySelector('button[type=submit]'));
    };
    if (!c.void) $('#case-void').onclick = async (e) => {
      const reason = $('#void-reason').value.trim();
      if (!reason) return toast('Give a reason for voiding.', true);
      if (!(await askConfirm({ title: `Void case number ${c.case_number}?`, body: '<p>It stays in the log marked VOID and won’t be reused.</p>', ok: 'Void it', danger: true }))) return;
      save({ void: true, void_reason: reason }, 'Case number voided.', e.target);
    };
    if (c.void && isManager()) $('#case-restore').onclick = (e) => save({ void: false }, 'Restored.', e.target);
  }

  // Printed log: 30 numbers per page, same columns as the paper sheet
  async function printCaseLog(btn, total) {
    const cs = state.cases;
    if (!total) return toast('Nothing to print.', true);
    if (total > 600 && !(await askConfirm({ title: `Print all ${total} numbers?`, body: `<p>That’s ${Math.ceil(total / CASES_PER_PAGE)} pages.</p>`, ok: 'Print them all' }))) return;
    withBusy(btn, async () => {
      const rows = [];
      for (let from = 0; from < total; from += 1000) {
        const { data, error } = await caseQuery(cs, false).order('seq', { ascending: true }).range(from, from + 999);
        if (error) throw error;
        rows.push(...data);
      }
      const pages = [];
      for (let i = 0; i < rows.length; i += CASES_PER_PAGE) pages.push(rows.slice(i, i + CASES_PER_PAGE));
      const title = `${ORG} — CASE NUMBERS ${cs.year}${cs.q ? ` — “${cs.q}”` : ''}`;
      openModal(`
        <div class="modal-head no-print"><strong>Case number log ${cs.year}</strong> · ${rows.length} numbers · ${pages.length} page${pages.length === 1 ? '' : 's'}
          <div class="actions"><button class="btn primary" id="print-btn">Print</button></div></div>
        <div class="print-area">${pages.map((pg, n) => `<div class="sheet-page">
          <div class="case-sheet">
            <div class="case-sheet-title"><span>${esc(title)}</span><span>Page ${n + 1} of ${pages.length}</span></div>
            <table>
              <colgroup><col style="width:15%"><col style="width:6%"><col style="width:29%"><col style="width:5%"><col style="width:25%"><col style="width:20%"></colgroup>
              <thead><tr><th>DATE</th><th>INTS</th><th>VICTIM/<br>DEFENDANT</th><th>A<br>I/O</th><th>CHARGE</th><th>CASE #</th></tr></thead>
              <tbody>${pg.map((c) => `<tr class="${c.void ? 'is-void' : ''}">
                <td class="r">${esc(fmtShort(c.case_date))}</td><td class="c">${esc(c.initials)}</td>
                <td>${esc(c.victim_defendant || '')}</td><td class="c">${esc(c.kind || '')}</td>
                <td class="sm">${c.void ? `VOID — ${esc(c.void_reason || '')}` : esc(c.charge || '')}</td>
                <td class="r">${esc(c.case_number)}</td></tr>`).join('')}
                ${'<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>'.repeat(CASES_PER_PAGE - pg.length)}</tbody>
            </table>
          </div></div>`).join('')}</div>`);
      $('#print-btn').onclick = () => window.print();
    });
  }

  /* ---------------- patrol stats ---------------- */
  // Typed in at the end of each shift. I/O reports are counted from case numbers.
  const STAT_TYPED = [
    ['felony_warrants', 'Felony warrants', 'served'],
    ['misd_warrants', 'Misd. / traffic warrants', 'served'],
    ['civil_papers', 'Civil papers', 'served'],
    ['felony_arrests', 'On-view arrests', 'felony'],
    ['misd_arrests', 'On-view arrests', 'misdemeanor']
  ];
  const STAT_ALL = [...STAT_TYPED, ['io_reports', 'I/O reports', 'from case numbers']];
  const STAT_SHORT = {
    felony_warrants: 'Fel. warrants', misd_warrants: 'Misd./traffic warr.', civil_papers: 'Civil papers',
    felony_arrests: 'Fel. arrests', misd_arrests: 'Misd. arrests', io_reports: 'I/Os'
  };
  const SHIFTS = ['A', 'B'];
  const canSeeStats = () => isManager() || !!state.profile?.patrol || !!state.profile?.is_supervisor;
  const statTotal = (r) => STAT_ALL.reduce((a, [k]) => a + (Number(r?.[k]) || 0), 0);
  const monthIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  const addMonths = (iso, n) => { const d = parseDate(iso); return monthIso(new Date(d.getFullYear(), d.getMonth() + n, 1)); };
  const monthName = (iso, withYear = true) => parseDate(iso).toLocaleDateString(undefined, withYear ? { month: 'long', year: 'numeric' } : { month: 'long' });

  function statsHeadCells() { return STAT_ALL.map(([k]) => `<th class="num">${esc(STAT_SHORT[k])}</th>`).join('') + '<th class="num">Total</th>'; }
  function statsCells(r) { return STAT_ALL.map(([k]) => `<td class="num">${Number(r[k]) || 0}</td>`).join('') + `<td class="num"><strong>${statTotal(r)}</strong></td>`; }

  views.stats = async (el) => {
    if (!canSeeStats()) { el.innerHTML = '<div class="card"><p class="muted">Stats are for patrol deputies.</p></div>'; return; }
    const st = state.stats || (state.stats = {});
    const thisMonth = monthIso(new Date());
    st.month = st.month || thisMonth;
    st.date = st.date || localToday();
    const month = st.month;
    const patrol = !!state.profile.patrol;
    const sup = !!state.profile.is_supervisor;
    const mgr = isManager();
    const rpc = async (name, m) => { const { data, error } = await sb.rpc(name, { p_month: m }); if (error) throw error; return data || []; };
    const [cur, prev, prev2, shifts, logged] = await Promise.all([
      rpc('patrol_stats_month', month),
      patrol ? rpc('patrol_stats_month', addMonths(month, -1)) : [],
      patrol ? rpc('patrol_stats_month', addMonths(month, -2)) : [],
      rpc('patrol_shift_totals', month),
      patrol ? sb.from('patrol_stats').select('*').eq('user_id', me()).gte('shift_date', month).lt('shift_date', addMonths(month, 1))
        .order('shift_date', { ascending: false }).then(({ data, error }) => { if (error) throw error; return data; }) : []
    ]);
    const mine = (list) => list.find((r) => r.user_id === me()) || {};
    const myCur = mine(cur), myPrev = mine(prev);
    const months = [...Array(12)].map((_, i) => addMonths(thisMonth, -i));
    const nameOf = (id) => cur.find((r) => r.user_id === id)?.full_name || personName(id, '');
    const byTotal = (a, b) => statTotal(b) - statTotal(a) || String(a.full_name).localeCompare(b.full_name);
    const underMe = cur.filter((r) => r.reports_to === me()).sort(byTotal);
    const everyone = [...cur].sort(byTotal);
    const myShift = state.profile.shift;

    const tiles = STAT_ALL.map(([k, label, sub]) => {
      const a = Number(myCur[k]) || 0, b = Number(myPrev[k]) || 0, d = a - b;
      return `<div class="stat-tile stat-${k}">
        <div class="stat-label">${esc(k === 'felony_arrests' || k === 'misd_arrests' ? `${label} (${sub})` : label)}</div>
        <div class="stat-value">${a}</div>
        <div class="stat-diff ${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${d > 0 ? '▲ ' + d : d < 0 ? '▼ ' + -d : 'same'} vs ${esc(monthName(addMonths(month, -1), false))}</div>
      </div>`;
    }).join('');

    const deputyTable = (rows, showSup) => rows.length ? `<div class="table-wrap"><table class="list stats-table">
      <thead><tr><th>Deputy</th><th>Shift</th>${showSup ? '<th>Supervisor</th>' : ''}${statsHeadCells()}</tr></thead>
      <tbody>${rows.map((r) => `<tr class="${r.user_id === me() ? 'is-me' : ''}"><td>${esc(r.full_name)}${r.active === false ? ' <span class="muted">(deactivated)</span>' : ''}</td>
        <td>${esc(r.usual_shift || '—')}</td>${showSup ? `<td>${esc(r.reports_to ? nameOf(r.reports_to) : '—')}</td>` : ''}${statsCells(r)}</tr>`).join('')}</tbody>
    </table></div>` : '<p class="muted">No one to show yet.</p>';

    el.innerHTML = `
      <div class="stats-top">
        <h1>Stats</h1>
        <label class="stats-month">Month<select id="st-month">${months.map((m) => `<option value="${m}" ${m === month ? 'selected' : ''}>${esc(monthName(m))}</option>`).join('')}</select></label>
      </div>

      ${patrol ? `<section class="card">
        <h2>Log my shift</h2>
        <form id="st-form" autocomplete="off">
          <div class="row">
            <label>Shift date<input type="date" name="shift_date" value="${esc(st.date)}" max="${esc(isoDate(addDays(new Date(), 1)))}" required></label>
            <label>Shift worked<select name="shift">${SHIFTS.map((s) => `<option value="${s}">${s} Shift</option>`).join('')}</select></label>
          </div>
          <div class="stat-counters">
            ${STAT_TYPED.map(([k, label, sub]) => `<div class="stat-counter">
              <div class="stat-counter-label">${esc(label)}<small>${esc(sub)}</small></div>
              <div class="stepper">
                <button type="button" class="btn small st-step" data-k="${k}" data-d="-1" aria-label="One fewer ${esc(label)} ${esc(sub)}">−</button>
                <input type="number" name="${k}" min="0" max="99" step="1" inputmode="numeric" value="0" aria-label="${esc(label)} ${esc(sub)}">
                <button type="button" class="btn small st-step" data-k="${k}" data-d="1" aria-label="One more ${esc(label)} ${esc(sub)}">+</button>
              </div>
            </div>`).join('')}
            <div class="stat-counter auto">
              <div class="stat-counter-label">I/O reports<small>counted from your case numbers <span class="auto-tag">Auto</span></small></div>
              <div class="stat-auto-value" id="st-io">…</div>
            </div>
          </div>
          <div class="actions">
            <button class="btn primary" type="submit" id="st-save">Save shift</button>
            <span class="hint" id="st-note"></span>
          </div>
        </form>
      </section>

      <section class="card">
        <h2>My ${esc(monthName(month))}</h2>
        <div class="stat-tiles">${tiles}</div>
        <p class="hint">Numbers count toward the shift you worked. To fix an I/O count, fix the case number (void it or change A – I/O).</p>
      </section>

      <section class="card">
        <h2>My last 3 months</h2>
        <div class="table-wrap"><table class="list stats-table">
          <thead><tr><th>Month</th>${statsHeadCells()}</tr></thead>
          <tbody>${[[month, myCur], [addMonths(month, -1), myPrev], [addMonths(month, -2), mine(prev2)]].map(([m, r]) =>
            `<tr><td>${esc(monthName(m))}</td>${statsCells(r)}</tr>`).join('')}</tbody>
        </table></div>
      </section>

      <section class="card">
        <h2>Shifts I logged in ${esc(monthName(month, false))} <span class="count muted-count">${logged.length}</span></h2>
        ${logged.length ? `<div class="table-wrap"><table class="list stats-table">
          <thead><tr><th>Date</th><th>Shift</th>${STAT_TYPED.map(([k]) => `<th class="num">${esc(STAT_SHORT[k])}</th>`).join('')}<th></th></tr></thead>
          <tbody>${logged.map((r) => `<tr data-date="${esc(r.shift_date)}" data-id="${esc(r.id)}"><td>${esc(fmtDay(r.shift_date))} ${esc(fmtShort(r.shift_date))}</td><td>${esc(r.shift)}</td>
            ${STAT_TYPED.map(([k]) => `<td class="num">${Number(r[k]) || 0}</td>`).join('')}
            <td class="right nowrap"><button class="btn small st-edit">Edit</button><button class="btn small danger st-del">Delete</button></td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">Nothing logged this month yet.</p>'}
      </section>` : ''}

      ${shifts.length || mgr ? `<section class="card">
        <h2>${mgr ? 'By shift' : 'My shift'}, ${esc(monthName(month))}</h2>
        ${shifts.length ? `<div class="table-wrap"><table class="list stats-table">
          <thead><tr><th>Shift</th>${statsHeadCells()}</tr></thead>
          <tbody>${shifts.map((r) => `<tr class="${r.shift === myShift ? 'is-me' : ''}"><td>${esc(r.shift)} Shift${r.shift === myShift ? ' (yours)' : ''}</td>${statsCells(r)}</tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">Nothing logged for this month yet.</p>'}
        ${!mgr ? '<p class="hint">Your whole shift’s totals. Other deputies’ numbers aren’t shown.</p>' : ''}
      </section>` : (patrol && !myShift ? `<section class="card"><p class="muted">Ask a manager to set your shift (A or B) on the People tab to see your shift’s totals.</p></section>` : '')}

      ${sup && !mgr ? `<section class="card">
        <h2>Deputies under me, ${esc(monthName(month))}</h2>
        ${deputyTable(underMe, false)}
        <p class="hint">Managers choose who reports to you on the People tab.</p>
      </section>` : ''}

      ${mgr ? `<section class="card">
        <div class="case-log-head">
          <h2>Patrol deputies, ${esc(monthName(month))}</h2>
          <button class="btn small" id="st-csv" type="button">Download CSV</button>
        </div>
        ${deputyTable(everyone, true)}
        <p class="hint">Only people marked Patrol on the People tab are counted.</p>
      </section>` : ''}`;

    $('#st-month').onchange = (e) => { st.month = e.target.value; showView('stats'); };

    if (mgr) {
      $('#st-csv').onclick = () => downloadCSV(`patrol-stats-${month.slice(0, 7)}.csv`, [
        ['Month', 'Deputy', 'Shift', 'Supervisor', ...STAT_ALL.map(([k]) => STAT_SHORT[k]), 'Total'],
        ...everyone.map((r) => [month.slice(0, 7), r.full_name, r.usual_shift || '', r.reports_to ? nameOf(r.reports_to) : '',
          ...STAT_ALL.map(([k]) => Number(r[k]) || 0), statTotal(r)])
      ]);
    }

    if (!patrol) return;
    const f = $('#st-form');
    const note = $('#st-note');
    const byDate = Object.fromEntries(logged.map((r) => [r.shift_date, r]));

    async function loadDate(date) {
      st.date = date;
      let row = byDate[date];
      if (!row && date) {
        const { data, error } = await sb.from('patrol_stats').select('*').eq('user_id', me()).eq('shift_date', date).maybeSingle();
        if (error) throw error;
        row = data;
      }
      f.shift.value = row?.shift || myShift || 'A';
      STAT_TYPED.forEach(([k]) => { f[k].value = row ? Number(row[k]) || 0 : 0; });
      note.textContent = row ? 'Already saved for this date. Saving again replaces it.' : '';
      $('#st-io').textContent = '…';
      const { count, error } = await sb.from('case_numbers').select('id', { count: 'exact', head: true })
        .eq('reserved_by', me()).eq('case_date', date).eq('kind', 'I/O').eq('void', false);
      if (f.shift_date.value !== date) return;   // picked another date meanwhile
      $('#st-io').textContent = error ? '?' : String(count || 0);
    }
    const safeLoad = (date) => loadDate(date).catch((err) => toast(err.message || String(err), true));
    safeLoad(st.date);
    f.shift_date.onchange = () => { if (f.shift_date.value) safeLoad(f.shift_date.value); };

    $$('.st-step', f).forEach((b) => {
      b.onclick = () => {
        const inp = f[b.dataset.k];
        inp.value = Math.min(99, Math.max(0, (parseInt(inp.value, 10) || 0) + Number(b.dataset.d)));
      };
    });

    f.onsubmit = (e) => {
      e.preventDefault();
      const row = { user_id: me(), shift_date: f.shift_date.value, shift: f.shift.value };
      for (const [k, label, sub] of STAT_TYPED) {
        const v = Number(f[k].value);
        if (!Number.isInteger(v) || v < 0 || v > 99) { toast(`${label} (${sub}) must be a whole number from 0 to 99.`, true); return; }
        row[k] = v;
      }
      if (!row.shift_date) { toast('Pick the shift date.', true); return; }
      withBusy($('#st-save'), async () => {
        const { error } = await sb.from('patrol_stats').upsert(row, { onConflict: 'user_id,shift_date' });
        if (error) throw error;
        toast(`Saved ${fmtShort(row.shift_date)}.`);
        st.month = monthIso(parseDate(row.shift_date));
        st.date = row.shift_date;
        showView('stats');
      });
    };

    $$('.st-edit', el).forEach((b) => {
      b.onclick = () => {
        const date = b.closest('tr').dataset.date;
        f.shift_date.value = date;
        safeLoad(date);
        f.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    });
    $$('.st-del', el).forEach((b) => {
      b.onclick = async () => {
        const tr = b.closest('tr');
        if (!(await askConfirm({ title: `Delete the stats you logged for ${fmtShort(tr.dataset.date)}?`, ok: 'Delete', danger: true }))) return;
        withBusy(b, async () => {
          const { error } = await sb.from('patrol_stats').delete().eq('id', tr.dataset.id);
          if (error) throw error;
          toast('Deleted.');
          if (st.date === tr.dataset.date) st.date = localToday();
          showView('stats');
        });
      };
    });
  };

  /* ---------------- manager: audit log ---------------- */
  const AUDIT_AREAS = [
    ['timesheets', 'Timesheet'], ['time_off_requests', 'Time off'], ['case_numbers', 'Case number'],
    ['case_counters', 'Case number setting'], ['offduty_jobs', 'Off-duty job'], ['offduty_requests', 'Off-duty request'],
    ['events', 'Calendar event'], ['event_people', 'Calendar tag'], ['announcements', 'Announcement'],
    ['profiles', 'Person'], ['duties', 'Special duty'], ['profile_duties', 'Duty assignment'], ['patrol_stats', 'Patrol stats'],
    ['comp_adjustments', 'Comp adjustment'], ['info_rows', 'Info page']
  ];
  const AUDIT_PER_PAGE = 50;
  const areaLabel = (t) => (AUDIT_AREAS.find(([k]) => k === t) || [t, t])[1];
  const FIELD_LABELS = {
    status: 'Status', manager_note: 'Manager note', data: 'Details', full_name: 'Name', role: 'Role', active: 'Active',
    entries: 'Time entries', total_hours: 'Hours worked', total_paid_hours: 'Hours to be paid', vacation_hours: 'Vacation',
    holiday_hours: 'Holiday', sick_hours: 'Sick', duty_hours: 'Special-duty hours', signed_name: 'Signed name',
    victim_defendant: 'Victim/Defendant', charge: 'Charge', kind: 'Type', case_date: 'Date', initials: 'INTS',
    void: 'Void', void_reason: 'Void reason', starts_at: 'Starts', ends_at: 'Ends', location: 'Location',
    title: 'Title', details: 'Details', spots: 'Spots', pay: 'Pay', next_seq: 'Next count', for_everyone: 'Show to everyone',
    start_date: 'First day', end_date: 'Last day', reason: 'Reason', note: 'Note', signature: 'Signature',
    shift_date: 'Shift date', shift: 'Shift', felony_warrants: 'Felony warrants', misd_warrants: 'Misd./traffic warrants',
    civil_papers: 'Civil papers', felony_arrests: 'On-view arrests (felony)', misd_arrests: 'On-view arrests (misd.)',
    patrol: 'Patrol', is_supervisor: 'Supervisor', reports_to: 'Reports to', user_id: 'Person', hours: 'Hours', type: 'Type'
  };
  const HIDDEN_FIELDS = ['id', 'created_at', 'reviewed_by', 'reviewed_at', 'decided_by', 'decided_at', 'voided_by', 'voided_at',
    'signed_at', 'reserved_at', 'year', 'seq', 'sort', 'posted_by', 'created_by', 'k9_hours', 'traffic_ot_hours', 'notes'];
  function auditValue(v) {
    if (v === null || v === undefined || v === '') return '<span class="muted">—</span>';
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (Array.isArray(v)) {
      if (v.length && v[0] && v[0].date) return esc(v.map((e) => `${fmtShort(e.date)} ${clock(e.in) || ''}${e.out ? '–' + clock(e.out) : ''}${e.explanation ? ' (' + e.explanation + ')' : ''}`).join('; '));
      if (v.length && v[0] && 'hours' in v[0]) return esc(v.map((d) => `${d.name}: ${hrs(d.hours)}`).join(', '));
      return esc(JSON.stringify(v));
    }
    if (typeof v === 'object') return esc(JSON.stringify(v));
    const s = String(v);
    if (/^\d{4}-\d\d-\d\dT/.test(s)) return esc(fmtDateTime(s));
    if (state.people[s]) return esc(personName(s));
    return esc(s.length > 300 ? s.slice(0, 300) + '…' : s);
  }
  function auditSummary(r) {
    const c = r.changes || {};
    const what = areaLabel(r.table_name);
    const lbl = r.label ? ` “${r.table_name === 'timesheets' ? periodLabel(r.label) : r.label}”` : '';
    if (r.action === 'insert') return `Created ${what.toLowerCase()}${lbl}`;
    if (r.action === 'delete') return `Deleted ${what.toLowerCase()}${lbl}`;
    if (c.status) return `${what}${lbl}: ${c.status.old} → ${c.status.new}`;
    if (c.void) return `${what}${lbl}: ${c.void.new ? 'voided' : 'restored'}`;
    if (c.active) return `${what}${lbl}: ${c.active.new ? 'reactivated' : 'deactivated'}`;
    if (c.role) return `${what}${lbl}: role ${c.role.old} → ${c.role.new}`;
    const fields = Object.keys(c).filter((k) => !HIDDEN_FIELDS.includes(k)).map((k) => FIELD_LABELS[k] || k);
    return `Changed ${what.toLowerCase()}${lbl}${fields.length ? ': ' + fields.join(', ') : ''}`;
  }
  function auditDetails(r) {
    const c = r.changes || {};
    const keys = Object.keys(c).filter((k) => !HIDDEN_FIELDS.includes(k));
    if (!keys.length) return '<p class="muted">No other details.</p>';
    if (r.action === 'update') {
      return `<table class="audit-diff"><thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead><tbody>${keys.map((k) =>
        `<tr><td>${esc(FIELD_LABELS[k] || k)}</td><td>${auditValue(c[k].old)}</td><td>${auditValue(c[k].new)}</td></tr>`).join('')}</tbody></table>`;
    }
    return `<table class="audit-diff"><thead><tr><th>Field</th><th>${r.action === 'delete' ? 'Value when deleted' : 'Value'}</th></tr></thead><tbody>${keys.map((k) =>
      `<tr><td>${esc(FIELD_LABELS[k] || k)}</td><td>${auditValue(c[k])}</td></tr>`).join('')}</tbody></table>`;
  }

  /* ---------------- site owner: every record as one restore file ---------------- */
  // Read through the portal (no Supabase dashboard needed), written as SQL that puts it all back
  // into a NEW Supabase project after schema.sql has been run there. Logins come back by email;
  // passwords can't be copied, so everyone uses "Forgot password" once.
  const BACKUP_TABLES = [
    ['profiles', 'id'], ['duties', 'id'], ['profile_duties', 'user_id,duty_id'], ['events', 'id'], ['event_people', 'event_id,user_id'],
    ['announcements', 'id'], ['case_counters', 'year'], ['case_numbers', 'id'], ['comp_adjustments', 'id'], ['offduty_jobs', 'id'],
    ['offduty_requests', 'id'], ['patrol_stats', 'id'], ['time_off_requests', 'id'], ['timesheets', 'id'],
    ['uniform_orders', 'id'], ['uniform_adjustments', 'id'], ['info_rows', 'id'], ['audit_log', 'id']
  ];
  const sqlVal = (v) => v === null || v === undefined ? 'null'
    : typeof v === 'boolean' ? String(v)
    : typeof v === 'number' ? String(v)
    : `'${(typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`;
  async function fetchAll(table, order) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      let q = sb.from(table).select('*');
      order.split(',').forEach((c) => { q = q.order(c); });
      const { data, error } = await q.range(from, from + 999);
      if (error) {
        if (/does not exist|schema cache/i.test(error.message)) return null;   // table not set up in this portal
        throw new Error(`Couldn’t read ${table}: ${error.message}`);
      }
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  }
  async function downloadRecordsBackup(btn) {
    const stamp = new Date();
    const out = [`-- ${ORG} Employee Portal — all records, ${stamp.toLocaleString()}`,
      '-- Made with Audit Log → Download all records. To restore into a NEW Supabase project:',
      '--   1. Run schema.sql in its SQL Editor.   2. Run this whole file there.',
      '--   3. Point config.js at the new project, upload the website, and set up the email settings and functions (see README).',
      '--   4. Everyone signs in with "Forgot password" once (passwords can\'t be copied).',
      '-- Not included: unsigned timesheet drafts, other people\'s private calendar events, reminder bookkeeping.',
      '', 'begin;', 'set local session_replication_role = replica;   -- load as-is: no checks, no audit entries, no emails', ''];
    const counts = [];
    for (const [table, order] of BACKUP_TABLES) {
      btn.textContent = `Reading ${table.replace(/_/g, ' ')}…`;
      const rows = await fetchAll(table, order);
      if (rows === null) continue;
      counts.push(`${table}: ${rows.length}`);
      if (table === 'profiles') {
        // the logins themselves, same ids, so every record still points at the right person
        const people = rows.filter((p) => p.email);
        if (people.length) {
          out.push('-- Logins (no passwords: each person uses "Forgot password")');
          for (let i = 0; i < people.length; i += 200) {
            const chunk = people.slice(i, i + 200);
            out.push(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change) values\n${chunk.map((p) =>
              `  ('00000000-0000-0000-0000-000000000000', ${sqlVal(p.id)}, 'authenticated', 'authenticated', ${sqlVal(p.email)}, '', now(), '{"provider":"email","providers":["email"]}', ${sqlVal({ full_name: p.full_name || '' })}, ${sqlVal(p.created_at || stamp.toISOString())}, now(), '', '', '', '')`).join(',\n')}\non conflict (id) do nothing;`);
            out.push(`insert into auth.identities (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at) values\n${chunk.map((p) =>
              `  (gen_random_uuid(), ${sqlVal(p.id)}, ${sqlVal(p.id)}, ${sqlVal({ sub: p.id, email: p.email, email_verified: true })}, 'email', now(), now(), now())`).join(',\n')}\non conflict do nothing;`);
          }
          out.push('');
        }
      }
      if (!rows.length) continue;
      const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      out.push(`-- ${table} (${rows.length})`);
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        out.push(`insert into public.${table} (${cols.join(', ')})${table === 'audit_log' ? ' overriding system value' : ''} values\n${chunk.map((r) =>
          `  (${cols.map((c) => sqlVal(r[c])).join(', ')})`).join(',\n')}\non conflict do nothing;`);
      }
      out.push('');
    }
    out.push("select setval(pg_get_serial_sequence('public.audit_log', 'id'), greatest(coalesce((select max(id) from public.audit_log), 1), 1));",
      'commit;', '', `-- Counts: ${counts.join(', ')}`, '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([out.join('\n')], { type: 'text/plain' }));
    a.download = `${(PORTAL_LABEL || 'sheriffs-office').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-all-records-${isoDate(stamp)}.sql`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return counts;
  }

  views.audit = async (el) => {
    const f = state.audit;
    const people = await loadPeople();
    let q = sb.from('audit_log').select('*', { count: 'exact' });
    if (f.actor) q = f.actor === 'system' ? q.is('actor', null) : q.eq('actor', f.actor);
    if (f.subject) q = q.eq('subject', f.subject);
    if (f.area) q = q.eq('table_name', f.area);
    if (f.from) q = q.gte('at', new Date(`${f.from}T00:00`).toISOString());
    if (f.to) q = q.lt('at', addDays(parseDate(f.to), 1).toISOString());
    const from = f.page * AUDIT_PER_PAGE;
    const { data, error, count } = await q.order('at', { ascending: false }).range(from, from + AUDIT_PER_PAGE - 1);
    if (error) throw error;
    const total = count || 0, pages = Math.max(1, Math.ceil(total / AUDIT_PER_PAGE));
    const personOpts = (sel, extra = '') => `<option value="">Anyone</option>${extra}${people.map((p) =>
      `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.full_name || p.email)}${p.active === false ? ' (deactivated)' : ''}</option>`).join('')}`;

    el.innerHTML = `
      <section class="card">
        <h2>Audit log</h2>
        <p class="muted">Every change made in the portal, recorded by the database. Entries can’t be edited or deleted.</p>
        <form id="audit-f" class="row end audit-filters">
          <label>Done by<select name="actor">${personOpts(f.actor, `<option value="system" ${f.actor === 'system' ? 'selected' : ''}>Supabase dashboard / system</option>`)}</select></label>
          <label>About person<select name="subject">${personOpts(f.subject)}</select></label>
          <label>Area<select name="area"><option value="">All areas</option>${AUDIT_AREAS.map(([k, l]) => `<option value="${k}" ${k === f.area ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label>From<input type="date" name="from" value="${esc(f.from)}"></label>
          <label>To<input type="date" name="to" value="${esc(f.to)}"></label>
          <button class="btn" type="submit">Filter</button>
          ${f.actor || f.subject || f.area || f.from || f.to ? '<button class="btn" type="button" id="audit-clear">Clear</button>' : ''}
        </form>
        ${data.length ? `<div class="table-wrap"><table class="list audit">
          <thead><tr><th>When</th><th>Done by</th><th>About</th><th>What happened</th><th></th></tr></thead>
          <tbody>${data.map((r) => `<tr class="audit-row">
            <td class="nowrap">${esc(fmtDateTime(r.at))}</td>
            <td>${r.actor ? esc(r.actor_name || personName(r.actor, 'Unknown')) : '<span class="muted">Dashboard / system</span>'}</td>
            <td>${r.subject ? esc(personName(r.subject, '—')) : '<span class="muted">—</span>'}</td>
            <td class="audit-what"><span class="tag tag-${r.action}">${esc(r.action)}</span> ${esc(auditSummary(r))}</td>
            <td class="right"><button class="btn small" data-audit="${r.id}">Details</button></td>
          </tr><tr class="audit-detail hidden" id="ad-${r.id}"><td colspan="5">${auditDetails(r)}</td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="muted">Nothing found.</p>'}
        <div class="pager">
          <button class="btn small" id="au-prev" ${f.page === 0 ? 'disabled' : ''}>‹ Newer</button>
          <span>Page ${f.page + 1} of ${pages} · ${total} entr${total === 1 ? 'y' : 'ies'}</span>
          <button class="btn small" id="au-next" ${f.page + 1 >= pages ? 'disabled' : ''}>Older ›</button>
        </div>
      </section>`;

    const form = $('#audit-f');
    form.onsubmit = (e) => {
      e.preventDefault();
      Object.assign(f, { actor: form.actor.value, subject: form.subject.value, area: form.area.value,
        from: form.from.value, to: form.to.value, page: 0 });
      showView('audit');
    };
    ['actor', 'subject', 'area'].forEach((n) => { form[n].onchange = () => form.requestSubmit(); });
    if ($('#audit-clear')) $('#audit-clear').onclick = () => { Object.assign(f, { actor: '', subject: '', area: '', from: '', to: '', page: 0 }); showView('audit'); };
    $('#au-prev').onclick = () => { f.page--; showView('audit'); };
    $('#au-next').onclick = () => { f.page++; showView('audit'); };
    $$('[data-audit]', el).forEach((b) => {
      b.onclick = () => {
        const row = $(`#ad-${b.dataset.audit}`);
        row.classList.toggle('hidden');
        b.textContent = row.classList.contains('hidden') ? 'Details' : 'Hide';
      };
    });
  };

  /* ---------------- manager: one person's profile (everything about them in one place) ---------------- */
  // Manager: open the timesheet form for someone else (they sign it afterwards)
  function fillOutFor(id, period) {
    state.tsFor = id;
    state.tsPeriod = period || null;
    showView('tsfor');
    window.scrollTo(0, 0);
  }
  function openProfile(id) {
    state.profileId = id;
    showView('person');
    window.scrollTo(0, 0);
  }
  // Any name button with data-person opens that profile
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-person]');
    if (b && isManager()) { e.preventDefault(); openProfile(b.dataset.person); }
  });

  views.person = async (el) => {
    await loadPeople();
    const id = state.profileId, p = state.people[id];
    if (!p) { el.innerHTML = '<section class="card"><p>That person wasn’t found.</p><button class="btn" id="pf-back">← People</button></section>'; $('#pf-back').onclick = () => showView('team'); return; }
    const comp = hasComp(p), uni = on('uniforms'), od = on('offduty');
    const [ts, to, cBals, cAdj, uBals, uOrd, uAdj, odReq, duties, assigns] = await Promise.all([
      sb.from('timesheets').select('*').eq('user_id', id).order('period_start', { ascending: false }),
      sb.from('time_off_requests').select('*').eq('user_id', id).order('start_date', { ascending: false }),
      comp ? compBalances() : [],
      comp ? sb.from('comp_adjustments').select('*').eq('user_id', id).order('created_at', { ascending: false }) : { data: [] },
      uni ? uniformBalances() : [],
      uni ? sb.from('uniform_orders').select('*').eq('user_id', id).order('created_at', { ascending: false }) : { data: [] },
      uni ? sb.from('uniform_adjustments').select('*').eq('user_id', id).order('created_at', { ascending: false }) : { data: [] },
      od ? sb.from('offduty_requests').select('*').eq('user_id', id).order('created_at', { ascending: false }) : { data: [] },
      loadDuties(), loadAssignments()
    ]);
    for (const r of [ts, to, cAdj, uOrd, uAdj, odReq]) if (r.error) throw r.error;
    let jobs = {};
    if (odReq.data.length) {
      const j = await sb.from('offduty_jobs').select('*').in('id', [...new Set(odReq.data.map((r) => r.job_id))]);
      if (j.error) throw j.error;
      jobs = Object.fromEntries(j.data.map((x) => [x.id, x]));
    }
    const cb = cBals.find((b) => b.user_id === id);
    const ub = uBals.find((b) => b.user_id === id);
    const fy = ub?.fy_start;
    const myDuties = duties.filter((d) => d.active && !d.everyone && assigns.some((a) => a.user_id === id && a.duty_id === d.id));
    const waitingTs = ts.data.filter((t) => t.status === 'submitted').length;
    const waitingTo = to.data.filter((r) => r.status === 'pending').length;
    const waitingUo = uOrd.data.filter((o) => o.status === 'pending').length;
    const chips = [
      roleLabel(p),
      p.timeoff_approver ? 'Approves time off' : '',
      on('stats') && p.patrol ? `Patrol${p.shift ? ' · ' + p.shift + ' Shift' : ''}` : on('shifts') && p.shift ? `${p.shift} Shift` : '',
      on('shifts') && p.is_supervisor && !p.shift ? 'Supervisor' : '',
      on('stats') && p.reports_to ? `Reports to ${personName(p.reports_to)}` : '',
      p.hours_cap ? `Capped at ${hrs(p.hours_cap)} hrs` : '',
      p.no_timesheet ? 'No timesheets here' : '',
      ...myDuties.map((d) => d.name)
    ].filter(Boolean);
    const tile = (title, big, sub, buttons = '') => `<div class="pf-tile"><div class="pf-tile-title">${title}</div>
      <div class="pf-tile-big">${big}</div>${sub ? `<div class="hint">${sub}</div>` : ''}${buttons ? `<div class="pf-tile-actions">${buttons}</div>` : ''}</div>`;
    const ago = (d) => esc(fmtShort(isoDate(new Date(d))));

    el.innerHTML = `
      <button class="btn-link" type="button" id="pf-back">← People</button>
      <section class="card pf-head">
        <div class="pf-name">
          <h2>${esc(p.full_name || '(no name)')}</h2>
          <div class="muted">${esc(p.email || '')}</div>
          <div class="pf-chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join(' ')}</div>
        </div>
        <div class="pf-head-actions"><button class="btn" id="pf-edit" type="button">Edit</button></div>
        ${p.active === false ? `<p class="notice warn pf-off">Deactivated ${esc(fmtDateTime(p.deactivated_at))}. They can’t sign in. <button class="btn small" id="pf-reactivate" type="button">Reactivate</button></p>` : ''}
      </section>

      <section class="pf-tiles">
        ${tile('Timesheets', waitingTs ? `${waitingTs} waiting` : (ts.data[0] ? badge(ts.data[0].status) : '—'),
          ts.data[0] ? `Latest: ${esc(periodLabel(ts.data[0].period_start))}` : 'None yet')}
        ${tile('Time off', waitingTo ? `${waitingTo} pending` : 'None pending', `${to.data.filter((r) => r.type !== 'comp_earned' && r.status === 'approved').length} approved in all`)}
        ${comp ? tile('Comp time', `${hrs(cb?.balance || 0)} <small>hrs</small>`,
          Number(cb?.pending_earned) || Number(cb?.pending_used) ? `Waiting: ${Number(cb.pending_earned) ? '+' + hrs(cb.pending_earned) : ''}${Number(cb.pending_earned) && Number(cb.pending_used) ? ', ' : ''}${Number(cb.pending_used) ? '−' + hrs(cb.pending_used) : ''}` : 'Nothing waiting',
          `<button class="btn small" id="pf-comp-adj" type="button">Adjust</button>`) : ''}
        ${uni ? tile('Uniform allowance', `${money(ub?.balance ?? 0)} <small>left</small>`,
          `${esc(fyLabel(fy))}${waitingUo ? ` · ${waitingUo} request${waitingUo > 1 ? 's' : ''} waiting` : ''}`,
          `<button class="btn small" id="pf-uo-adj" type="button">Adjust</button>${canApproveTimeOff() && p.active !== false && id !== me() ? '<button class="btn small" id="pf-uo-new" type="button">Enter an order</button>' : ''}`) : ''}
      </section>

      <section class="card"><div class="pf-sec-head"><h2>Timesheets <span class="count muted-count">${ts.data.length}</span></h2>
        ${p.active !== false && id !== me() ? '<button class="btn small" id="pf-ts-new" type="button">Fill out / fix a timesheet</button>' : ''}</div><div id="pf-ts">${timesheetTable(ts.data, 'person')}</div></section>
      <section class="card"><h2>${comp ? 'Time off &amp; comp time' : 'Time off'} <span class="count muted-count">${to.data.length}</span></h2>
        <div id="pf-to">${timeOffTable(to.data, 'person')}</div>
        ${cAdj.data.length ? `<details class="fold"><summary><h3>Comp time adjustments</h3></summary>
          <ul class="plain">${cAdj.data.map((a) => `<li>${Number(a.hours) > 0 ? '+' : '−'}${hrs(Math.abs(a.hours))} hrs — ${esc(a.note)} <span class="muted">(${ago(a.created_at)}${a.created_by ? ', ' + esc(personName(a.created_by)) : ''})</span></li>`).join('')}</ul></details>` : ''}
      </section>
      ${uni ? `<section class="card"><h2>Uniforms &amp; equipment <span class="count muted-count">${uOrd.data.length}</span></h2>
        <div id="pf-uo">${uniformTable(uOrd.data, 'person')}</div>
        ${uAdj.data.length ? `<details class="fold"><summary><h3>Allowance adjustments</h3></summary>
          <ul class="plain">${uAdj.data.map((a) => `<li>${Number(a.amount) > 0 ? '+' : '−'}${money(Math.abs(a.amount))} — ${esc(a.note)} <span class="muted">(${esc(fyLabel(a.fy_start))}, ${ago(a.created_at)})</span></li>`).join('')}</ul></details>` : ''}
      </section>` : ''}
      ${od ? `<section class="card"><h2>Off-duty jobs <span class="count muted-count">${odReq.data.length}</span></h2>
        ${odReq.data.length ? `<div class="table-wrap"><table class="list"><thead><tr><th>Job</th><th>When</th><th>Status</th></tr></thead><tbody>
          ${odReq.data.map((r) => { const j = jobs[r.job_id] || {}; return `<tr><td>${esc(j.title || 'Removed job')}</td><td>${j.starts_at ? esc(fmtWhen(j.starts_at, j.ends_at, false)) : '—'}</td>
            <td><span class="badge badge-${r.status === 'requested' ? 'pending' : r.status === 'approved' ? 'approved' : 'denied'}">${esc({ requested: 'Requested', approved: 'Approved', declined: 'Declined', withdrawn: 'Withdrawn' }[r.status] || r.status)}</span></td></tr>`; }).join('')}
        </tbody></table></div>` : '<p class="muted">Nothing here yet.</p>'}</section>` : ''}`;

    $('#pf-back').onclick = () => showView('team');
    $('#pf-edit').onclick = (e) => withBusy(e.target, () => editPerson(p));
    $('#pf-reactivate')?.addEventListener('click', (e) => setActive(e.target, p, true));
    bindTimesheetButtons($('#pf-ts'), ts.data);
    $('#pf-ts-new')?.addEventListener('click', () => fillOutFor(id));
    bindTimeOffButtons($('#pf-to'), to.data);
    if (uni) bindUniformButtons($('#pf-uo'), uOrd.data);
    $('#pf-comp-adj')?.addEventListener('click', () => adjustComp(p, Number(cb?.balance) || 0));
    $('#pf-uo-adj')?.addEventListener('click', () => adjustUniform(p, Number(ub?.balance) || 0));
    $('#pf-uo-new')?.addEventListener('click', () => { state.uoFor = id; showView('uniforms'); });
  };

  // Comp time adjustment (starting balance from paper, or fixing a mistake)
  function adjustComp(p, balance) {
    openModal(`
      <h2 class="modal-head">Adjust comp time — ${esc(p.full_name)}</h2>
      <p>Current balance: <strong>${esc(hrs(balance))} hrs</strong></p>
      <form id="adj-form" autocomplete="off">
        <div class="row">
          <label class="narrow">Hours<input type="number" name="hours" step="0.25" inputmode="decimal" required placeholder="e.g. 24 or -4"></label>
          <label class="grow">Note<input name="note" required placeholder="e.g. Starting balance from paper records"></label>
        </div>
        <p class="hint" id="adj-hint">Positive adds hours, negative takes them away. Adjustments can’t be edited or deleted — fix a mistake with another adjustment.</p>
        <div class="actions"><button class="btn primary" type="submit">Save adjustment</button><button class="btn" type="button" id="adj-cancel">Cancel</button></div>
      </form>`);
    const f = $('#adj-form');
    f.hours.oninput = () => { const h = Number(f.hours.value) || 0; $('#adj-hint').textContent = h ? `New balance will be ${hrs(balance + h)} hrs.` : 'Positive adds hours, negative takes them away.'; };
    $('#adj-cancel').onclick = closeModal;
    f.onsubmit = (e) => {
      e.preventDefault();
      const hours = Number(f.hours.value);
      withBusy(f.querySelector('[type=submit]'), async () => {
        if (!hours || !isHalfStep(Math.abs(hours))) throw new Error('Hours must be in quarter-hour steps and not 0 (for example 24, 2.5 or -4).');
        const { error } = await sb.from('comp_adjustments').insert({ user_id: p.id, hours, note: f.note.value.trim() });
        if (error) throw error;
        closeModal();
        toast('Comp balance adjusted.');
        showView(state.view);
      });
    };
  }

  // Uniform allowance adjustment (money already spent on paper this year, or fixing a mistake)
  function adjustUniform(p, balance) {
    openModal(`
      <h2 class="modal-head">Adjust uniform allowance — ${esc(p.full_name)}</h2>
      <p>Left this year: <strong>${money(balance)}</strong></p>
      <form id="uadj-form" autocomplete="off">
        <div class="row">
          <label class="narrow">Amount<input type="number" name="amount" step="0.01" inputmode="decimal" required placeholder="e.g. -120 or 50"></label>
          <label class="grow">Note<input name="note" required placeholder="e.g. Spent on paper in October"></label>
        </div>
        <p class="hint" id="uadj-hint">Negative takes money away (already spent), positive adds it. Adjustments can’t be edited or deleted — fix a mistake with another adjustment.</p>
        <div class="actions"><button class="btn primary" type="submit">Save adjustment</button><button class="btn" type="button" id="uadj-cancel">Cancel</button></div>
      </form>`);
    const af = $('#uadj-form');
    af.amount.oninput = () => { const a = Number(af.amount.value) || 0; $('#uadj-hint').textContent = a ? `They’ll have ${money(balance + a)} left.` : 'Negative takes money away (already spent), positive adds it.'; };
    $('#uadj-cancel').onclick = closeModal;
    af.onsubmit = (ev) => {
      ev.preventDefault();
      const amount = Math.round(Number(af.amount.value) * 100) / 100;
      withBusy(af.querySelector('[type=submit]'), async () => {
        if (!amount) throw new Error('Enter an amount that isn’t 0 (for example -120 or 50).');
        const { error } = await sb.from('uniform_adjustments').insert({ user_id: p.id, amount, note: af.note.value.trim() });
        if (error) throw error;
        closeModal();
        toast('Allowance adjusted.');
        showView(state.view);
      });
    };
  }

  /* ---------------- manager: team & special duties ---------------- */
  // One person's settings, in a pop-up (from People or their profile)
  async function editPerson(p) {
    const [duties, assigns] = await Promise.all([loadDuties(), loadAssignments()]);
    const has = new Set(assigns.map((a) => `${a.user_id}|${a.duty_id}`));
    const active = duties.filter((d) => d.active);
    const supervisors = Object.values(state.people).filter((x) => x.active !== false && x.is_supervisor);
    const self = p.id === me();
    const dutyBoxes = active.length ? active.map((d) => d.everyone
      ? `<span class="chip muted-chip" title="Shown on everyone’s timesheet">${esc(d.name)} (all)</span>`
      : `<label class="chip-check"><input type="checkbox" data-duty="${d.id}" ${has.has(`${p.id}|${d.id}`) ? 'checked' : ''}><span>${esc(d.name)}</span></label>`).join('')
      : '<span class="muted">None set up yet (see Special duties setup).</span>';
    const lockApprover = !!p.timeoff_approver && !canSetApprovers();   // e.g. a clerk editing the sheriff
    openModal(`
      <h2 class="modal-head">${esc(p.full_name || p.email)}</h2>
      <form id="person-form" autocomplete="off">
        <div class="row">
          <label>Name (prints on timesheets)<input name="full_name" value="${esc(p.full_name)}" required></label>
          <label>Role<select name="role" ${self ? 'disabled title="You can’t change your own role"' : lockApprover ? 'disabled title="Only the sheriff or chief deputy can change this"' : ''}>
            <option value="employee" ${p.role === 'employee' ? 'selected' : ''}>Employee</option>
            <option value="manager" ${p.role === 'manager' ? 'selected' : ''}>Manager</option>
          </select></label>
        </div>
        <p class="muted" style="margin-top:-.4rem">${esc(p.email)}</p>

        <fieldset class="person-set" id="person-usual">
          <legend>Usual hours</legend>
          ${usualPicker(p.usual_in, p.usual_out)}
          <p class="hint">Shows at the top of the Time in list on their timesheet, so one pick fills in their shift. They can change it too.</p>
        </fieldset>

        <fieldset class="person-set">
          <legend>Special duties</legend>
          <div class="duty-checks">${dutyBoxes}</div>
        </fieldset>

        ${'hours_cap' in p ? `<fieldset class="person-set">
          <legend>Timesheets</legend>
          <label class="check"><input type="checkbox" name="no_timesheet" ${p.no_timesheet ? 'checked' : ''}> <span><strong>Doesn’t do timesheets here</strong> — no reminder emails or banners, and not listed under “Haven’t submitted”. They can still use My Timesheets.</span></label>
          <label class="narrow">Cap paid hours per pay period<input type="number" name="hours_cap" min="1" step="0.25" inputmode="decimal" placeholder="No cap" value="${p.hours_cap ? esc(Number(p.hours_cap)) : ''}"></label>
          <p class="hint">E.g. 80. Regular, holiday, vacation and sick hours over the cap print as <strong>Comp Time Earned</strong> on their timesheet instead of being paid. Special duties (like Traffic OT) are still paid.</p>
        </fieldset>` : ''}

        ${compPerPerson && 'comp_time' in p ? `<fieldset class="person-set">
          <legend>Comp time</legend>
          <label class="check"><input type="checkbox" name="comp_time" ${p.comp_time ? 'checked' : ''}> <span><strong>Has comp time</strong> — can log comp time earned, see their balance and use comp time off.</span></label>
        </fieldset>` : ''}

        ${'timeoff_approver' in p ? `<fieldset class="person-set">
          <legend>Time off</legend>
          <label class="check"><input type="checkbox" name="timeoff_approver" ${p.timeoff_approver ? 'checked' : ''} ${canSetApprovers() ? '' : 'disabled'}> <span><strong>Approves time off</strong> — gets an email for every time-off request and every off-duty job request. When anyone is ticked, only they can approve or deny time off (e.g. the sheriff and chief deputy). Managers only.${canSetApprovers() ? '' : ' <em>Only the sheriff or chief deputy can change this.</em>'}</span></label>
        </fieldset>` : ''}

        <fieldset class="person-set" ${on('shifts') || on('stats') ? '' : 'hidden'}>
          <legend>${on('stats') ? 'Shift, supervisor & patrol stats' : 'Shift & supervisor'}</legend>
          <label class="check" ${on('stats') ? '' : 'hidden'}><input type="checkbox" name="patrol" ${p.patrol ? 'checked' : ''}> <span><strong>Patrol</strong> — logs stats and shows up in them</span></label>
          <div class="row">
            <label>Shift<select name="shift"><option value="">No shift</option>${SHIFTS.map((x) => `<option value="${x}" ${p.shift === x ? 'selected' : ''}>${x} Shift</option>`).join('')}</select></label>
            <label ${on('stats') ? '' : 'hidden'}>Reports to<select name="reports_to"><option value="">No supervisor</option>${supervisors.filter((x) => x.id !== p.id).map((x) =>
              `<option value="${x.id}" ${p.reports_to === x.id ? 'selected' : ''}>${esc(x.full_name || x.email)}</option>`).join('')}</select></label>
          </div>
          <label class="check"><input type="checkbox" name="is_supervisor" ${p.is_supervisor ? 'checked' : ''}> <span><strong>Supervisor</strong> — approves vacation, sick and comp time used for their shift${on('stats') ? ', and sees the stats of deputies who report to them' : ''}</span></label>
        </fieldset>

        <div class="actions">
          <button class="btn primary" type="submit">Save</button>
          <button class="btn" type="button" id="person-cancel">Cancel</button>
          ${self || lockApprover ? '' : `<button class="btn danger" type="button" id="person-deactivate" style="margin-left:auto">Deactivate</button>`}
        </div>
      </form>`);

    const f = $('#person-form');
    bindUsualPicker($('#person-usual'));
    $('#person-cancel').onclick = closeModal;
    f.onsubmit = (e) => {
      e.preventDefault();
      const update = {
        full_name: f.full_name.value.trim(),
        patrol: f.patrol.checked,
        shift: f.shift.value || null,
        is_supervisor: f.is_supervisor.checked,
        reports_to: f.reports_to.value || null
      };
      if (!self && !lockApprover) update.role = f.role.value;
      if (f.comp_time) update.comp_time = f.comp_time.checked;
      if (f.hours_cap) {
        update.no_timesheet = f.no_timesheet.checked;
        const cap = f.hours_cap.value.trim() === '' ? null : Number(f.hours_cap.value);
        if (cap !== null && !(cap > 0 && isHalfStep(cap))) { toast('The hours cap must be a number like 80 (quarter hours are OK), or blank for no cap.', true); return; }
        update.hours_cap = cap;
      }
      if (f.timeoff_approver && !f.timeoff_approver.disabled) {
        update.timeoff_approver = f.timeoff_approver.checked;
        if (update.timeoff_approver && (update.role || p.role) !== 'manager') { toast('Only managers can approve time off. Change their role to Manager first.', true); return; }
      }
      let usual;
      try { usual = readUsualPicker($('#person-usual')); } catch (err) { toast(err.message, true); return; }
      if (!usual) { toast('Pick both times for the custom usual hours, or choose None.', true); return; }
      Object.assign(update, usual);
      const checks = $$('input[data-duty]', f);
      const add = checks.filter((c) => c.checked && !has.has(`${p.id}|${c.dataset.duty}`)).map((c) => c.dataset.duty);
      const remove = checks.filter((c) => !c.checked && has.has(`${p.id}|${c.dataset.duty}`)).map((c) => c.dataset.duty);
      withBusy(f.querySelector('[type=submit]'), async () => {
        if (!update.full_name) throw new Error('Name can’t be empty.');
        const { error } = await sb.from('profiles').update(update).eq('id', p.id);
        if (error) throw error;
        if (add.length) {
          const r = await sb.from('profile_duties').insert(add.map((duty_id) => ({ user_id: p.id, duty_id })));
          if (r.error) throw r.error;
        }
        if (remove.length) {
          const r = await sb.from('profile_duties').delete().eq('user_id', p.id).in('duty_id', remove);
          if (r.error) throw r.error;
        }
        if (p.is_supervisor && !update.is_supervisor) {
          // no longer a supervisor: their deputies now report to no one
          const r = await sb.from('profiles').update({ reports_to: null }).eq('reports_to', p.id);
          if (r.error) throw r.error;
        }
        if (self) Object.assign(state.profile, update);
        closeModal();
        toast('Saved.');
        showView(state.view);
      });
    };
    $('#person-deactivate')?.addEventListener('click', (e) => setActive(e.target, p, false));
  }

  async function setActive(b, p, activeFlag) {
    const name = p.full_name || p.email;
    const msg = activeFlag
      ? `Reactivate ${name}? They’ll be able to sign in and submit timesheets again.`
      : `Deactivate ${name}?\n\nThey’ll be locked out right away. Their timesheets and time off are kept. Any timesheet or time off they already submitted stays in Approvals so you can still approve their final pay.`;
    if (!(await askConfirm({ title: activeFlag ? `Reactivate ${name}?` : `Deactivate ${name}?`, body: `<p>${esc(msg.replace(/^[^?]*\?\s*/, ''))}</p>`, ok: activeFlag ? 'Reactivate' : 'Deactivate', danger: !activeFlag }))) return;
    withBusy(b, async () => {
      const { error } = await sb.from('profiles').update({ active: activeFlag }).eq('id', p.id);
      if (error) throw error;
      closeModal();
      toast(activeFlag ? 'Reactivated.' : 'Deactivated.');
      showView(state.view);
    });
  }

  // Invite someone (People and Settings): they get an email to set their password
  function openInvite() {
    openModal(`
      <h2 class="modal-head">Invite someone</h2>
      <form id="invite-form" autocomplete="off">
        <label>Full name<input name="full_name" required placeholder="e.g. John Doe"></label>
        <label>Email<input type="email" name="email" required placeholder="name@example.com"></label>
        <label>Role<select name="role"><option value="employee">Employee</option><option value="manager">Manager</option></select></label>
        <p class="hint">They’ll get an email to set their password. Then open their profile on People to set duties, shift and settings.</p>
        <div class="actions"><button class="btn primary" type="submit">Send invite</button><button class="btn" type="button" id="invite-cancel">Cancel</button></div>
      </form>`);
    $('#invite-cancel').onclick = closeModal;
    $('#invite-form').onsubmit = (e) => {
      e.preventDefault();
      const f = e.target;
      withBusy(f.querySelector('[type=submit]'), async () => {
        const { data, error } = await sb.functions.invoke('invite-user', {
          body: { email: f.email.value, full_name: f.full_name.value, role: f.role.value,
                  redirect_to: location.origin + location.pathname }
        });
        if (error) throw new Error(await functionError(error, 'invite-user'));
        if (data?.error) throw new Error(data.error);
        closeModal();
        toast(`Invite sent to ${f.email.value}.`);
        showView(state.view);
      });
    };
  }

  views.team = async (el) => {
    const [people, duties, assigns, cBals, uBals] = await Promise.all([loadPeople(), loadDuties(), loadAssignments(),
      on('comp') ? compBalances() : [], on('uniforms') ? uniformBalances() : []]);
    const has = new Set(assigns.map((a) => `${a.user_id}|${a.duty_id}`));
    const active = duties.filter((d) => d.active);
    const current = people.filter((p) => p.active !== false);
    const former = people.filter((p) => p.active === false);
    const tf = state.teamFilter || (state.teamFilter = { q: '', show: '' });
    const comp = Object.fromEntries(cBals.map((b) => [b.user_id, b]));
    const uni = Object.fromEntries(uBals.map((b) => [b.user_id, b]));
    const showComp = on('comp') && (!compPerPerson || people.some((p) => p.comp_time)), showUni = on('uniforms'), showShift = on('shifts');

    const chips = (p) => [
      // a special duty named like the role (e.g. a "Supervisor" duty) isn't shown twice
      ...active.filter((d) => !d.everyone && has.has(`${p.id}|${d.id}`) && !(on('shifts') && p.is_supervisor && /^supervisor/i.test(d.name)))
        .map((d) => `<span class="chip" title="Special duty">${esc(d.name)}</span>`),
      p.hours_cap ? `<span class="chip muted-chip">${hrs(p.hours_cap)}-hr cap</span>` : '',
      p.no_timesheet ? '<span class="chip muted-chip">No timesheets</span>' : ''
    ].filter(Boolean).join(' ');
    const matches = (p) => {
      const q = tf.q.trim().toLowerCase();
      if (q && !`${p.full_name} ${p.email}`.toLowerCase().includes(q)) return false;
      if (tf.show === 'A' || tf.show === 'B') return p.shift === tf.show;
      if (tf.show === 'patrol') return !!p.patrol;
      if (tf.show === 'nonpatrol') return !p.patrol;
      if (tf.show === 'supervisor') return !!p.is_supervisor;
      if (tf.show === 'manager') return p.role === 'manager';
      if (tf.show === 'nosup') return p.patrol && !p.reports_to;
      return true;
    };
    const SHOW = [['', 'Everyone'], ...(on('shifts') ? [['A', 'A Shift'], ['B', 'B Shift'], ['supervisor', 'Supervisors']] : []),
      ...(on('stats') ? [['patrol', 'Patrol'], ['nonpatrol', 'Not patrol'], ['nosup', 'Patrol with no supervisor']] : []), ['manager', 'Managers']];
    const compCell = (p) => (!compPerPerson || p.comp_time) && comp[p.id] ? hrs(comp[p.id].balance) : '—';

    el.innerHTML = `
      <section class="card">
        <div class="row end team-tools">
          <label class="grow">Find<input id="tm-q" type="search" placeholder="Name or email" value="${esc(tf.q)}"></label>
          <label>Show<select id="tm-show">${SHOW.map(([k, l]) => `<option value="${k}" ${tf.show === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <button class="btn" type="button" id="tm-invite">+ Invite someone</button>
        </div>
        <div class="table-wrap"><table class="list team-list">
          <thead><tr><th>Name <span class="count muted-count">${current.length}</span></th><th>Role</th>${showShift ? '<th>Shift</th>' : ''}${showComp ? '<th class="num" title="Comp time each person has left, in hours">Comp balance (hrs)</th>' : ''}${showUni ? '<th class="num">Uniform left</th>' : ''}</tr></thead>
          <tbody>${current.map((p) => `<tr data-id="${p.id}" class="click-row">
            <td><div class="tm-name"><button type="button" class="btn-link name-link" data-person="${p.id}">${esc(p.full_name || '(no name)')}</button> ${chips(p)}</div><div class="tm-email">${esc(p.email)}</div></td>
            <td>${esc(roleLabel(p))}</td>
            ${showShift ? `<td>${esc(p.shift || '—')}</td>` : ''}
            ${showComp ? `<td class="num">${compCell(p)}</td>` : ''}
            ${showUni ? `<td class="num">${uni[p.id] ? money(uni[p.id].balance) : '—'}</td>` : ''}
          </tr>`).join('')}</tbody>
        </table></div>
        <p class="muted hint" id="tm-none" hidden>No one matches.</p>
        <p class="hint">Click anyone to open their profile: settings (Edit), balances (Adjust) and all their records.
          ${showComp || showUni ? `Download balances: ${showComp ? '<button class="btn-link" type="button" id="comp-csv">Comp time</button>' : ''}${showComp && showUni ? ' · ' : ''}${showUni ? '<button class="btn-link" type="button" id="uo-csv">Uniforms</button>' : ''}.` : ''}</p>
      </section>

      ${former.length ? `<section class="card">
        <details class="fold">
          <summary><h2>Deactivated <span class="count muted-count">${former.length}</span></h2></summary>
          <p class="muted">These people can’t sign in. Their records are kept — click a name to see them.</p>
          <div class="table-wrap"><table class="list">
            <thead><tr><th>Name</th><th>Email</th><th>Deactivated</th><th></th></tr></thead>
            <tbody>${former.map((p) => `<tr data-id="${p.id}">
              <td><button type="button" class="btn-link name-link" data-person="${p.id}">${esc(p.full_name || '(no name)')}</button></td><td class="muted">${esc(p.email)}</td>
              <td>${esc(fmtDateTime(p.deactivated_at))}</td>
              <td class="right"><button class="btn small p-reactivate">Reactivate</button></td>
            </tr>`).join('')}</tbody>
          </table></div>
        </details>
      </section>` : ''}`;

    // Search / filter without reloading
    const applyFilter = () => {
      let shown = 0;
      $$('.team-list tbody tr', el).forEach((tr) => {
        const ok = matches(state.people[tr.dataset.id] || {});
        tr.hidden = !ok;
        if (ok) shown++;
      });
      $('#tm-none').hidden = shown > 0;
    };
    $('#tm-q').oninput = (e) => { tf.q = e.target.value; applyFilter(); };
    $('#tm-show').onchange = (e) => { tf.show = e.target.value; applyFilter(); };
    applyFilter();
    $('#tm-invite').onclick = openInvite;
    // the whole row opens the profile
    $$('.team-list tr.click-row', el).forEach((tr) => { tr.onclick = (e) => { if (!e.target.closest('button, a')) openProfile(tr.dataset.id); }; });
    $$('.p-reactivate', el).forEach((b) => { b.onclick = () => setActive(b, state.people[b.closest('tr').dataset.id], true); });
    $('#comp-csv')?.addEventListener('click', () => downloadCSV(`comp-balances-${localToday()}.csv`, [
      ['Name', 'Balance', 'Earned (approved)', 'Used (approved)', 'Adjustments', 'Pending earned', 'Pending used'],
      ...cBals.filter((b) => b.active !== false && (!compPerPerson || state.people[b.user_id]?.comp_time))
        .map((b) => [b.full_name, Number(b.balance), Number(b.earned), Number(b.used), Number(b.adjusted), Number(b.pending_earned), Number(b.pending_used)])
    ]));
    $('#uo-csv')?.addEventListener('click', () => downloadCSV(`uniform-allowance-${localToday()}.csv`, [
      ['Name', 'Allowance year starts', 'Allowance', 'Adjusted', 'Spent (approved)', 'Waiting for approval', 'Left'],
      ...uBals.filter((b) => b.active !== false).map((b) => [b.full_name, b.fy_start, Number(b.allowance), Number(b.adjusted), Number(b.spent), Number(b.pending), Number(b.balance)])
    ]));
  };

  /* ---------------- manager: settings (set up once or rarely) ---------------- */
  views.settings = async (el) => {
    const duties = await loadDuties();
    el.innerHTML = `
      <div class="set-list">
        <div class="set-row"><div class="x"><div>Invite someone</div><div class="hint">Send a new employee their sign-up email.</div></div><button class="btn" type="button" id="st-invite">Invite</button></div>
        ${isOwner() ? `<div class="set-row"><div class="x"><div>Backups</div><div class="hint">Every record as one restore file (save one to a county drive monthly), and the database setup.</div></div>
          <div class="set-actions"><button class="btn primary" type="button" id="rec-export">Download all records</button><button class="btn" type="button" id="db-export">Download database setup</button></div></div>
        <div class="set-row"><div class="x"><div>Audit log</div><div class="hint">Every change: who, when, before → after. Only you can see it.</div></div><button class="btn" type="button" id="st-audit">Open</button></div>` : ''}
        ${cfg.OTHER_PORTAL?.url ? `<div class="set-row"><div class="x"><div>${esc(cfg.OTHER_PORTAL.label || 'Other portal')}</div><div class="hint">Opens the other portal.</div></div><a class="btn" href="${esc(cfg.OTHER_PORTAL.url)}">Open ↗</a></div>` : ''}
      </div>
      <section class="card" style="margin-top:1rem">
        <details class="fold" ${state.teamOpenDuties ? 'open' : ''}>
          <summary><h2>Special duties</h2></summary>
          <p class="muted">Grant and automatic overtime lines such as K9, DEA or Supervisor. <strong>Timesheet line</strong> and <strong>Note</strong> print on the timesheet. <strong>Auto hours</strong> are filled in for the person each pay period (they can change them). <strong>Everyone</strong> shows the line on every timesheet. Untick <strong>Paid</strong> for lines that print but aren’t added to Total Hours To Be Paid (like Comp Time Earned). Turn off <strong>Active</strong> to retire a duty — past timesheets keep it. Give people a duty on their profile (Edit).</p>
          <div class="table-wrap"><table class="list duties">
            <thead><tr><th>Short name</th><th>Timesheet line</th><th>Note</th><th>Auto hours</th><th>Everyone</th><th>Paid</th><th>Active</th><th></th></tr></thead>
            <tbody>
              ${duties.map((d) => dutyRow(d)).join('')}
              ${dutyRow({ id: '', name: '', label: '', note: '', default_hours: 0, everyone: false, paid: true, active: true })}
            </tbody>
          </table></div>
        </details>
      </section>`;
    state.teamOpenDuties = false;
    $('#st-invite').onclick = openInvite;
    $('#st-audit')?.addEventListener('click', () => showView('audit'));
    $('#rec-export')?.addEventListener('click', (e) => {
      const b = e.currentTarget, label = b.textContent;
      b.disabled = true;
      downloadRecordsBackup(b).then((counts) => toast(`Downloaded: ${counts.length} tables.`))
        .catch((err) => toast(err.message || String(err), true))
        .finally(() => { b.disabled = false; b.textContent = label; });
    });
    $('#db-export')?.addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
      const { data: sql, error: err } = await sb.rpc('export_db_setup');
      if (err) throw err;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([sql], { type: 'text/plain' }));
      a.download = `database-setup-${new Date().toISOString().slice(0, 10)}.sql`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }));
    $$('.d-save', el).forEach((b) => {
      b.onclick = () => {
        const tr = b.closest('tr');
        const row = {
          name: $('.d-name', tr).value.trim(),
          label: $('.d-label', tr).value.trim(),
          note: $('.d-note', tr).value.trim(),
          default_hours: round2(num($('.d-default', tr).value)),
          everyone: $('.d-everyone', tr).checked,
          active: $('.d-active', tr).checked,
          paid: $('.d-paid', tr).checked
        };
        withBusy(b, async () => {
          if (!row.name) throw new Error('Give the duty a short name, like K9.');
          if (!isHalfStep(row.default_hours)) throw new Error('Auto hours must be in quarter-hour steps (for example 0.25, 0.5 or 4).');
          if (!row.label) row.label = row.name + ' Hours';
          const res = tr.dataset.id
            ? await sb.from('duties').update(row).eq('id', tr.dataset.id)
            : await sb.from('duties').insert(row);
          if (res.error) throw res.error.code === '23505' ? new Error('There’s already a duty with that short name.') : res.error;
          toast(tr.dataset.id ? 'Duty saved.' : 'Duty added.');
          state.teamOpenDuties = true;
          showView('settings');
        });
      };
    });
  };

  function dutyRow(d) {
    return `<tr data-id="${esc(d.id)}" class="${d.id ? '' : 'new-duty'}">
      <td><input class="d-name" value="${esc(d.name)}" placeholder="${d.id ? '' : 'New, e.g. DEA'}" aria-label="${d.id ? `Name of ${esc(d.name)}` : 'Name of the new duty'}"></td>
      <td><input class="d-label" value="${esc(d.label)}" placeholder="e.g. DEA Overtime Hours" aria-label="Timesheet line for ${d.id ? esc(d.name) : 'the new duty'}"></td>
      <td><input class="d-note" value="${esc(d.note)}" placeholder="Optional" aria-label="Note for ${d.id ? esc(d.name) : 'the new duty'}"></td>
      <td><input class="d-default" type="number" min="0" step="0.25" value="${Number(d.default_hours) || ''}" placeholder="0" aria-label="Default hours for ${d.id ? esc(d.name) : 'the new duty'}"></td>
      <td class="center"><input type="checkbox" class="d-everyone" ${d.everyone ? 'checked' : ''} aria-label="Everyone gets ${d.id ? esc(d.name) : 'the new duty'}"></td>
      <td class="center"><input type="checkbox" class="d-paid" ${d.paid !== false ? 'checked' : ''} title="Add these hours to Total Hours To Be Paid"></td>
      <td class="center"><input type="checkbox" class="d-active" ${d.active ? 'checked' : ''} aria-label="${d.id ? esc(d.name) : 'The new duty'} is active"></td>
      <td class="right"><button class="btn small ${d.id ? '' : 'primary'} d-save">${d.id ? 'Save' : 'Add'}</button></td>
    </tr>`;
  }
})();
