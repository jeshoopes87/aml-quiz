// Signature pad (draw with finger/mouse) or typed signature.
(function () {
  const pad = document.getElementById('pad');
  const ctx = pad.getContext('2d');
  const form = document.getElementById('quiz');
  const typeField = document.getElementById('sigtype');
  const dataField = document.getElementById('sigdata');
  const typed = document.getElementById('typed');
  const err = document.getElementById('formerr');
  let drawing = false, hasInk = false, mode = 'drawn';

  function resetCanvas() {
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, pad.width, pad.height);
    ctx.strokeStyle = '#111'; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    hasInk = false;
  }
  resetCanvas();
  const pos = (e) => {
    const r = pad.getBoundingClientRect();
    return [(e.clientX - r.left) * (pad.width / r.width), (e.clientY - r.top) * (pad.height / r.height)];
  };
  pad.addEventListener('pointerdown', (e) => { drawing = true; pad.setPointerCapture(e.pointerId); const [x, y] = pos(e); ctx.beginPath(); ctx.moveTo(x, y); e.preventDefault(); });
  pad.addEventListener('pointermove', (e) => { if (!drawing) return; const [x, y] = pos(e); ctx.lineTo(x, y); ctx.stroke(); hasInk = true; e.preventDefault(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => pad.addEventListener(t, () => { drawing = false; }));
  document.getElementById('clear').addEventListener('click', resetCanvas);

  document.querySelectorAll('.sig-tabs button').forEach((b) => b.addEventListener('click', () => {
    mode = b.dataset.mode; typeField.value = mode;
    document.querySelectorAll('.sig-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.getElementById('draw-box').hidden = mode !== 'drawn';
    document.getElementById('type-box').hidden = mode !== 'typed';
    if (mode === 'typed' && !typed.value) typed.value = form.signed_name.value;
  }));

  form.addEventListener('submit', (e) => {
    err.hidden = true;
    if (mode === 'drawn') {
      if (!hasInk) { e.preventDefault(); err.textContent = 'Please sign in the box, or choose "Type signature".'; err.hidden = false; pad.scrollIntoView({ block: 'center' }); return; }
      dataField.value = pad.toDataURL('image/png');
    } else {
      if (typed.value.trim().length < 2) { e.preventDefault(); err.textContent = 'Please type your signature.'; err.hidden = false; return; }
      dataField.value = typed.value.trim();
    }
    form.querySelector('button:not([type])').disabled = true;
  });
})();

// Progress bar: how many questions are answered.
(function () {
  const form = document.getElementById('quiz');
  const bar = document.getElementById('progbar');
  const label = document.getElementById('progtext');
  if (!form || !bar) return;
  const sets = [...form.querySelectorAll('fieldset.q')];
  const update = () => {
    const done = sets.filter((f) => f.querySelector('input:checked')).length;
    sets.forEach((f) => f.classList.toggle('answered', !!f.querySelector('input:checked')));
    bar.style.width = (sets.length ? (100 * done) / sets.length : 0) + '%';
    label.textContent = done === sets.length ? `All ${sets.length} answered. Now sign below.` : `${done} of ${sets.length} answered`;
  };
  form.addEventListener('change', update);
  update();
})();
