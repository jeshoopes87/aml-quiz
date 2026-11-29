// "Start from a file": reads a PDF, Word file, text file or photo in the browser,
// finds the questions and answer choices, and fills in the New quiz form.
// Everything runs on the admin's own device using free open-source libraries
// (pdf.js, mammoth, Tesseract.js for scanned pages). Nothing is sent to a paid service.
(function (root) {
  'use strict';

  /* ---------------- text → questions ---------------- */
  const Q_START = /^(?:q(?:uestion)?\s*#?\s*)?(\d{1,3})\s*[.):\-]\s*(.*)$/i;
  // An answer choice: "a.", "A)", "(b)", "c:". Word lists sometimes letter them f, g, h…, so any letter is accepted.
  const OPT_START = /^\(?([a-z])\s*(?:[.:]\s+|\)\s*)(.+)$/i;
  const ANSWER = /^(?:correct\s+)?answer\s*[:\-–]\s*(.*)$/i;
  const SECTION = /\banswer\s*(sheet|key)\b|\btest\s+answers\b|^answers?$/i;
  const LETTERS = 'ABCD';

  const clean = (s) => s.replace(/ /g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/ﬁ/g, 'fi').replace(/ﬂ/g, 'fl').replace(/\s+/g, ' ').trim()
    .replace(/^[¢©]\s*c?\s*([.)])/, 'c$1'); // common scanner misreads of "c."
  // Remove a second marker left over from Word lists, e.g. "a. a) True" → "True".
  const stripMarker = (s) => s.replace(/^\(?[a-d]\s*(?:\.\s+|\)\s*)/i, '').replace(/^[a-d]?[¢©]\s*\)\s*/i, '');
  const blank = (s) => /^_{3,}$|^name\b.*_{3,}|^date\b.*_{3,}/i.test(s);

  function parseQuizText(text) {
    const lines = String(text || '').split(/\r?\n/).map(clean).filter((l) => l && !blank(l));
    const sets = [[]]; // a new set starts when numbering restarts (e.g. a repeated answer sheet)
    let cur = null, last = null, title = '';
    const set = () => sets[sets.length - 1];
    for (const line of lines) {
      if (SECTION.test(line) && line.length < 60 && set().length) { sets.push([]); cur = null; last = null; continue; }
      let m;
      if ((m = line.match(ANSWER)) && cur) {
        cur.answer = m[1]; last = 'answer'; continue;
      }
      if ((m = line.match(Q_START))) {
        const n = Number(m[1]);
        const prev = set().length ? set()[set().length - 1].n : 0;
        // Only accept the next number in sequence (or 1, which starts a new copy, like an answer sheet),
        // so wrapped lines such as "10:30 PM for $7,000" aren't mistaken for questions.
        if (n === prev + 1 || n === 1) {
          if (n === 1 && set().length) sets.push([]);
          cur = { n, text: m[2], options: [], answer: null };
          set().push(cur); last = 'q'; continue;
        }
      }
      if ((m = line.match(OPT_START)) && cur && (cur.text || cur.options.length)) {
        cur.options.push(stripMarker(m[2])); last = 'opt'; continue;
      }
      if (!cur) { if (!title && line.length < 80) title = line; continue; }
      // Continuation of the previous line (wrapped text).
      if (last === 'answer') cur.answer += ' ' + line;
      else if (last === 'opt') cur.options[cur.options.length - 1] += ' ' + line;
      else cur.text += ' ' + line;
    }

    const filled = sets.filter((s) => s.length);
    if (!filled.length) return { title, questions: [], notes: ['No numbered questions were found.'] };
    // Questions come from the first set that has answer choices; a later copy (an answer sheet) can supply answers.
    const main = filled.find((s) => s.some((q) => q.options.length)) || filled[0];
    const others = filled.filter((s) => s !== main);
    const notes = [];
    const questions = main.map((q, i) => {
      const options = q.options.map((o) => o.trim()).filter(Boolean);
      let answer = q.answer;
      if (!answer) for (const s of others) { const twin = s[i]; if (twin && twin.answer) { answer = twin.answer; break; } }
      let correct = -1, needsChoices = false;
      if (answer) {
        const a = answer.trim();
        const letter = a.match(/^\(?([a-d])\s*[.):]?(?:\s|$)/i);
        if (options.length && letter) correct = 'abcd'.indexOf(letter[1].toLowerCase());
        if (correct < 0 || correct >= options.length) {
          const t = stripMarker(a).toLowerCase();
          correct = options.findIndex((o) => o.toLowerCase() === t || o.toLowerCase().startsWith(t) || t.startsWith(o.toLowerCase()));
        }
        if (!options.length) { options.push(stripMarker(a)); correct = 0; needsChoices = true; }
      }
      if (options.length > 4) notes.push(`Question ${i + 1} has ${options.length} choices; only the first 4 were kept.`);
      return { text: q.text.trim(), options: options.slice(0, 4), correct: correct >= 0 && correct < 4 ? correct : -1, needsChoices };
    });
    return { title, questions, notes };
  }

  /* ---------------- files → text ---------------- */
  const LIBS = {
    pdf: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
    pdfWorker: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
    mammoth: 'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js',
    tesseract: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    tessWorker: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
    tessCore: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1',
    tessLang: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int',
  };
  const loaded = {};
  // Loads a reading tool from the CDN. Gives up after 45 seconds so the page never just sits there.
  const load = (src) => {
    if (!loaded[src]) {
      loaded[src] = new Promise((ok, fail) => {
        const s = document.createElement('script');
        const t = setTimeout(() => fail(new Error('the reading tool took too long to download. Check your internet connection and try again')), 45000);
        s.src = src;
        s.onload = () => { clearTimeout(t); ok(); };
        s.onerror = () => { clearTimeout(t); fail(new Error('the reading tool couldn\'t be downloaded (a network or company firewall may be blocking cdnjs.cloudflare.com or cdn.jsdelivr.net). Try again, or try another network')); };
        document.head.appendChild(s);
      });
      loaded[src].catch(() => { delete loaded[src]; });
    }
    return loaded[src];
  };

  let ocrWorker = null;
  async function ocr(image, say) {
    await load(LIBS.tesseract);
    if (!ocrWorker) {
      say('Getting the scanner ready (first time takes a few seconds)…');
      ocrWorker = await root.Tesseract.createWorker('eng', 1, {
        workerPath: LIBS.tessWorker, corePath: LIBS.tessCore, langPath: LIBS.tessLang,
      });
    }
    const { data } = await ocrWorker.recognize(image);
    return data.text;
  }

  async function pdfText(file, say) {
    await load(LIBS.pdf);
    const pdfjs = root.pdfjsLib;
    pdfjs.GlobalWorkerOptions.workerSrc = LIBS.pdfWorker;
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    let out = '', scanned = 0;
    for (let p = 1; p <= doc.numPages; p++) {
      say(`Reading page ${p} of ${doc.numPages}…`);
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      let text = '', lastY = null;
      for (const it of tc.items) {
        const y = it.transform ? Math.round(it.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && !text.endsWith('\n')) text += '\n';
        text += it.str;
        if (it.hasEOL) text += '\n';
        lastY = y;
      }
      if (text.replace(/\s/g, '').length < 25) {
        // Little or no text on this page: it's probably a scan, so read it with OCR.
        scanned++;
        say(`Page ${p} looks scanned. Reading it with the scanner…`);
        const vp = page.getViewport({ scale: 2.5 });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        text = await ocr(canvas, say);
      }
      out += text + '\n';
    }
    return { text: out, scanned };
  }

  // Word: keep list numbering (1., a.) that Word adds automatically, since the raw text loses it.
  async function docxText(file) {
    await load(LIBS.mammoth);
    const { value: html } = await root.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
    const dom = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const lines = [];
    const walk = (el, depth) => {
      for (const node of el.children) {
        if (node.tagName === 'OL' || node.tagName === 'UL') {
          let i = 0;
          for (const li of node.children) {
            if (li.tagName !== 'LI') continue;
            const own = [...li.childNodes].filter((c) => !(c.tagName === 'OL' || c.tagName === 'UL')).map((c) => c.textContent).join(' ');
            const marker = depth === 0 ? `${++i}. ` : `${'abcdefghijklmnopqrstuvwxyz'[i++] || 'z'}. `;
            lines.push(Q_START.test(own.trim()) || OPT_START.test(own.trim()) ? own : marker + own);
            walk(li, depth + 1);
          }
        } else if (/^(P|H\d)$/.test(node.tagName)) lines.push(node.textContent);
        else walk(node, depth);
      }
    };
    walk(dom.body.firstElementChild, 0);
    return { text: lines.join('\n'), scanned: 0 };
  }

  async function fileToText(file, say) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.pdf') || file.type === 'application/pdf') return pdfText(file, say);
    if (name.endsWith('.docx')) { say('Reading the Word file…'); return docxText(file); }
    if (name.endsWith('.doc')) throw new Error('Old .doc files can\'t be read. In Word, use File → Save As → Word Document (.docx), or save it as a PDF.');
    if (file.type.startsWith('image/')) { say('Scanning the photo…'); return { text: await ocr(file, say), scanned: 1 }; }
    say('Reading the file…');
    return { text: await file.text(), scanned: 0 };
  }

  /* ---------------- fill the New quiz form ---------------- */
  function fillForm(form, quiz, fileName) {
    const add = document.getElementById('addq');
    const blocks = () => form.querySelectorAll('.qedit');
    while (blocks().length < quiz.questions.length) add.click();
    blocks().forEach((b) => {
      b.querySelectorAll('input:not([type=radio]), textarea').forEach((x) => { x.value = ''; });
      b.querySelectorAll('input[type=radio]').forEach((x) => { x.checked = false; });
      b.classList.remove('needs-answer', 'needs-choices');
    });
    {
      form.title.value = fileName.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    quiz.questions.forEach((q, i) => {
      const b = blocks()[i];
      b.querySelector(`[name="q${i}"]`).value = q.text;
      'abcd'.split('').forEach((k, j) => { b.querySelector(`[name="q${i}${k}"]`).value = q.options[j] || ''; });
      if (q.correct >= 0) b.querySelector(`[name="c${i}"][value="${q.correct}"]`).checked = true;
      else b.classList.add('needs-answer');
      if (q.needsChoices || q.options.length < 2) b.classList.add('needs-choices');
    });
    const ps = form.pass_score;
    if (ps) ps.value = Math.ceil(quiz.questions.length * 0.8);
  }

  function setup() {
    const input = document.getElementById('quizfile');
    const form = document.querySelector('form.quiz-form');
    if (!input || !form) return;
    const status = document.getElementById('filestatus');
    const say = (msg, cls) => { status.hidden = false; status.className = cls || 'working'; status.innerHTML = msg; };
    const titleFrom = (name) => name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    form.addEventListener('change', (e) => {
      if (e.target.type === 'radio') e.target.closest('.qedit')?.classList.remove('needs-answer');
    });
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      input.disabled = true;
      say(`Reading your file <b>${file.name.replace(/</g, '&lt;')}</b>…`);
      status.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (form.title) form.title.value = titleFrom(file.name);
      try {
        const { text, scanned } = await fileToText(file, (m) => say(m));
        const quiz = parseQuizText(text);
        if (!quiz.questions.length) {
          say('The title was filled in, but I couldn\'t find numbered questions in that file. Questions need to start with a number (1. or 1:) and choices with a letter (a. or A)).', 'err');
          return;
        }
        fillForm(form, quiz, file.name);
        const noAnswer = quiz.questions.filter((q) => q.correct < 0).length;
        const noChoices = quiz.questions.filter((q) => q.needsChoices || q.options.length < 2).length;
        say(`<b>Found ${quiz.questions.length} question${quiz.questions.length === 1 ? '' : 's'}.</b> ` +
          (scanned ? `${scanned} page${scanned === 1 ? ' was' : 's were'} scanned, so check the wording carefully. ` : '') +
          (noAnswer ? `<b>${noAnswer}</b> need${noAnswer === 1 ? 's' : ''} you to pick the correct answer (outlined in orange). ` : 'Correct answers were filled in from the file\'s answer key; please double-check them. ') +
          (noChoices ? `<b>${noChoices}</b> had no multiple-choice options in the file, so the answer from the file is filled in as choice A and you need to add wrong choices. ` : '') +
          quiz.notes.map((n) => n + ' ').join('') +
          'Review everything below, then tap <b>Save quiz</b>.', 'okbox');
        form.querySelector('.needs-answer, .needs-choices, .qedit')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (e) {
        console.error(e);
        say(`Couldn't read that file: ${String(e.message || e).replace(/</g, '&lt;')}. You can still type the questions in below.`, 'err');
      } finally {
        input.disabled = false;
        input.value = '';
      }
    });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { parseQuizText };
  else { root.QuizFromFile = { parseQuizText }; if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup(); }
})(typeof window !== 'undefined' ? window : globalThis);
