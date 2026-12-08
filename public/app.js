const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const TYPES = ['Website', 'Report', 'Journal article', 'Dataset', 'News', 'Book'];
const CRIT = [['cur', 'Currency'], ['rel', 'Relevance'], ['aut', 'Authority'], ['acc', 'Accuracy'], ['pur', 'Purpose']];

const st = {
  me: null,
  f: { q: '', snap_q: '', type: '', verified: '', live: '', min: '', sort: 'recent' },
  rows: null,
  ext: null,
  extLoading: false,
  err: null,
  sel: null,
  lists: [],
  view: null,
  reg: false,
  citeFmt: 'APA',
};

function domainOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl || '';
  }
}

function goHome() {
  st.f = { q: '', snap_q: '', type: '', verified: '', live: '', min: '', sort: 'recent' };
  st.view = null;
  st.ext = null;
  st.err = null;
  if (location.search.includes('list=')) {
    history.replaceState(null, '', '/');
  }
  renderToolbar();
  load();
}

function formatCitation(s, fmt) {
  const year = (s.created || '').slice(0, 4) || 'n.d.';
  const host = domainOf(s.url);
  const title = s.title || 'Untitled Source';
  const url = s.url || '';
  if (fmt === 'MLA') return '"' + title + '." ' + host + ', ' + url + '.';
  if (fmt === 'IEEE') return '[' + s.id + '] ' + host + ', "' + title + '," ' + year + '. [Online]. Available: ' + url;
  if (fmt === 'BibTeX') {
    const key = 'sourceshelf_' + s.id + '_' + host.replace(/[^a-z0-9]/gi, '');
    const subj = s.subject || 'General';
    return [
      '@misc{' + key + ',',
      '  title = {' + title + '},',
      '  howpublished = {\\url{' + url + '}},',
      '  note = {Subject: ' + subj + '; Type: ' + s.type + '}',
      '}',
    ].join('\n');
  }
  return host + '. (' + year + '). ' + title + '. ' + url;
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function exportRows(rows, prefix = 'sourceshelf-register') {
  if (!rows || !rows.length) return;
  const json = JSON.stringify(rows, null, 2);
  const headers = ['id', 'title', 'type', 'subject', 'course', 'url', 'domain', 'verified', 'score', 'raters', 'link_status', 'checked'];
  const csvEsc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const csv = [
    headers.join(','),
    ...rows.map((r) => headers.map((h) => csvEsc(h === 'domain' ? domainOf(r.url) : r[h])).join(',')),
  ].join('\n');
  downloadFile(prefix + '.csv', csv, 'text/csv;charset=utf-8');
  setTimeout(() => downloadFile(prefix + '.json', json, 'application/json'), 120);
}

async function api(p, o = {}) {
  let r;
  try {
    r = await fetch('/api' + p, {
      method: o.method || 'GET',
      headers: o.body ? { 'content-type': 'application/json' } : {},
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
  } catch {
    throw { message: 'Cannot reach the server. Check your connection and retry.' };
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw { message: d.error || 'Request failed.', fields: d.fields, id: d.id };
  return d;
}

const showErr = (form, e) => {
  form.querySelectorAll('.err').forEach((n) => (n.textContent = ''));
  Object.entries(e.fields || {}).forEach(([k, v]) => {
    const n = form.querySelector('.err[data-f="' + k + '"]');
    if (n) n.textContent = v;
  });
  const g = form.querySelector('.err.g');
  if (g) g.textContent = e.message;
};

const data = (f) => Object.fromEntries(new FormData(f));

const linkBadge = (s) => {
  if (s.link_status == null) return '<span class="badge warn">Unchecked</span>';
  if (s.link_status > 0 && s.link_status < 400) return '<span class="badge ok">Live (' + s.link_status + ')</span>';
  return '<span class="badge bad">HTTP ' + (s.link_status || '0') + '</span>';
};

function renderTopbar() {
  const m = st.me;
  const listMenu = m
    ? '<select id="list-jump" style="width:auto;min-width:170px">' +
        '<option value="">Reading lists (' + st.lists.length + ')</option>' +
        st.lists.map((l) => '<option value="' + esc(l.slug) + '" ' + (st.view?.slug === l.slug ? 'selected' : '') + '>' + esc(l.title) + ' (' + l.n + ')</option>').join('') +
      '</select>' +
      '<button class="ghost" id="new-list-btn">New list</button>' +
      '<button id="add-src-btn">Add source</button>'
    : '';

  const authBox = m
    ? '<span class="brand-sub">' + esc(m.name) + ' (' + esc(m.role) + ')</span>' +
      (m.role === 'admin' ? '<a href="/admin">Admin</a>' : '') +
      '<button class="ghost" id="sign-out-btn">Sign out</button>'
    : '<button class="ghost" id="open-auth-btn">Sign in / Register</button>';

  $('#topbar').innerHTML =
    '<div class="brand" id="brand-home" role="button" tabindex="0" title="Return to home register" style="cursor:pointer">' +
      '<span class="brand-name">Source Shelf</span>' +
      '<span class="brand-sub">Academic research &amp; CRAAP registry</span>' +
    '</div>' +
    '<div class="top-actions">' +
      '<button class="ghost" id="home-btn" type="button">Home</button>' +
      listMenu +
      authBox +
    '</div>';

  $('#brand-home').onclick = goHome;
  $('#brand-home').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goHome(); } };
  $('#home-btn').onclick = goHome;
  if ($('#add-src-btn')) $('#add-src-btn').onclick = openAddModal;
  if ($('#new-list-btn')) $('#new-list-btn').onclick = openListModal;
  if ($('#list-jump')) {
    $('#list-jump').onchange = (e) => {
      if (e.target.value) showList(e.target.value);
      else goHome();
    };
  }
  if ($('#sign-out-btn')) {
    $('#sign-out-btn').onclick = async () => {
      await api('/auth/logout', { method: 'POST' });
      st.me = null;
      st.lists = [];
      closeDrawer();
      init();
    };
  }
  if ($('#open-auth-btn')) $('#open-auth-btn').onclick = openAuthModal;
}

function renderToolbar() {
  $('#toolbar').innerHTML =
    '<input id="q-input" type="search" value="' + esc(st.f.q) + '" placeholder="Title, domain, subject, course...">' +
    '<input id="snap-input" type="search" value="' + esc(st.f.snap_q) + '" placeholder="Search inside saved snapshots...">' +
    '<select id="type-select">' +
      '<option value="">All types</option>' +
      TYPES.map((t) => '<option ' + (st.f.type === t ? 'selected' : '') + '>' + t + '</option>').join('') +
    '</select>' +
    '<select id="min-select">' +
      [['', 'Any score'], [2, '2.0+ score'], [3, '3.0+ score'], [4, '4.0+ score']]
        .map(([v, l]) => '<option value="' + v + '" ' + (String(st.f.min) === String(v) ? 'selected' : '') + '>' + l + '</option>').join('') +
    '</select>' +
    '<select id="sort-select">' +
      [['recent', 'Verified & newest'], ['score', 'Highest CRAAP'], ['verified', 'Verified & top'], ['title', 'Title A-Z']]
        .map(([v, l]) => '<option value="' + v + '" ' + (st.f.sort === v ? 'selected' : '') + '>' + l + '</option>').join('') +
    '</select>' +
    '<button class="ghost" id="reset-filters-btn" type="button">Reset</button>';

  const triggerFilter = () => {
    st.f = {
      q: $('#q-input').value,
      snap_q: $('#snap-input').value,
      type: $('#type-select').value,
      min: $('#min-select').value,
      sort: $('#sort-select').value,
      verified: st.f.verified,
      live: st.f.live,
    };
    clearTimeout(renderToolbar.t);
    renderToolbar.t = setTimeout(load, 200);
  };

  $('#q-input').oninput = triggerFilter;
  $('#snap-input').oninput = triggerFilter;
  $('#type-select').onchange = triggerFilter;
  $('#min-select').onchange = triggerFilter;
  $('#sort-select').onchange = triggerFilter;
  $('#reset-filters-btn').onclick = goHome;
}

function renderCards(rows) {
  const isOwner = st.view && st.me && st.view.owner === st.me.id;
  return '<div class="grid">' + rows.map((s) =>
    '<article class="item-card ' + (st.sel === s.id ? 'selected' : '') + '" data-id="' + s.id + '" tabindex="0">' +
      '<div class="item-top">' +
        '<h2 class="item-title">' + esc(s.title) + '</h2>' +
        (s.verified ? '<span class="badge">Verified</span>' : '') +
      '</div>' +
      '<div class="item-meta"><b>' + esc(domainOf(s.url)) + '</b> - ' + esc(s.type) + ' - ' + esc(s.subject) + (s.course ? ' - ' + esc(s.course) : '') + '</div>' +
      (s.list_note ? '<div class="list-note-box"><b>List note:</b> ' + esc(s.list_note) + '</div>' : '') +
      '<div class="item-foot">' +
        '<div class="row-flex">' +
          linkBadge(s) +
          (s.has_snapshot ? '<span class="badge">Snapshot</span>' : '') +
        '</div>' +
        '<div class="row-flex">' +
          '<span class="score-pill">' + (s.score != null ? s.score : 'Unrated') + ' <span>(' + s.raters + ')</span></span>' +
          (isOwner ? '<button type="button" class="ghost" data-rm-item="' + s.id + '" style="padding:.2rem .5rem;font-size:.76rem">Remove</button>' : '') +
        '</div>' +
      '</div>' +
    '</article>'
  ).join('') + '</div>';
}

function main() {
  const el = $('#main');
  if (st.err) {
    el.innerHTML = '<div class="empty-box"><p>' + esc(st.err) + '</p><div class="row-flex" style="justify-content:center;margin-top:.6rem"><button id="retry-main">Retry</button><button class="ghost" id="err-home">Home</button></div></div>';
    $('#retry-main').onclick = load;
    $('#err-home').onclick = goHome;
    return;
  }
  if (!st.rows && !st.view) {
    el.innerHTML = '<div class="empty-box">Loading register...</div>';
    return;
  }

  const rows = st.view ? st.view.items : st.rows;
  const checkBar = !st.view
    ? '<div class="check-strip">' +
        '<label class="check-inline"><input type="checkbox" id="ver-check" ' + (st.f.verified ? 'checked' : '') + '> Verified only</label>' +
        '<label class="check-inline"><input type="checkbox" id="live-check" ' + (st.f.live ? 'checked' : '') + '> Live links only</label>' +
      '</div>'
    : '';

  const banner = st.view
    ? '<div class="row-flex" style="justify-content:space-between;margin-bottom:1rem">' +
        '<div>' +
          '<h2 style="margin:0">' + esc(st.view.title) + '</h2>' +
          '<div class="item-meta">Curated by ' + esc(st.view.owner) + ' - ' + rows.length + ' item(s) - Share URL: <a href="/?list=' + esc(st.view.slug) + '">' + location.origin + '/?list=' + esc(st.view.slug) + '</a></div>' +
        '</div>' +
        '<div class="row-flex">' +
          '<button class="ghost" id="export-btn">Export CSV &amp; JSON</button>' +
          '<button class="ghost" id="back-all">All sources</button>' +
        '</div>' +
      '</div>'
    : '<div class="row-flex" style="justify-content:space-between;margin-bottom:1rem">' +
        '<span class="item-meta">' + rows.length + ' source' + (rows.length === 1 ? '' : 's') + ' in register</span>' +
        '<button class="ghost" id="export-btn">Export CSV &amp; JSON</button>' +
      '</div>';

  const discoverSection = !st.view && st.f.q.trim()
    ? '<div class="sec-block" style="margin-top:1.5rem">' +
        '<div class="row-flex" style="justify-content:space-between;margin-bottom:.75rem">' +
          '<div>' +
            '<h3 style="margin:0">Verified Academic Registrar Search (OpenAlex)</h3>' +
            '<div class="item-meta">Returns credible, cited works with DOIs - concise registrar metadata only.</div>' +
          '</div>' +
          '<button class="ghost" id="ext-search-btn" ' + (st.extLoading ? 'disabled' : '') + '>' +
            (st.extLoading ? 'Searching...' : 'Search Credible Sources') +
          '</button>' +
        '</div>' +
        (st.ext ? (st.ext.length
          ? '<div class="grid">' + st.ext.map((x, idx) =>
              '<article class="item-card">' +
                '<div class="item-top">' +
                  '<h2 class="item-title">' + esc(x.title) + '</h2>' +
                  '<span class="badge">DOI Verified</span>' +
                '</div>' +
                '<div class="item-meta"><b>' + esc(x.publisher) + '</b> - ' + esc(x.type) + ' - ' + esc(x.subject) + (x.year ? ' - ' + x.year : '') + '</div>' +
                '<div class="item-foot">' +
                  '<div class="row-flex">' +
                    (x.open_access ? '<span class="badge ok">Open Access</span>' : '') +
                    '<span class="item-meta">' + x.cited_by.toLocaleString() + ' citations</span>' +
                  '</div>' +
                  '<div class="row-flex">' +
                    '<a href="' + esc(x.url) + '" target="_blank" rel="noopener noreferrer" style="font-size:.82rem">Open</a>' +
                    (st.me ? '<button type="button" class="ghost" data-save-ext="' + idx + '" style="padding:.25rem .6rem;font-size:.78rem">Save to Register</button>' : '') +
                  '</div>' +
                '</div>' +
              '</article>'
            ).join('') + '</div>'
          : '<div class="empty-box">No credible DOI-backed works found for that query.</div>') : '') +
      '</div>'
    : '';

  el.innerHTML = checkBar + banner + (rows.length
    ? renderCards(rows)
    : '<div class="empty-box"><p>' + (st.view ? 'This reading list has no sources yet.' : 'No local sources match the active filters.') + '</p><button class="ghost" id="empty-home" type="button">Back to Home</button></div>') + discoverSection;

  if ($('#ver-check')) {
    $('#ver-check').onchange = (e) => { st.f.verified = e.target.checked ? '1' : ''; load(); };
  }
  if ($('#live-check')) {
    $('#live-check').onchange = (e) => { st.f.live = e.target.checked ? '1' : ''; load(); };
  }
  if ($('#export-btn')) {
    $('#export-btn').onclick = () => exportRows(rows, st.view ? 'list-' + st.view.slug : 'sourceshelf-register');
  }
  if ($('#back-all')) $('#back-all').onclick = goHome;
  if ($('#empty-home')) $('#empty-home').onclick = goHome;
  if ($('#ext-search-btn')) $('#ext-search-btn').onclick = searchOpenInternet;

  el.querySelectorAll('[data-save-ext]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const item = st.ext[Number(btn.dataset.saveExt)];
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const r = await api('/sources', {
          method: 'POST',
          body: { url: item.url, title: item.title, type: item.type, subject: item.subject },
        });
        btn.textContent = 'Saved';
        await load();
        openDetail(r.id);
      } catch (x) {
        btn.textContent = x.id ? 'Already saved' : 'Failed';
        if (x.id) openDetail(x.id);
      }
    };
  });

  el.querySelectorAll('[data-rm-item]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const sid = Number(btn.dataset.rmItem);
      await api('/lists/' + st.view.id + '/items/' + sid, { method: 'DELETE' });
      await loadLists();
      renderTopbar();
      await showList(st.view.slug);
    };
  });

  el.querySelectorAll('.item-card').forEach((card) => {
    const id = Number(card.dataset.id);
    if (!id) return;
    card.onclick = () => openDetail(id);
    card.onkeydown = (e) => { if (e.key === 'Enter') openDetail(id); };
  });
}

async function loadLists() {
  st.lists = st.me ? await api('/lists').catch(() => []) : [];
}

async function load() {
  st.view = null;
  st.rows = null;
  st.ext = null;
  st.err = null;
  main();
  const params = new URLSearchParams(Object.entries(st.f).filter(([, v]) => v));
  try {
    st.rows = await api('/sources?' + params);
  } catch (e) {
    st.err = e.message;
  }
  main();
}

async function searchOpenInternet() {
  const q = st.f.q.trim();
  if (!q) return;
  st.extLoading = true;
  main();
  try {
    st.ext = await api('/discover?q=' + encodeURIComponent(q));
  } catch (e) {
    st.err = e.message;
  }
  st.extLoading = false;
  main();
}

async function showList(slug) {
  try {
    st.view = await api('/lists/public/' + slug);
    st.view.slug = slug;
    st.err = null;
  } catch (e) {
    st.err = e.message;
  }
  renderTopbar();
  main();
}

function closeDrawer() {
  st.sel = null;
  $('#drawer').classList.remove('open');
  $('#scrim').hidden = true;
  document.querySelectorAll('.item-card').forEach((c) => c.classList.remove('selected'));
}

async function openDetail(id) {
  st.sel = id;
  const drawer = $('#drawer');
  const scrim = $('#scrim');
  drawer.classList.add('open');
  scrim.hidden = false;
  scrim.onclick = closeDrawer;
  drawer.innerHTML = '<div class="empty-box">Loading source...</div>';
  document.querySelectorAll('.item-card').forEach((c) => c.classList.toggle('selected', Number(c.dataset.id) === id));

  let s;
  try {
    s = await api('/sources/' + id);
  } catch (e) {
    drawer.innerHTML = '<div class="drawer-head"><h2>Error</h2><button class="ghost" id="close-d">Close</button></div><div class="empty-box"><p>' + esc(e.message) + '</p></div>';
    $('#close-d').onclick = closeDrawer;
    return;
  }

  const mine = st.me && s.evals.find((x) => x.user_id === st.me.id);
  const avg = (k) => (s.evals.length ? s.evals.reduce((a, e) => a + e[k], 0) / s.evals.length : 0);

  const verifyForm = st.me && ['librarian', 'admin'].includes(st.me.role)
    ? '<form id="vf" class="sec-block">' +
        '<h3>Librarian Verification</h3>' +
        '<label>Verification note<input name="note" value="' + esc(s.verify_note || '') + '" placeholder="What was verified"><small class="err" data-f="note"></small></label>' +
        '<small class="err g"></small>' +
        '<div class="row-flex">' +
          '<button>' + (s.verified ? 'Update verification' : 'Mark verified') + '</button>' +
          (s.verified ? '<button type="button" class="ghost" id="unv">Remove verification</button>' : '') +
        '</div>' +
      '</form>'
    : '';

  const evalForm = st.me
    ? '<form id="ef" class="sec-block">' +
        '<h3>' + (mine ? 'Update your CRAAP rating' : 'Rate with CRAAP') + '</h3>' +
        '<div class="crit-grid">' +
          CRIT.map(([k, l]) => '<label>' + l + '<select name="' + k + '">' + [1, 2, 3, 4, 5].map((n) => '<option ' + (mine && mine[k] === n ? 'selected' : '') + '>' + n + '</option>').join('') + '</select></label>').join('') +
        '</div>' +
        '<label>Evaluation note<textarea name="note" rows="2" maxlength="500">' + esc(mine?.note || '') + '</textarea><small class="err" data-f="note"></small></label>' +
        '<small class="err g"></small>' +
        '<button>Save rating</button>' +
      '</form>'
    : '<div class="sec-block"><div class="empty-box">Sign in from the top bar to rate this source or add it to a list.</div></div>';

  const listForm = st.me && st.lists.length
    ? '<form id="lf" class="sec-block">' +
        '<h3>Add to Reading List</h3>' +
        '<label>Reading list' +
          '<select name="l">' + st.lists.map((l) => '<option value="' + l.id + '">' + esc(l.title) + '</option>').join('') + '</select>' +
        '</label>' +
        '<label>List item note (optional)' +
          '<input name="note" maxlength="300" placeholder="Why this source matters for the list">' +
          '<small class="err" data-f="note"></small>' +
        '</label>' +
        '<button class="ghost">Add to list</button>' +
        '<small class="err g"></small>' +
      '</form>'
    : '';

  drawer.innerHTML =
    '<div class="drawer-head">' +
      '<h2>' + esc(s.title) + '</h2>' +
      '<button class="ghost" id="close-d">Close</button>' +
    '</div>' +
    '<p style="margin:0 0 .4rem;word-break:break-all"><a href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + esc(s.url) + '</a></p>' +
    '<div class="item-meta">Domain: <b>' + esc(domainOf(s.url)) + '</b> - ' + esc(s.type) + ' - ' + esc(s.subject) + (s.course ? ' - ' + esc(s.course) : '') + '</div>' +
    '<div class="item-meta">Added by ' + esc(s.adder || 'removed user') + '</div>' +
    '<div class="row-flex" style="margin-top:.75rem">' +
      (s.verified ? '<span class="badge">Verified</span>' : '') +
      linkBadge(s) +
      '<span class="score-pill">' + (s.score != null ? s.score + ' / 5' : 'No score') + ' <span>(' + s.raters + ' rater' + (s.raters === 1 ? '' : 's') + ')</span></span>' +
      (st.me ? '<button class="ghost" id="chk-btn">Check link</button>' : '') +
    '</div>' +
    (s.checked ? '<div class="item-meta" style="margin-top:.35rem">Last checked: ' + esc(s.checked) + ' UTC' + (s.snapshot_updated ? ' - Snapshot updated: ' + esc(s.snapshot_updated) + ' UTC' : '') + '</div>' : '') +
    '<small class="err g" id="chk-err"></small>' +

    '<div class="sec-block">' +
      '<h3>Citation Generator</h3>' +
      '<div class="row-flex">' +
        '<select id="cite-fmt" style="width:auto">' +
          ['APA', 'MLA', 'IEEE', 'BibTeX'].map((f) => '<option ' + (st.citeFmt === f ? 'selected' : '') + '>' + f + '</option>').join('') +
        '</select>' +
        '<button type="button" class="ghost" id="copy-cite">Copy citation</button>' +
        '<span class="item-meta" id="copy-status"></span>' +
      '</div>' +
      '<div class="cite-box" id="cite-out">' + esc(formatCitation(s, st.citeFmt)) + '</div>' +
    '</div>' +

    (s.verified ? '<div class="sec-block"><h3>Verification</h3><p style="margin:0">Verified by <b>' + esc(s.verifier) + '</b>: ' + esc(s.verify_note) + '</p></div>' : '') +
    verifyForm +
    '<div class="sec-block">' +
      '<h3>CRAAP Breakdown</h3>' +
      CRIT.map(([k, l]) => {
        const v = avg(k);
        return '<div class="meter"><span>' + l + '</span><div class="bar-track"><div class="bar-fill" style="width:' + ((v / 5) * 100) + '%"></div></div><span style="text-align:right;color:var(--muted)">' + (v ? v.toFixed(1) : '-') + '</span></div>';
      }).join('') +
    '</div>' +
    evalForm +
    listForm +
    '<div class="sec-block">' +
      '<h3>Evaluations (' + s.evals.length + ')</h3>' +
      (s.evals.length
        ? s.evals.map((e) => '<div class="eval-entry"><b>' + esc(e.name) + '</b> <span class="item-meta">' + e.cur + '/' + e.rel + '/' + e.aut + '/' + e.acc + '/' + e.pur + '</span><div>' + esc(e.note || '') + '</div></div>').join('')
        : '<div class="empty-box">No evaluations yet.</div>') +
    '</div>' +
    '<div class="sec-block">' +
      '<h3>Saved Text Snapshot</h3>' +
      (s.snapshot ? '<div class="snapshot">' + esc(s.snapshot) + '</div>' : '<div class="empty-box">No plain-text snapshot stored.</div>') +
    '</div>';

  $('#close-d').onclick = closeDrawer;

  $('#cite-fmt').onchange = (e) => {
    st.citeFmt = e.target.value;
    $('#cite-out').textContent = formatCitation(s, st.citeFmt);
  };
  $('#copy-cite').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('#cite-out').textContent);
      $('#copy-status').textContent = 'Copied!';
    } catch {
      $('#copy-status').textContent = 'Select text above to copy.';
    }
  };

  if ($('#chk-btn')) {
    $('#chk-btn').onclick = async (e) => {
      e.target.disabled = true;
      try {
        await api('/sources/' + id + '/check', { method: 'POST' });
        await load();
        openDetail(id);
      } catch (x) {
        $('#chk-err').textContent = x.message;
        e.target.disabled = false;
      }
    };
  }

  if ($('#vf')) {
    $('#vf').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/sources/' + id + '/verify', { method: 'POST', body: { verified: true, note: data(e.target).note } });
        await load();
        openDetail(id);
      } catch (x) { showErr(e.target, x); }
    };
    if ($('#unv')) {
      $('#unv').onclick = async () => {
        try {
          await api('/sources/' + id + '/verify', { method: 'POST', body: { verified: false } });
          await load();
          openDetail(id);
        } catch (x) { showErr($('#vf'), x); }
      };
    }
  }

  if ($('#ef')) {
    $('#ef').onsubmit = async (e) => {
      e.preventDefault();
      const d = data(e.target);
      const payload = { ...Object.fromEntries(CRIT.map(([k]) => [k, Number(d[k])])), note: d.note };
      try {
        await api('/sources/' + id + '/eval', { method: 'POST', body: payload });
        await load();
        openDetail(id);
      } catch (x) { showErr(e.target, x); }
    };
  }

  if ($('#lf')) {
    $('#lf').onsubmit = async (e) => {
      e.preventDefault();
      const d = data(e.target);
      try {
        await api('/lists/' + d.l + '/items', { method: 'POST', body: { source_id: id, note: d.note } });
        await loadLists();
        renderTopbar();
        e.target.querySelector('.err.g').textContent = 'Added to list.';
      } catch (x) { showErr(e.target, x); }
    };
  }
}

function openAuthModal() {
  const dlg = $('#dlg');
  const draw = () => {
    dlg.innerHTML =
      '<h2 style="margin:0 0 .85rem">' + (st.reg ? 'Create account' : 'Sign in') + '</h2>' +
      '<form id="auth-form" novalidate>' +
        (st.reg ? '<label>Name<input name="name" required><small class="err" data-f="name"></small></label>' : '') +
        '<label>Email<input name="email" type="email" required><small class="err" data-f="email"></small></label>' +
        '<label>Password<input name="password" type="password" required minlength="8"><small class="err" data-f="password"></small></label>' +
        '<small class="err g"></small>' +
        '<div class="row-flex" style="margin-top:.75rem">' +
          '<button>' + (st.reg ? 'Register' : 'Sign in') + '</button>' +
          '<button type="button" class="ghost" id="switch-mode">' + (st.reg ? 'Have an account?' : 'Need an account?') + '</button>' +
          '<button type="button" class="ghost" id="close-dlg">Close</button>' +
        '</div>' +
      '</form>';
    $('#close-dlg').onclick = () => dlg.close();
    $('#switch-mode').onclick = () => { st.reg = !st.reg; draw(); };
    $('#auth-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        st.me = await api('/auth/' + (st.reg ? 'register' : 'login'), { method: 'POST', body: data(e.target) });
        dlg.close();
        await loadLists();
        renderTopbar();
        await load();
        if (st.sel) openDetail(st.sel);
      } catch (x) { showErr(e.target, x); }
    };
  };
  draw();
  dlg.showModal();
}

function openAddModal() {
  const dlg = $('#dlg');
  dlg.innerHTML =
    '<h2 style="margin:0 0 .85rem">Add a source</h2>' +
    '<form id="add-form" novalidate>' +
      '<label>URL<input name="url" type="url" placeholder="https://" required><small class="err" data-f="url"></small></label>' +
      '<label>Title<input name="title" required><small class="err" data-f="title"></small></label>' +
      '<label>Type<select name="type">' + TYPES.map((t) => '<option>' + t + '</option>').join('') + '</select><small class="err" data-f="type"></small></label>' +
      '<label>Subject<input name="subject" required><small class="err" data-f="subject"></small></label>' +
      '<label>Course code (optional)<input name="course"><small class="err" data-f="course"></small></label>' +
      '<small class="err g"></small>' +
      '<div class="row-flex" style="margin-top:.75rem">' +
        '<button>Save source</button>' +
        '<button type="button" class="ghost" id="close-dlg">Cancel</button>' +
      '</div>' +
    '</form>';
  dlg.showModal();
  $('#close-dlg').onclick = () => dlg.close();
  $('#add-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/sources', { method: 'POST', body: data(e.target) });
      dlg.close();
      await load();
      openDetail(r.id);
    } catch (x) {
      showErr(e.target, x);
      if (x.id) { dlg.close(); openDetail(x.id); }
    }
  };
}

function openListModal() {
  const dlg = $('#dlg');
  dlg.innerHTML =
    '<h2 style="margin:0 0 .85rem">New reading list</h2>' +
    '<form id="list-form" novalidate>' +
      '<label>List title<input name="title" required minlength="3"><small class="err" data-f="title"></small></label>' +
      '<small class="err g"></small>' +
      '<div class="row-flex" style="margin-top:.75rem">' +
        '<button>Create</button>' +
        '<button type="button" class="ghost" id="close-dlg">Cancel</button>' +
      '</div>' +
    '</form>';
  dlg.showModal();
  $('#close-dlg').onclick = () => dlg.close();
  $('#list-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/lists', { method: 'POST', body: data(e.target) });
      dlg.close();
      await loadLists();
      renderTopbar();
    } catch (x) { showErr(e.target, x); }
  };
}

async function init() {
  st.me = await api('/me').catch(() => null);
  await loadLists();
  renderTopbar();
  renderToolbar();
  const slug = new URLSearchParams(location.search).get('list');
  if (slug) await showList(slug);
  else await load();
}

init();