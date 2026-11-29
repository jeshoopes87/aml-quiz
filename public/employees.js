// Employees page: open a panel from a link, read Excel/CSV files, group filter buttons.
(function () {
  const open = location.hash && document.querySelector(`details${location.hash}`);
  if (open) open.open = true;

  // The "replace this group's list" option only makes sense once a group is named.
  const group = document.getElementById('group_all');
  const replace = document.getElementById('replace');
  if (group && replace) {
    const sync = () => { replace.disabled = !group.value.trim(); if (replace.disabled) replace.checked = false; };
    group.addEventListener('input', sync); sync();
  }
  document.getElementById('imp')?.addEventListener('submit', (e) => {
    if (!document.getElementById('csvtext').value.trim()) { e.preventDefault(); alert('Choose a file (or paste rows) first.'); return; }
    if (replace && replace.checked && !confirm('Anyone in this group who isn\'t in this upload will be taken out of the group. They stay on the employee list. Continue?')) e.preventDefault();
  });

  const loadScript = (src) => new Promise((ok, fail) => {
    const s = document.createElement('script'); s.src = src; s.onload = ok;
    s.onerror = () => fail(new Error('Could not load the Excel reader. Check your internet connection, or save the file as CSV.'));
    document.head.appendChild(s);
  });
  const file = document.getElementById('csvfile');
  const msg = document.getElementById('filemsg');
  file?.addEventListener('change', async () => {
    const f = file.files[0]; if (!f) return;
    const box = document.getElementById('csvtext');
    msg.hidden = false; msg.className = 'muted'; msg.textContent = 'Reading the file…';
    try {
      let text;
      if (/\.(xlsx|xls)$/i.test(f.name)) {
        if (!window.XLSX) await loadScript('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js');
        const wb = window.XLSX.read(await f.arrayBuffer(), { type: 'array' });
        text = window.XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]], { blankrows: false });
      } else text = await f.text();
      box.value = text;
      const rows = text.split(/\r?\n/).filter((l) => l.replace(/[,\s]/g, '')).length;
      msg.className = 'okbox';
      msg.textContent = `Ready: ${f.name} has ${Math.max(rows - 1, 0)} rows (plus a header row). Choose a group if you want, then tap Upload list.`;
    } catch (e) {
      msg.className = 'err'; msg.textContent = e.message;
    }
  });

  // Group buttons fill the search box.
  document.querySelectorAll('.chip[data-filter]').forEach((b) => b.addEventListener('click', () => {
    const s = document.querySelector('input[data-search=emps]');
    s.value = b.dataset.filter; s.dispatchEvent(new Event('input'));
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === b));
  }));
})();
