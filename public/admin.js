// Quiz dashboard: "Copy link" and "Text" buttons mark the person as texted.
(function () {
  const mark = (tok) => tok && fetch(`/admin/a/${tok}/manual-sent`, { method: 'POST', credentials: 'same-origin', keepalive: true })
    .then(() => {
      const st = document.querySelector(`#r-${tok} .st .pill`);
      if (st && /Not sent/.test(st.textContent)) st.textContent = 'Texted by you';
    }).catch(() => {});
  document.addEventListener('click', (e) => {
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      const text = copy.dataset.copy;
      const done = () => { copy.textContent = 'Copied ✓'; setTimeout(() => (copy.textContent = 'Copy link'), 2000); mark(copy.dataset.tok); };
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, () => window.prompt('Copy this link:', text));
      else { window.prompt('Copy this link:', text); mark(copy.dataset.tok); }
      return;
    }
    const sms = e.target.closest('a[href^="sms:"]');
    if (sms) mark(sms.dataset.tok);
  });
})();

// Search boxes: filter a table's rows by name or phone number as you type.
document.querySelectorAll('input[data-search]').forEach((box) => {
  const table = document.getElementById(box.dataset.search);
  const none = table && table.parentElement.querySelector('.none');
  if (!table) return;
  box.addEventListener('input', () => {
    const q = box.value.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    const words = q.replace(/[\d()+\-.]/g, ' ').split(/\s+/).filter(Boolean);
    let shown = 0;
    table.querySelectorAll('tr[data-s]').forEach((tr) => {
      const s = tr.dataset.s;
      const ok = !q || ((!digits || s.includes(digits)) && words.every((w) => s.includes(w)));
      tr.hidden = !ok;
      if (ok) shown++;
    });
    if (none) none.hidden = shown > 0 || !q;
  });
});

// "Who should get it?" chooser on the quiz page, and the same for the retake card.
function picker(formId, boxId, countId, field, attr) {
  const form = document.getElementById(formId);
  if (!form) return;
  const box = document.getElementById(boxId);
  const count = document.getElementById(countId);
  const boxes = () => [...form.querySelectorAll(`input[name=${field}]`)];
  const update = () => { count.textContent = boxes().filter((b) => b.checked).length; };
  form.addEventListener('change', (e) => {
    if (e.target.name === 'groups' && e.target.checked) form.querySelector('input[name=who][value=groups]').checked = true;
    const who = form.querySelector('input[name=who]:checked');
    if (box && who) box.hidden = who.value !== 'pick';
    update();
  });
  form.addEventListener('click', (e) => {
    const b = e.target.closest(`[${attr}]`);
    if (!b) return;
    boxes().forEach((c) => { if (!c.closest('tr').hidden) c.checked = b.getAttribute(attr) === 'all'; });
    update();
  });
  form.addEventListener('submit', (e) => {
    const w = form.querySelector('input[name=who]:checked');
    const who = w ? w.value : 'pick';
    if (who === 'pick' && !boxes().some((b) => b.checked)) { e.preventDefault(); alert('Tick at least one person.'); }
    if (who === 'groups' && !form.querySelector('input[name=groups]:checked')) { e.preventDefault(); alert('Tick at least one group.'); }
  });
}
picker('whoform', 'pickbox', 'pickcount', 'phones', 'data-pick');
picker('retakeform', 'retakebox', 'retakecount', 'ids', 'data-rpick');
picker('grpadd', 'grpaddbox', 'grpaddcount', 'phones', 'data-gpick');

// Delete buttons: ask "Are you sure…" with Yes / Cancel before going ahead.
(function () {
  let dlg;
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form.dataset || !form.dataset.confirm || form.dataset.ok) return;
    e.preventDefault();
    if (!window.HTMLDialogElement) { if (confirm(form.dataset.confirm)) { form.dataset.ok = '1'; form.submit(); } return; }
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.className = 'confirm';
      dlg.innerHTML = '<p></p><div class="btns"><button type="button" class="ghost" value="no">Cancel</button><button type="button" class="dangerbtn" value="yes">Yes</button></div>';
      document.body.appendChild(dlg);
    }
    dlg.querySelector('p').textContent = form.dataset.confirm;
    dlg.querySelectorAll('button').forEach((b) => { b.onclick = () => { dlg.close(); if (b.value === 'yes') { form.dataset.ok = '1'; form.submit(); } }; });
    dlg.showModal();
    dlg.querySelector('button[value=no]').focus();
  });
})();

// ?q=… fills a page's search box (used after changing someone's groups, so the list stays filtered).
(function () {
  const q = new URLSearchParams(location.search).get('q');
  const box = document.querySelector('input[data-search]');
  if (q && box) { box.value = q; box.dispatchEvent(new Event('input')); }
})();

// Employees page: change someone's group by typing in the Group box.
document.querySelectorAll('input[data-group-phone]').forEach((input) => {
  input.addEventListener('change', () => {
    const body = new URLSearchParams({ group: input.value });
    fetch(`/admin/employees/${encodeURIComponent(input.dataset.groupPhone)}/group`, { method: 'POST', body, credentials: 'same-origin' })
      .then((r) => { input.classList.toggle('saved', r.ok); input.classList.toggle('failed', !r.ok); })
      .catch(() => input.classList.add('failed'));
  });
});

// Keeps the admin up to date: when a newer version has been published, or the page has been sitting
// in the background a while, refresh it (quietly if nothing has been typed, otherwise with a banner).
(function () {
  const meta = document.querySelector('meta[name=app-version]');
  if (!meta) return;
  const mine = meta.content;
  let typed = false, hiddenAt = 0, shown = false;
  document.addEventListener('input', (e) => { if (e.target.closest('form') && e.target.type !== 'search') typed = true; });
  const banner = (msg) => {
    if (shown) return; shown = true;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'refresh-banner'; b.textContent = msg;
    b.addEventListener('click', () => location.reload());
    document.body.appendChild(b);
  };
  const refresh = (msg) => (typed ? banner(msg) : location.reload());
  const check = () => fetch('/version', { cache: 'no-store', credentials: 'same-origin' })
    .then((r) => r.json()).then((d) => { if (d.version && d.version !== mine) refresh('A new version is available. Tap to refresh'); })
    .catch(() => {});
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 30 * 60 * 1000) refresh('This page has been sitting a while. Tap to refresh');
    else check();
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted) check(); }); // page restored from the phone's back/forward cache
  setInterval(() => { if (!document.hidden) check(); }, 5 * 60 * 1000);
})();

// "Text everyone" group text buttons: build the link the way this phone's Messages app expects,
// and mark those people as texted when tapped.
(function () {
  const ua = navigator.userAgent;
  const apple = /iPhone|iPad|iPod|Macintosh/.test(ua);
  const samsung = /Samsung|SM-[A-Z0-9]/i.test(ua);
  document.querySelectorAll('a.groupsms').forEach((a) => {
    const nums = a.dataset.phones.split(',');
    const body = encodeURIComponent(a.dataset.body);
    a.href = apple ? `sms://open?addresses=${nums.join(',')}&body=${body}`
      : `sms:${nums.join(samsung ? ';' : ',')}?body=${body}`;
    a.addEventListener('click', () => {
      fetch(`/admin/quiz/${a.dataset.quiz}/manual-sent`, { method: 'POST', credentials: 'same-origin', keepalive: true, body: new URLSearchParams({ toks: a.dataset.toks }) }).catch(() => {});
      a.dataset.toks.split(',').forEach((t) => {
        const st = document.querySelector(`#r-${t} .st .pill`);
        if (st && /Not sent/.test(st.textContent)) st.textContent = 'Texted by you';
      });
      document.querySelectorAll(`a.groupsms[data-toks="${a.dataset.toks}"]`).forEach((x) => x.classList.add('done'));
    });
  });
})();
