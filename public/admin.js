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
