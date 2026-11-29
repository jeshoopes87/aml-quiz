// Quiz dashboard: "Copy link" and "Text" buttons mark the person as texted.
(function () {
  const mark = (tok) => fetch(`/admin/a/${tok}/manual-sent`, { method: 'POST', credentials: 'same-origin', keepalive: true })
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
    if (e.target.name === 'who') box.hidden = e.target.value !== 'pick';
    if (e.target.name === 'group') form.querySelector('input[name=who][value=group]').checked = true;
    update();
  });
  form.addEventListener('click', (e) => {
    const b = e.target.closest(`[${attr}]`);
    if (!b) return;
    boxes().forEach((c) => { if (!c.closest('tr').hidden) c.checked = b.getAttribute(attr) === 'all'; });
    update();
  });
  form.addEventListener('submit', (e) => {
    const who = form.querySelector('input[name=who]:checked').value;
    if (who === 'pick' && !boxes().some((b) => b.checked)) { e.preventDefault(); alert('Tick at least one person.'); }
  });
}
picker('whoform', 'pickbox', 'pickcount', 'phones', 'data-pick');
picker('retakeform', 'retakebox', 'retakecount', 'ids', 'data-rpick');

// Employees page: change someone's group by typing in the Group box.
document.querySelectorAll('input[data-group-phone]').forEach((input) => {
  input.addEventListener('change', () => {
    const body = new URLSearchParams({ group: input.value });
    fetch(`/admin/employees/${encodeURIComponent(input.dataset.groupPhone)}/group`, { method: 'POST', body, credentials: 'same-origin' })
      .then((r) => { input.classList.toggle('saved', r.ok); input.classList.toggle('failed', !r.ok); })
      .catch(() => input.classList.add('failed'));
  });
});
