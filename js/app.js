'use strict';

const App = (() => {
  const $ = s => document.querySelector(s);
  const S = () => DB.state;
  const ui = {
    tab: 'month', ym: U.todayYM(), day: new Date().getDate(), mode: 'editor',
    me: '', onlyMe: false, alertsOpen: false, openCards: new Set(), openLeave: '',
    reqMode: 'off',   // 希望入力の種類: off=希望休 / want=出勤希望
    reqOnlyInput: false, // 「入力スタッフのみ反映」
    reqFullWork: false,  // 「希望休以外は出勤にする」
    undo: null,       // 直前の自動作成・自動調整の取り消し用 { ym, cells, label, changed:Set }
  };
  let alerts = { list: [], streak: new Set(), dayShort: {}, storeShort: {} };
  let editing = null;
  let reqParsed = [];

  /* ---------- 共通UI ---------- */
  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
  }
  const busy = (on, text = '') => { $('#busy').hidden = !on; $('#busyText').textContent = text; };
  function openModal(html, cls = '') {
    $('#modalRoot').innerHTML = `<div class="overlay" data-overlay><div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div></div>`;
    document.body.classList.add('modal-open');
  }
  function closeModal() { $('#modalRoot').innerHTML = ''; document.body.classList.remove('modal-open'); editing = null; }
  /** 独自の確認ダイアログ（ブラウザ標準の confirm が使えない環境向け） */
  function ask(message, { ok = 'OK', danger = false } = {}) {
    return new Promise(resolve => {
      const wrap = document.createElement('div');
      wrap.className = 'overlay confirm-layer';
      wrap.innerHTML = `<div class="modal confirm" role="alertdialog" aria-modal="true">
        <div class="modal-body"><p class="confirm-msg">${U.esc(message).replace(/\n/g, '<br>')}</p></div>
        <div class="modal-foot"><button class="btn ghost" data-ans="0">キャンセル</button>
        <button class="btn ${danger ? 'danger-fill' : 'primary'}" data-ans="1">${U.esc(ok)}</button></div></div>`;
      const done = v => { wrap.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = e => {
        if (e.key === 'Escape') { e.stopPropagation(); done(false); }
        if (e.key === 'Enter') { e.preventDefault(); done(true); }
      };
      wrap.addEventListener('click', e => {
        e.stopPropagation();
        const b = e.target.closest('[data-ans]');
        if (b) done(b.dataset.ans === '1');
        else if (e.target === wrap) done(false);
      });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(wrap);
      wrap.querySelector('[data-ans="1"]').focus();
    });
  }
  const modalHead = title => `<div class="modal-head"><h3>${title}</h3><button class="icon-btn light" data-act="modal-close" aria-label="閉じる">×</button></div>`;
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }
  /* LINE などアプリ内ブラウザ（ファイルのダウンロード不可） */
  const UA = navigator.userAgent;
  const IS_LINE = /\bLine\//i.test(UA);
  const IN_APP = IS_LINE || /FBAN|FBAV|Instagram|MicroMessenger|KAKAOTALK/i.test(UA);
  /** LINE で開いたとき外部ブラウザ（Safari / Chrome）で開かせるURL */
  function externalUrl(href = location.href) {
    const u = new URL(href);
    u.searchParams.set('openExternalBrowser', '1');
    return u.toString();
  }
  const ymLabel = () => { const [y, m] = U.parseYM(ui.ym); return `${y}年${m}月`; };
  const statusLabel = () => (S().months[ui.ym]?.status === 'final' ? '確定' : '暫定');

  /* ---------- 初期化 ---------- */
  async function init() {
    const h = location.hash;
    if (h.startsWith('#v=')) {
      try {
        const st = await Share.decode(h.slice(3));
        DB.useTemp(st);
        ui.mode = 'viewer'; ui.ym = st._ym;
        try {
          const name = localStorage.getItem('shiftboard:me') || '';
          ui.me = st.staff.find(p => p.name === name)?.id || '';
        } catch (e) { /* noop */ }
      } catch (e) {
        console.error(e);
        DB.load();
        setTimeout(() => toast('共有リンクを読み込めませんでした。リンクが途中で切れていないか確認してください'), 300);
      }
    } else {
      DB.load();
    }
    if (ui.ym !== U.todayYM()) ui.day = 1;
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
    document.addEventListener('input', onInput);
    document.addEventListener('toggle', onToggle, true);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeModal();
      // Ctrl/⌘+Z でもとに戻す、Ctrl/⌘+Shift+Z・Ctrl+Y でやり直す（入力中・ダイアログ表示中は除く）
      if (ui.mode !== 'editor' || !(e.ctrlKey || e.metaKey) || $('#modalRoot').innerHTML || document.querySelector('.confirm-layer')) return;
      if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoStep(); }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redoStep(); }
    });
    window.addEventListener('hashchange', () => location.reload());
    const mq = window.matchMedia('(max-width: 760px)');
    const onBp = () => { if (ui.tab === 'day') { lastViewKey = ''; renderView(); } };
    if (mq.addEventListener) mq.addEventListener('change', onBp); else mq.addListener(onBp);
    $('#csvFile').addEventListener('change', csvImport);
    $('#jsonFile').addEventListener('change', backupImport);
    render();
  }

  /* ---------- 描画 ---------- */
  function render() {
    const st = S();
    const [y, m] = U.parseYM(ui.ym), N = U.daysInMonth(y, m);
    ui.day = Math.min(Math.max(1, ui.day), N);
    const viewer = ui.mode === 'viewer';
    if (viewer && (ui.tab === 'leave' || ui.tab === 'settings')) ui.tab = 'month';
    document.body.classList.toggle('viewer', viewer);
    document.title = `${ymLabel()} シフト | ${st.settings.appName}`;
    $('#brandName').textContent = st.settings.appName;
    $('#monthLabel').innerHTML = `${y}<small>年</small>${m}<small>月</small>`;
    $('#prevMonth').hidden = $('#nextMonth').hidden = viewer;
    const fin = st.months[ui.ym]?.status === 'final';
    $('#statusBadge').textContent = fin ? '確定' : '暫定';
    $('#statusBadge').className = 'badge ' + (fin ? 'final' : 'draft');
    $('#modeBadge').textContent = viewer ? '閲覧のみ' : '作成者';
    document.querySelectorAll('#tabs .tab').forEach(b => {
      b.classList.toggle('active', b.dataset.tab === ui.tab);
      b.hidden = viewer && b.hasAttribute('data-editor-only');
    });
    alerts = Alerts.compute(st, ui.ym);
    renderToolbar();
    renderAlertBar();
    renderView();
  }

  /** 最終更新日時の表示（作成者・閲覧者共通） */
  function updChip() {
    const t = S().months[ui.ym]?.updatedAt;
    if (!t && ui.mode === 'viewer') return '';
    // 作成者には常に表示（未記録の月は「—」）
    return `<span class="upd-chip${t ? '' : ' none'}" title="この月のシフトを最後に更新した日時">最終更新 <b>${t ? U.fmtDateTime(t) : '—'}</b></span>`;
  }
  function renderToolbar() {
    const tb = $('#toolbar');
    if (ui.tab === 'leave' || ui.tab === 'settings') { tb.innerHTML = ''; tb.hidden = true; return; }
    tb.hidden = false;
    const inAppNote = IN_APP ? `<div class="inapp-note"><span>アプリ内ブラウザでは保存機能が一部使えません</span>
      ${IS_LINE ? `<a class="btn sm dark" href="${U.esc(externalUrl())}">ブラウザで開く</a>` : '<span class="tiny">右上のメニューから「ブラウザで開く」を選んでください</span>'}</div>` : '';
    // 作成者は「作成者用」と「閲覧用（スタッフに配る形式）」の両方を保存できる
    const exportMenu = ui.mode === 'viewer'
      ? `<details class="dd"><summary class="btn">ダウンロード</summary><div class="menu">
        <button data-act="export-pdf">PDFで保存</button><button data-act="export-jpg">JPG画像で保存</button></div></details>`
      : `<details class="dd"><summary class="btn">ダウンロード</summary><div class="menu">
        <span class="menu-label">作成者用（休みの区分・人数・集計つき）</span>
        <button data-act="export-pdf">PDFで保存</button><button data-act="export-jpg">JPG画像で保存</button>
        <span class="menu-label">閲覧用（スタッフに配る形式）</span>
        <button data-act="export-pdf" data-view="viewer">PDFで保存</button><button data-act="export-jpg" data-view="viewer">JPG画像で保存</button></div></details>`;
    if (ui.mode === 'viewer') {
      const st = S();
      tb.innerHTML = inAppNote + `<div class="tb-group">
        ${updChip()}
        <label class="me-sel"><span>自分の名前</span><select data-change="me"><option value="">選択してください</option>
          ${st.staff.map(p => `<option value="${p.id}" ${ui.me === p.id ? 'selected' : ''}>${U.esc(p.name)}</option>`).join('')}</select></label>
        ${ui.me ? `<label class="chk"><input type="checkbox" data-change="onlyMe" ${ui.onlyMe ? 'checked' : ''}> 自分だけ表示</label>` : ''}
        </div><div class="tb-group right">${exportMenu}<button class="btn primary" data-act="share">共有</button></div>`;
      return;
    }
    const mon = S().months[ui.ym];
    tb.innerHTML = inAppNote + `<div class="tb-group">
        <button class="btn dark" data-act="req-input">シフトを作成</button>
        <button class="btn" data-act="fix">アラート自動調整</button>
        <span class="undo-pair">
          <button class="btn" data-act="hist-undo" ${stack.undo.length ? `title="「${U.esc(stack.undo[stack.undo.length - 1].label)}」をもとに戻す"` : 'disabled'}>↶ もとに戻す</button>
          <button class="btn" data-act="hist-redo" ${stack.redo.length ? `title="「${U.esc(stack.redo[stack.redo.length - 1].label)}」をやり直す"` : 'disabled'}>↷ やり直す</button>
        </span>
        <select class="sel" data-change="status" aria-label="状態">
          <option value="draft" ${mon?.status !== 'final' ? 'selected' : ''}>暫定</option>
          <option value="final" ${mon?.status === 'final' ? 'selected' : ''}>確定</option></select>
        ${updChip()}
      </div>
      <div class="tb-group right">
        <button class="btn" data-act="history">履歴</button>
        <button class="btn" data-act="save-files" title="この月のシフト（CSV）と、設定を含む全データ（JSON）を保存">保存</button>
        ${exportMenu}
        <button class="btn primary" data-act="share">共有</button>
        <details class="dd"><summary class="btn icon" aria-label="その他">…</summary><div class="menu">
          <button data-act="csv-import">CSVを読み込む</button>
          <button data-act="clear-month">この月を白紙に戻す</button></div></details>
      </div>`;
  }

  function renderAlertBar() {
    const el = $('#alertBar');
    if (ui.mode === 'viewer' || ui.tab === 'leave' || ui.tab === 'settings' || !S().months[ui.ym]) { el.innerHTML = ''; return; }
    const u = ui.undo && ui.undo.ym === ui.ym ? ui.undo : null;
    const undoBar = u ? `<div class="undo-bar"><span>${u.label}で <b>${u.changed.size}セル</b> を変更しました${u.changed.size ? '（変更箇所は点線の枠で表示）' : ''}</span>
      <span class="undo-btns"><button class="btn sm dark" data-act="hist-undo">もとに戻す</button><button class="btn sm ghost" data-act="undo-dismiss">確定</button></span></div>` : '';
    const L = alerts.list;
    if (!L.length) {
      const has = Object.values(S().months[ui.ym].cells || {}).some(r => Object.keys(r || {}).length);
      el.innerHTML = undoBar + (has ? `<div class="alert-bar ok"><span class="ab-icon">✓</span>アラートはありません</div>` : '');
      return;
    }
    const n = t => L.filter(a => a.type === t).length;
    el.innerHTML = undoBar + `<div class="alert-bar ng">
      <button class="ab-toggle" data-act="toggle-alerts"><span class="ab-icon">!</span>
        <b>要確認 ${L.length}件</b><span class="ab-sum">人員不足 ${n('short')} ・ 連勤超過 ${n('streak')}${n('appraiser') ? ' ・ 査定員不在 ' + n('appraiser') : ''}${n('warn') ? ' ・ その他 ' + n('warn') : ''}</span>
        <span class="chev">${ui.alertsOpen ? '閉じる' : '一覧'}</span></button>
      ${ui.alertsOpen ? `<ul class="ab-list">${L.map((a, i) => `<li><button data-act="alert-go" data-i="${i}" class="ab-item ${a.type}">
        <span class="ab-type">${{ short: '人員不足', streak: '連勤', appraiser: '査定員', warn: '確認' }[a.type]}</span>${U.esc(Alerts.label(a, S()))}</button></li>`).join('')}</ul>` : ''}
    </div>`;
  }

  let lastViewKey = '';
  function renderView() {
    const st = S(), v = $('#view');
    // 同じ画面の再描画（編集後など）ではスクロール位置を保つ
    const key = `${ui.tab}|${ui.ym}|${ui.tab === 'day' ? ui.day : ''}`;
    const same = key === lastViewKey;
    const sameStrip = lastViewKey.startsWith(`day|${ui.ym}|`) && ui.tab === 'day';
    const winY = window.scrollY;
    const keepScroll = sel => [...v.querySelectorAll(sel)].map(e => [e.scrollTop, e.scrollLeft]);
    const wraps = keepScroll('.table-wrap, .tl-scroll, .vt-scroll');
    const strip = v.querySelector('.day-strip')?.scrollLeft;

    if (ui.tab === 'month') v.innerHTML = (ui.mode === 'viewer' && ui.me ? V.myShift(st, ui) : '') + V.month(st, ui, alerts);
    else if (ui.tab === 'day') v.innerHTML = V.day(st, ui, alerts);
    else if (ui.tab === 'leave') v.innerHTML = V.leave(st, ui);
    else v.innerHTML = V.settings(st, ui);

    // 月次表を開いたとき、今日の行が見える位置までスクロール
    if (!same && ui.tab === 'month') {
      const tw = v.querySelector('.table-wrap'), row = v.querySelector('.mtable tbody tr.today');
      const head = v.querySelector('.mtable thead');
      if (tw && row) tw.scrollTop = Math.max(0, row.offsetTop - (head ? head.offsetHeight : 0) - row.offsetHeight * 2);
    }
    if (same) {
      v.querySelectorAll('.table-wrap, .tl-scroll, .vt-scroll').forEach((e, i) => {
        if (wraps[i]) [e.scrollTop, e.scrollLeft] = wraps[i];
      });
      window.scrollTo(0, winY);
    }
    if (ui.tab === 'day') {
      const sEl = v.querySelector('.day-strip'), a = v.querySelector('.ds.active');
      if (sEl && sameStrip && strip != null && same) sEl.scrollLeft = strip;
      else if (sEl && a) sEl.scrollLeft = a.offsetLeft - sEl.clientWidth / 2 + a.offsetWidth / 2;
    }
    lastViewKey = key;
  }

  /* ---------- イベント ---------- */
  function onClick(e) {
    document.querySelectorAll('details.dd[open], details.multi[open]').forEach(dt => { if (!dt.contains(e.target)) dt.open = false; });
    if (e.target.matches('[data-overlay]')) { closeModal(); return; }
    const t = e.target.closest('[data-act],[data-tab],[data-goday],td.c,.bar,.vbar,.off-item.clickable');
    if (!t) return;
    if (t.dataset.tab) { ui.tab = t.dataset.tab; render(); window.scrollTo({ top: 0 }); return; }
    if (t.dataset.act) {
      t.closest('details.dd')?.removeAttribute('open');
      const fn = actions[t.dataset.act];
      if (fn) { e.preventDefault(); fn(t, e); }
      return;
    }
    if (t.dataset.goday) { ui.day = +t.dataset.goday; ui.tab = 'day'; render(); window.scrollTo({ top: 0 }); return; }
    if (ui.mode === 'editor' && t.dataset.sid) openCellEditor(t.dataset.sid, +t.dataset.d);
  }

  function onToggle(e) {
    const dt = e.target;
    if (dt.matches && dt.matches('details[data-card]')) {
      if (dt.open) ui.openCards.add(dt.dataset.card); else ui.openCards.delete(dt.dataset.card);
    }
  }

  function setPath(obj, path, val) {
    const ks = path.split('.');
    let o = obj;
    for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]] = o[ks[i]] || {};
    o[ks[ks.length - 1]] = val;
  }

  function refreshSummary(kind, id) {
    const el = document.querySelector(`[data-sum="${kind}|${id}"]`);
    if (!el) return;
    if (kind === 'store') el.innerHTML = V.storeSummary(M.store(id));
    else el.innerHTML = V.staffSummary(M.staff(id));
  }

  function onChange(e) {
    const el = e.target;
    const st = S();
    if (el.dataset.bind) {
      const [kind, id, path] = el.dataset.bind.split('|');
      const obj = kind === 'store' ? M.store(id) : kind === 'staff' ? M.staff(id) : st.settings;
      if (!obj) return;
      let v = el.value;
      if (el.dataset.type === 'num') v = Math.max(0, parseInt(v, 10) || 0);
      if (el.dataset.type === 'bool') v = el.checked;
      if (kind === 'settings' && path === 'maxConsecutive') v = Math.max(2, v || 5);
      setPath(obj, path, v);
      DB.save();
      if (el.dataset.rerender) render();
      else {
        refreshSummary(kind, id);
        if (kind === 'settings') $('#brandName').textContent = st.settings.appName;
      }
      return;
    }
    if (el.dataset.closed) {
      const s = M.store(el.dataset.closed), w = +el.dataset.w;
      const set = new Set(s.closedDays || []);
      el.checked ? set.add(w) : set.delete(w);
      s.closedDays = [...set].sort();
      DB.save(); refreshSummary('store', s.id); return;
    }
    if (el.dataset.cap) {
      const p = M.staff(el.dataset.cap);
      const box = el.closest('.menu');
      if (el.value === 'all') {
        box.querySelectorAll('input[value]:not([value="all"])').forEach(i => { i.disabled = el.checked; if (el.checked) i.checked = false; });
      }
      const allOn = box.querySelector('input[value="all"]').checked;
      p.stores = allOn ? ['all'] : [...box.querySelectorAll('input:checked')].map(i => i.value);
      DB.save();
      document.querySelector(`[data-capsum="${p.id}"]`).textContent = M.capLabel(p);
      refreshSummary('staff', p.id); return;
    }
    if (el.dataset.icon) { loadIcon(el.dataset.icon, el.files[0]); return; }
    if (el.dataset.grant) {
      const p = M.staff(el.dataset.grant);
      const g = p.grants[+el.dataset.gi];
      g[el.dataset.gf] = el.dataset.gf === 'days' ? Math.max(0, parseInt(el.value, 10) || 0) : el.value;
      DB.save(); render(); return;
    }
    const ch = el.dataset.change;
    if (ch === 'status') {
      const histSnap = monthSnap(ui.ym);
      DB.month(ui.ym).status = el.value;
      record(ui.ym, el.value === 'final' ? '状態を確定に変更' : '状態を暫定に変更', histSnap);
      logHistory(ui.ym, 'status', el.value === 'final' ? '状態を「確定」に変更' : '状態を「暫定」に変更');
      DB.save(); render();
      toast(el.value === 'final' ? '確定にしました。共有ボタンから最新版を送ってください' : '暫定に戻しました');
    } else if (ch === 'me') {
      ui.me = el.value; ui.onlyMe = ui.onlyMe && !!ui.me;
      try { localStorage.setItem('shiftboard:me', M.staff(ui.me)?.name || ''); } catch (err) { /* noop */ }
      render();
    } else if (ch === 'onlyMe') { ui.onlyMe = el.checked; render(); }
    else if (el.name === 'ceType') updateCellEditor();
    else if (el.name === 'csvMode' || el.dataset.csvsid !== undefined) updateCsvModal();
    else if (el.id === 'ceStore') updateCellEditor(true);
  }

  let reqTimer;
  function onInput(e) {
    if (e.target.id === 'reqText') { clearTimeout(reqTimer); reqTimer = setTimeout(renderReqPreview, 150); }
  }

  /* ---------- アクション ---------- */
  const actions = {
    'modal-close': closeModal,
    'prev-month': () => { ui.ym = U.addMonth(ui.ym, -1); ui.day = 1; render(); },
    'next-month': () => { ui.ym = U.addMonth(ui.ym, 1); ui.day = 1; render(); },
    'prev-day': () => { ui.day--; render(); },
    'next-day': () => { ui.day++; render(); },
    'toggle-alerts': () => { ui.alertsOpen = !ui.alertsOpen; renderAlertBar(); },
    'alert-go': t => {
      const a = alerts.list[+t.dataset.i];
      if (a.type === 'streak') {
        ui.tab = 'month'; render();
        const col = [...document.querySelectorAll(`[data-col="${a.sid}"], td.c[data-sid="${a.sid}"]`)];
        col[0]?.scrollIntoView({ inline: 'center', block: 'nearest' });
        document.querySelector(`td.c[data-sid="${a.sid}"][data-d="${a.from}"]`)?.scrollIntoView({ block: 'center', inline: 'center' });
        col.forEach(e => e.classList.add('flash'));
        setTimeout(() => col.forEach(e => e.classList.remove('flash')), 1600);
      } else { ui.day = a.d; ui.tab = 'day'; render(); }
    },
    'req-input': openRequestModal,
    'req-mode': t => { saveReqDraft(); ui.reqMode = t.dataset.mode; renderRequestModal(); },
    'hist-undo': undoStep,
    'hist-redo': redoStep,
    'undo-dismiss': () => { ui.undo = null; render(); },
    'staff-menu': t => openStaffMenu(t.dataset.sid),
    'staff-reset': t => resetStaff(t.dataset.sid, t.dataset.mode),
    'store-bulk': t => openStoreBulk(t.dataset.sid),
    'staff-auto': async t => {
      const p = M.staff(t.dataset.sid);
      if (!await ask(`${p.name}さんの${ymLabel()}のシフトを、スタッフ設定をもとに自動作成します。\n希望休・有給・臨時休・出勤希望日・固定したセルと、ほかのスタッフのシフトはそのまま残ります。`, { ok: '自動作成する' })) return;
      closeModal();
      runScheduler(true, new Set([p.id]));
    },
    'store-bulk-apply': t => applyStoreBulk(t.dataset.sid),
    'staff-menu-back': t => openStaffMenu(t.dataset.sid),
    'history': openHistory,
    'history-clear': async () => {
      if (!await ask(`${ymLabel()}の変更履歴をすべて消去しますか？（シフト自体は変わりません）`, { ok: '消去する', danger: true })) return;
      DB.month(ui.ym).history = []; DB.save(); openHistory();
    },
    'req-apply': t => applyRequests(t.dataset.auto === '1'),
    'fix': () => runScheduler(false),
    'clear-month': async () => {
      if (!await ask(`${ymLabel()}のシフトを白紙に戻します（希望休・有給も消えます）。よろしいですか？`, { ok: '白紙に戻す', danger: true })) return;
      const old = S().months[ui.ym];
      const before = JSON.stringify(old?.cells || {});
      const histSnap = monthSnap(ui.ym);
      delete S().months[ui.ym];
      DB.month(ui.ym).history = old?.history || [];
      logHistory(ui.ym, 'clear', 'この月を白紙に戻した（希望休・有給・出勤希望も削除）', before);
      record(ui.ym, '月の白紙化', histSnap);
      dropUndo(); DB.save(); render(); toast('白紙に戻しました');
    },
    'csv-export': csvExport,
    'csv-import': () => { $('#csvFile').value = ''; $('#csvFile').click(); },
    'csv-apply': applyCsvImport,
    'csv-check-all': t => {
      document.querySelectorAll('[data-csvsid]').forEach(cb => { cb.checked = t.dataset.on === '1'; });
      updateCsvModal();
    },
    'export-pdf': t => exportImage('pdf', t.dataset.view),
    'export-jpg': t => exportImage('jpg', t.dataset.view),
    'share': copyShareLink,
    'share-fallback-copy': () => {
      const inp = $('#shareUrl');
      inp.select(); inp.setSelectionRange(0, inp.value.length);
      try { document.execCommand('copy'); toast('共有リンクをコピーしました'); closeModal(); }
      catch (e) { toast('リンクを長押し（右クリック）してコピーしてください'); }
    },
    'save-files': saveFiles,
    'sheet-share': async () => {
      try { await navigator.share({ files: [sheetFile], title: `${ymLabel()} シフト` }); }
      catch (e) { if (e.name !== 'AbortError') toast('共有できませんでした。画像を長押しして保存してください'); }
    },
    'cell-save': saveCell,
    'add-to-store': t => openPicker(t.dataset.store),
    'pick-staff': t => openCellEditor(t.dataset.sid, ui.day, { store: t.dataset.store }),

    // 設定
    'add-store': () => {
      const id = U.uid('st_');
      const used = new Set(S().stores.map(s => s.color));
      S().stores.push({
        id, name: `新しい店舗${S().stores.length + 1}`, short: '新', icon: '',
        color: ['#F5A524', '#3B82F6', '#10B981', '#EF4444', '#8B5CF6', '#EC4899'].find(c => !used.has(c)) || '#64748B',
        hours: { wd: { open: '10:00', close: '19:00' }, hol: { open: '10:00', close: '19:00' } },
        req: { wd: 1, hol: 1 }, allOpen: false, closedDays: [], closedOnHolidays: false, closedDates: '', aprAlert: true,
      });
      ui.openCards.add(id); DB.save(); render();
      setTimeout(() => document.querySelector(`[data-card="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
    },
    'del-store': async t => {
      const st = M.store(t.dataset.id);
      if (!await ask(`「${st.name}」を削除しますか？\nこの店舗をメインにしているスタッフは「フリー」になります。`, { ok: '削除する', danger: true })) return;
      S().stores = S().stores.filter(s => s.id !== st.id);
      S().staff.forEach(p => {
        if (p.main === st.id) p.main = 'free';
        p.stores = (p.stores || []).filter(x => x !== st.id);
        if (!p.stores.length) p.stores = ['all'];
      });
      DB.save(); render();
    },
    'add-staff': () => {
      const id = U.uid('sf_');
      S().staff.push({ id, name: '新しいスタッフ', short: '新', type: 'パート', start: '10:00', end: '18:00', stores: ['all'], main: 'free', offDays: 9, grants: [] });
      ui.openCards.add(id); DB.save(); render();
      setTimeout(() => document.querySelector(`[data-card="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
    },
    'del-staff': async t => {
      const p = M.staff(t.dataset.id);
      if (!await ask(`「${p.name}」さんを削除しますか？（過去のシフトからも表示されなくなります）`, { ok: '削除する', danger: true })) return;
      S().staff = S().staff.filter(s => s.id !== p.id);
      DB.save(); render();
    },
    'move': t => {
      const arr = S()[t.dataset.kind];
      const i = arr.findIndex(x => x.id === t.dataset.id), j = i + +t.dataset.dir;
      if (j < 0 || j >= arr.length) return;
      [arr[i], arr[j]] = [arr[j], arr[i]];
      DB.save(); render();
    },
    'set-color': t => { M.store(t.dataset.id).color = t.dataset.color; DB.save(); render(); },
    'del-icon': t => { M.store(t.dataset.id).icon = ''; DB.save(); render(); },
    'toggle-leave': t => { ui.openLeave = ui.openLeave === t.dataset.id ? '' : t.dataset.id; render(); },
    'add-grant': t => {
      const p = M.staff(t.dataset.id);
      p.grants = p.grants || [];
      p.grants.push({ date: U.todayStr(), days: 10 });
      DB.save(); render();
    },
    'del-grant': async t => {
      const p = M.staff(t.dataset.id);
      if (!await ask('この付与を削除しますか？', { ok: '削除する', danger: true })) return;
      p.grants.splice(+t.dataset.gi, 1); DB.save(); render();
    },
    'backup-export': () => download(backupBlob(), `settings_${U.todayStr().replace(/-/g, '_')}.json`),
    'backup-import': () => { $('#jsonFile').value = ''; $('#jsonFile').click(); },
    'load-sample': async () => {
      if (!await ask('店舗・スタッフ・シフトをすべてサンプルデータに置き換えます。よろしいですか？', { ok: '置き換える', danger: true })) return;
      DB.reset(); render(); toast('サンプルデータに戻しました');
    },
    'reset-all': async () => {
      if (!await ask('すべての月のシフト（希望休・有給を含む）を削除します。店舗・スタッフ設定は残ります。よろしいですか？', { ok: '削除する', danger: true })) return;
      S().months = {}; DB.save(); render(); toast('シフトを削除しました');
    },
  };

  /* ---------- 自動作成 ---------- */
  /** 自動作成・自動調整（実行前の状態を控え、失敗・悪化時は自動で元に戻す） */
  /** only: 対象スタッフID の Set（「入力スタッフのみ反映」時） */
  async function runScheduler(fresh, only = null) {
    if (!S().stores.length || !S().staff.length) { toast('先に「設定」で店舗とスタッフを登録してください'); return; }
    if (!fresh && !await ask('現在のシフトを自動で調整します。\n希望休・有給・出勤希望・固定したセルは変わりません。\n\n調整後に「もとに戻す」で取り消せます。また、改善しなかった場合は自動で元のシフトに戻します。', { ok: '調整する' })) return;
    const ym = ui.ym;
    const mon = DB.month(ym);
    const snap = JSON.stringify(mon.cells);
    const histSnap = monthSnap(ym);
    const prevUpdated = mon.updatedAt;
    const beforeList = Alerts.compute(S(), ym).list;
    const before = Alerts.score(beforeList, S());
    busy(true, fresh ? 'シフトを自動作成しています…' : 'アラートを調整しています…');
    await new Promise(r => setTimeout(r, 40));
    try {
      Scheduler.run(S(), ym, { fresh, only });
      const afterList = Alerts.compute(S(), ym).list;
      const after = Alerts.score(afterList, S());
      if (!fresh && after >= before) {
        mon.cells = JSON.parse(snap); mon.updatedAt = prevUpdated;
        ui.undo = null;
        logHistory(ym, 'fix', '自動調整を実行（改善しないため変更なし）');
        DB.save(); render();
        toast(`調整しても改善しないため、元のシフトのままにしました（要確認 ${beforeList.length}件）`);
      } else {
        const prev = JSON.parse(snap), changed = new Set();
        for (const p of S().staff) {
          for (let d = 1; d <= 31; d++) {
            if (JSON.stringify(prev[p.id]?.[d] || null) !== JSON.stringify(mon.cells[p.id]?.[d] || null)) changed.add(`${p.id}:${d}`);
          }
        }
        ui.undo = { ym, label: fresh ? '自動作成' : '自動調整', changed };
        record(ym, fresh ? 'シフトの自動作成' : 'アラート自動調整', histSnap);
        const names = { short: '人員不足', appraiser: '査定員不在', streak: '連勤超過', warn: 'その他' };
        const cnt = (L, t) => L.filter(x => x.type === t).length;
        const diff = Object.keys(names).filter(t => cnt(beforeList, t) !== cnt(afterList, t))
          .map(t => `${names[t]} ${cnt(beforeList, t)}→${cnt(afterList, t)}件`).join('、');
        const who = only ? `・${[...only].map(id => M.staff(id)?.name).filter(Boolean).join('・')}のみ` : '';
        logHistory(ym, fresh ? 'auto' : 'fix', fresh ? `自動作成（要確認 ${afterList.length}件${who}）` : `自動調整：${diff || `要確認 ${afterList.length}件`}`, snap);
        DB.save(); render();
        toast(fresh ? `${only ? `${[...only].map(id => M.staff(id)?.name).filter(Boolean).join('・')}さんの` : ''}シフトを自動作成しました（要確認 ${afterList.length}件）`
          : `調整しました：${diff || `要確認 ${afterList.length}件`}（${changed.size}セル変更）`);
      }
    } catch (err) {
      console.error(err);
      mon.cells = JSON.parse(snap); mon.updatedAt = prevUpdated;
      DB.save(); render();
      toast('エラーが発生したため、元のシフトに戻しました: ' + err.message);
    }
    busy(false);
  }
  /* ---------- 変更履歴（月ごとに最大100件） ---------- */
  const H_TYPES = {
    edit: '手動編集', reset: 'リセット', bulk: '店舗一括変更', auto: '自動作成', fix: '自動調整', undo: 'もとに戻す', redo: 'やり直す', req: '希望休', want: '出勤希望日',
    csv: 'CSV読込', clear: '白紙', status: '状態変更', share: '共有',
  };
  const cellLabel = c => (c ? CSV.cellText(c, S()) : '') || '未設定';
  /** 変更前（JSON文字列 or オブジェクト）と現在のセルを比べ、[日, 氏名, 変更前, 変更後] の一覧を作る */
  function diffCells(before, after) {
    const b = typeof before === 'string' ? JSON.parse(before) : (before || {});
    const out = [];
    const ids = new Set([...Object.keys(b), ...Object.keys(after || {})]);
    for (let d = 1; d <= 31; d++) {
      for (const sid of ids) {
        const x = b[sid]?.[d] || null, y = after?.[sid]?.[d] || null;
        const lx = cellLabel(x), ly = cellLabel(y);
        if (lx !== ly) out.push([d, M.staff(sid)?.name || '（削除済み）', lx, ly]);
      }
    }
    return out;
  }
  function logHistory(ym, type, summary, before, note = '') {
    const mon = DB.month(ym);
    const diffs = before === undefined ? [] : diffCells(before, mon.cells);
    mon.history = mon.history || [];
    mon.history.unshift({ t: Date.now(), type, summary, note, n: diffs.length, diffs: diffs.slice(0, 500) });
    if (mon.history.length > 100) mon.history.length = 100;
  }

  /** 自動処理の「変更箇所の点線表示」を消す */
  const dropUndo = () => { ui.undo = null; };

  /* ---------- もとに戻す / やり直す（直近50操作・ページを開き直すと消えます） ---------- */
  const stack = { undo: [], redo: [] };
  const monthSnap = ym => {
    const m = S().months[ym];
    return JSON.stringify({ cells: m?.cells || {}, wants: m?.wants || {}, fullWork: m?.fullWork || {}, status: m?.status || 'draft' });
  };
  function restoreSnap(ym, snap) {
    const o = JSON.parse(snap), m = DB.month(ym);
    m.cells = o.cells; m.wants = o.wants; m.fullWork = o.fullWork; m.status = o.status;
    m.updatedAt = Date.now();
  }
  /** 操作の前の状態（monthSnap）を渡して記録する。変化がなければ記録しない */
  function record(ym, label, before) {
    const after = monthSnap(ym);
    if (after === before) return;
    DB.month(ym).updatedAt = Date.now(); // 最終更新日時（シフトの内容が変わったときだけ更新）
    stack.undo.push({ ym, label, before, after });
    if (stack.undo.length > 50) stack.undo.shift();
    stack.redo = [];
  }
  function undoStep() {
    const e = stack.undo.pop();
    if (!e) { toast('もとに戻せる操作はありません'); return; }
    const cur = JSON.stringify(DB.month(e.ym).cells);
    restoreSnap(e.ym, e.before);
    stack.redo.push(e);
    logHistory(e.ym, 'undo', `「${e.label}」をもとに戻した`, cur);
    ui.undo = null; ui.ym = e.ym;
    DB.save(); render();
    toast(`「${e.label}」をもとに戻しました`);
  }
  function redoStep() {
    const e = stack.redo.pop();
    if (!e) { toast('やり直せる操作はありません'); return; }
    const cur = JSON.stringify(DB.month(e.ym).cells);
    restoreSnap(e.ym, e.after);
    stack.undo.push(e);
    logHistory(e.ym, 'redo', `「${e.label}」をやり直した`, cur);
    ui.undo = null; ui.ym = e.ym;
    DB.save(); render();
    toast(`「${e.label}」をやり直しました`);
  }

  /* ---------- スタッフ個別のリセット ---------- */
  function openStaffMenu(sid) {
    const p = M.staff(sid);
    if (!p) return;
    const row = S().months[ui.ym]?.cells?.[sid] || {};
    const cnt = f => Object.values(row).filter(f).length;
    const work = cnt(c => c.t === 'w'), req = cnt(c => c.t === 'o' && (c.k === 'req' || c.k === 'paid'));
    const wish = (S().months[ui.ym]?.wants?.[sid]?.days || []).length;
    openModal(`${modalHead(`${U.esc(p.name)}さん <small>${ymLabel()}</small>`)}
      <div class="modal-body">
        <p class="hint">現在：出勤 ${work}日 ・ 希望休/有給 ${req}日${wish ? ` ・ 出勤希望日 ${wish}日` : ''}</p>
        <div class="pick-list">
          <button class="pick" data-act="staff-auto" data-sid="${sid}">
            <b>自動作成</b><span class="muted">スタッフ設定（メイン店舗・対応店舗・月の休日数${p.noWeekend ? '・土日勤務不可' : ''}）をもとに、このスタッフのシフトだけ作成します</span></button>
          <button class="pick" data-act="store-bulk" data-sid="${sid}" ${work ? '' : 'disabled'}>
            <b>出勤店舗一括変更</b><span class="muted">${work ? 'この月の出勤日の店舗を、すべてひとつの店舗に変更します' : '出勤日がないため変更できません'}</span></button>
          <button class="pick" data-act="staff-reset" data-sid="${sid}" data-mode="shift">
            <b>シフトのみリセット</b><span class="muted">出勤・休(自動)を消します。希望休・有給・臨時休・出勤希望日は残します</span></button>
          <button class="pick" data-act="staff-reset" data-sid="${sid}" data-mode="all">
            <b>すべてリセット</b><span class="muted">この月の希望休・有給・臨時休・出勤希望日も含めて白紙にします</span></button>
        </div>
        <p class="tiny muted">リセット後は「シフトを作成」で「入力スタッフのみ反映」を使うと、このスタッフだけ作り直せます。「もとに戻す」で取り消しもできます。</p>
      </div>`);
  }
  /* ---------- 出勤店舗の一括変更 ---------- */
  function openStoreBulk(sid) {
    const p = M.staff(sid);
    const row = S().months[ui.ym]?.cells?.[sid] || {};
    const work = Object.values(row).filter(c => c.t === 'w');
    const cur = S().stores.map(st => ({ st, n: work.filter(c => c.s === st.id).length })).filter(x => x.n);
    const def = p.main !== 'free' && M.store(p.main) ? p.main : S().stores[0]?.id;
    openModal(`${modalHead(`${U.esc(p.name)}さん <small>出勤店舗一括変更</small>`)}
      <div class="modal-body">
        <p class="hint">${ymLabel()}の出勤日（${work.length}日）の店舗を、選んだ店舗にすべて変更します。<br>
          現在：${cur.map(x => `${U.esc(x.st.name)} ${x.n}日`).join(' ・ ') || 'なし'}</p>
        <div class="f-row"><label>変更先の店舗</label><select id="bulkStore">
          ${S().stores.map(st => `<option value="${st.id}" ${st.id === def ? 'selected' : ''}>${U.esc(st.name)}${M.canWork(p, st.id) ? '' : '（対応外）'}</option>`).join('')}
        </select></div>
        <label class="chk"><input type="checkbox" id="bulkTimes" checked> 勤務時間を変更先の店舗の営業時間に合わせる（基本勤務時間をもとに再設定）</label>
        <p class="tiny muted">・変更先の店舗が定休日の日は変更せず、そのまま残します<br>
          ・変更した日は「固定」になり、アラート自動調整で元に戻りません<br>
          ・実行後に「もとに戻す」で取り消せます</p>
      </div>
      <div class="modal-foot"><button class="btn ghost" data-act="staff-menu-back" data-sid="${sid}">戻る</button>
        <button class="btn primary" data-act="store-bulk-apply" data-sid="${sid}">一括変更する</button></div>`);
  }
  async function applyStoreBulk(sid) {
    const p = M.staff(sid);
    const st = M.store($('#bulkStore').value);
    const fitTimes = $('#bulkTimes').checked;
    if (!st) return;
    if (!M.canWork(p, st.id) && !await ask(`${st.name}は${p.name}さんの対応店舗に含まれていません。それでも変更しますか？`, { ok: '変更する' })) return;
    const ym = ui.ym, mon = DB.month(ym), [y, m] = U.parseYM(ym);
    const snap = JSON.stringify(mon.cells);
    const histSnap = monthSnap(ym);
    const row = mon.cells[sid] || {};
    const changed = new Set(), skipped = [];
    for (const [d, c] of Object.entries(row)) {
      if (c.t !== 'w') continue;
      const sd = M.storeDay(st, y, m, +d);
      if (!sd) { if (c.s !== st.id) skipped.push(+d); continue; }
      const [a, b] = fitTimes ? M.defaultTimes(p, sd) : [c.st, c.en];
      const next = { ...c, s: st.id, st: a, en: b, lk: 1 };
      if (JSON.stringify(next) !== JSON.stringify(c)) { row[d] = next; changed.add(`${sid}:${d}`); }
    }
    mon.updatedAt = Date.now();
    closeModal();
    if (!changed.size) {
      render();
      toast(skipped.length ? `定休日のため変更できる日がありませんでした（${skipped.sort((a, b) => a - b).join('・')}日）` : `すでにすべて${st.name}です`);
      return;
    }
    const skipNote = skipped.length ? `（定休日のため ${skipped.sort((a, b) => a - b).join('・')}日 は変更せず）` : '';
    logHistory(ym, 'bulk', `${p.name}さんの出勤店舗を${st.name}に一括変更${skipNote}`, snap);
    ui.undo = { ym, label: `${p.name}さんの店舗一括変更`, changed };
    record(ym, `${p.name}さんの店舗一括変更`, histSnap);
    DB.save(); render();
    toast(`${p.name}さんの出勤${changed.size}日を${st.name}に変更しました${skipNote}`);
  }

  async function resetStaff(sid, mode) {
    const p = M.staff(sid);
    const all = mode === 'all';
    if (!await ask(`${p.name}さんの${ymLabel()}の${all ? 'シフト・希望休・有給・出勤希望日をすべて' : 'シフト（出勤・休(自動)）を'}リセットします。よろしいですか？`, { ok: 'リセットする', danger: true })) return;
    const ym = ui.ym, mon = DB.month(ym);
    const snap = JSON.stringify(mon.cells), histSnap = monthSnap(ym);
    const row = mon.cells[sid] || {};
    if (all) {
      delete mon.cells[sid];
      if (mon.wants) delete mon.wants[sid];
      if (mon.fullWork) delete mon.fullWork[sid];
    } else {
      const keep = {};
      for (const [d, c] of Object.entries(row)) if (c.t === 'o' && (c.k === 'req' || c.k === 'paid' || (c.k === 'closed' && c.lk))) keep[d] = c;
      mon.cells[sid] = keep;
    }
    mon.updatedAt = Date.now();
    const changed = new Set(Object.keys(row).filter(d => JSON.stringify(row[d]) !== JSON.stringify(mon.cells[sid]?.[d] || null)).map(d => `${sid}:${d}`));
    logHistory(ym, 'reset', `${p.name}さんを${all ? 'すべて' : 'シフトのみ'}リセット`, snap);
    ui.undo = { ym, label: `${p.name}さんのリセット`, changed };
    record(ym, `${p.name}さんのリセット`, histSnap);
    DB.save(); closeModal(); render();
    toast(`${p.name}さんの${all ? 'この月のデータをすべて' : 'シフトを'}リセットしました`);
  }

  function openHistory() {
    const list = S().months[ui.ym]?.history || [];
    const fmt = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${U.pad2(d.getHours())}:${U.pad2(d.getMinutes())}`; };
    const [, m] = U.parseYM(ui.ym);
    const body = list.length ? list.map(h => {
      const head = `<span class="h-time">${fmt(h.t)}</span><span class="h-type t-${h.type}">${H_TYPES[h.type] || h.type}</span>
        <span class="h-sum">${U.esc(h.summary)}</span>${h.n ? `<span class="h-n">${h.n}セル</span>` : ''}`;
      if (!h.n && !h.note) return `<div class="hist">${head}</div>`;
      return `<details class="hist"><summary>${head}</summary>
        ${h.note ? `<pre class="h-note">${U.esc(h.note)}</pre>` : ''}
        ${h.n ? `<ul class="h-diffs">${h.diffs.map(([d, name, a, b]) => `<li><b>${m}/${d}</b> ${U.esc(name)}：<span class="h-before">${U.esc(a)}</span> → <span class="h-after">${U.esc(b)}</span></li>`).join('')}
          ${h.n > h.diffs.length ? `<li class="muted">ほか ${h.n - h.diffs.length}件</li>` : ''}</ul>` : ''}
      </details>`;
    }).join('') : '<p class="muted center">まだ履歴はありません</p>';
    openModal(`${modalHead(`${ymLabel()} の変更履歴`)}
      <div class="modal-body"><p class="hint">新しい順に表示します（この月の最新100件）。行をタップすると変更したセルの内容を確認できます。</p>
        <div class="hist-list">${body}</div></div>
      <div class="modal-foot">${list.length ? '<button class="btn ghost danger" data-act="history-clear">履歴を消去</button>' : ''}<span style="flex:1"></span>
        <button class="btn" data-act="modal-close">閉じる</button></div>`, 'wide');
  }

  /* ---------- 希望休・出勤希望の入力 ---------- */
  const reqDraft = { off: null, want: null };
  function currentReqText() {
    const mon = S().months[ui.ym];
    if (mon?.reqText) return mon.reqText;
    if (!mon) return '';
    return S().staff.map(p => {
      const row = mon.cells[p.id] || {};
      const ds = Object.keys(row).map(Number).sort((a, b) => a - b)
        .filter(d => row[d].t === 'o' && (row[d].k === 'req' || row[d].k === 'paid'))
        .map(d => d + (row[d].k === 'paid' ? '有' : ''));
      return ds.length ? `${p.name}　${ds.join(',')}` : '';
    }).filter(Boolean).join('\n');
  }
  function currentWantText() {
    const mon = S().months[ui.ym];
    if (mon?.wantText) return mon.wantText;
    return Object.entries(mon?.wants || {}).map(([sid, w]) => {
      const p = M.staff(sid);
      return p && w.days.length ? `${p.name}　${w.days.join(',')}` : '';
    }).filter(Boolean).join('\n');
  }
  function saveReqDraft() {
    const t = $('#reqText'); if (t) reqDraft[ui.reqMode] = t.value;
    const o = $('#reqOnlyInput'); if (o) ui.reqOnlyInput = o.checked;
    const fw = $('#reqFullWork'); if (fw) ui.reqFullWork = fw.checked;
  }
  function openRequestModal() {
    reqDraft.off = currentReqText();
    reqDraft.want = currentWantText();
    renderRequestModal();
  }
  function renderRequestModal() {
    const want = ui.reqMode === 'want';
    const tab = (mode, label) => `<button class="rq-tab${ui.reqMode === mode ? ' active' : ''}" data-act="req-mode" data-mode="${mode}">${label}</button>`;
    openModal(`${modalHead(`${ymLabel()} のシフトを作成`)}
      <div class="modal-body">
        <div class="rq-tabs">${tab('off', '希望休から作成')}${tab('want', '出勤希望日から作成')}</div>
        ${want
          ? `<p class="hint"><b>「スタッフ名　出勤希望日」</b>を1行に1人ずつ入力してください（例：伊藤　2,3,9 ／「5-8」で範囲指定）。<br>
             <b>入力した日だけ出勤</b>になり、それ以外の日は休みになります。出勤日の店舗と時間は、<b>メイン店舗・対応店舗</b>に応じて自動で割り当てます。</p>`
          : `<p class="hint"><b>「スタッフ名　希望休」</b>を1行に1人ずつ入力してください。LINE等で集めたテキストをそのまま貼り付けられます（「3-5」で範囲指定、「15有」で有給）。<br>
             <b>入力した日を休み</b>にし、残りの日は<b>メイン店舗・対応店舗</b>に応じて自動で出勤を割り当てます（休日数は設定の「月の休日数」が目安）。</p>`}
        <textarea id="reqText" rows="8" placeholder="${want ? '伊藤　2,3,9,10,16\n増山　5-8,20' : '平賀　1,4,7,11,14\n酒井　15,23,24有\n中村　7-8'}">${U.esc(reqDraft[ui.reqMode] || '')}</textarea>
        <div id="reqPreview" class="req-preview"></div>
        ${want ? '' : `<label class="chk"><input type="checkbox" id="reqFullWork" ${ui.reqFullWork ? 'checked' : ''}> 希望休以外は出勤にする（入力したスタッフは、希望休・有給以外の日をすべて出勤にします）</label>`}
        <label class="chk"><input type="checkbox" id="reqReplace" checked> この月の既存の${want ? '出勤希望日' : '希望休・有給'}を置き換える</label>
        <label class="chk"><input type="checkbox" id="reqOnlyInput" ${ui.reqOnlyInput ? 'checked' : ''}> 入力スタッフのみ反映（入力したスタッフだけシフトを作り直し、ほかのスタッフのシフトは変えない）</label>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-act="modal-close">キャンセル</button>
        <button class="btn primary" data-act="req-apply" data-auto="1">シフトを作成</button>
      </div>`, 'wide');
    renderReqPreview();
    $('#reqText').focus();
  }
  function renderReqPreview() {
    const [y, m] = U.parseYM(ui.ym);
    const want = ui.reqMode === 'want';
    const text = $('#reqText')?.value || '';
    reqParsed = Parser.parseRequests(text, S().staff, U.daysInMonth(y, m));
    const el = $('#reqPreview');
    if (!reqParsed.length) { el.innerHTML = '<p class="muted center">ここに判別結果が表示されます</p>'; return; }
    el.innerHTML = `<table class="ptable"><thead><tr><th>入力</th><th>スタッフ</th><th>${want ? '出勤希望日' : '希望休'}</th></tr></thead><tbody>
      ${reqParsed.map((r, i) => `<tr class="${r.staffId ? '' : 'ng'}">
        <td>${U.esc(r.name || '(名前なし)')}</td>
        <td><select data-reqrow="${i}"><option value="">該当なし（無視）</option>
          ${S().staff.map(p => `<option value="${p.id}" ${p.id === r.staffId ? 'selected' : ''}>${U.esc(p.name)}</option>`).join('')}</select></td>
        <td class="days">${r.days.map(x => want ? `<span class="offchip wishchip">${x.d}</span>`
          : `<span class="offchip ${x.paid ? 'o-paid' : 'o-req'}">${x.d}${x.paid ? '有' : ''}</span>`).join('')}
          ${r.invalid.length ? `<span class="tiny ng">範囲外: ${r.invalid.join(',')}</span>` : ''}
          ${!r.days.length ? '<span class="muted tiny">日付なし</span>' : ''}</td></tr>`).join('')}
      </tbody></table>`;
  }
  async function applyRequests(auto) {
    const want = ui.reqMode === 'want';
    const text = $('#reqText').value;
    document.querySelectorAll('[data-reqrow]').forEach(sel => { reqParsed[+sel.dataset.reqrow].staffId = sel.value; });
    const rows = reqParsed.filter(r => r.staffId);
    const dup = rows.map(r => r.staffId).filter((x, i, a) => a.indexOf(x) !== i);
    if (dup.length && !await ask(`同じスタッフが複数行あります（${[...new Set(dup)].map(id => M.staff(id).name).join('、')}）。まとめて反映しますか？`)) return;
    const mon = DB.month(ui.ym);
    const histBefore = JSON.stringify(mon.cells);
    const histSnap = monthSnap(ui.ym);
    const replace = $('#reqReplace').checked;
    const onlyInput = $('#reqOnlyInput').checked;
    ui.reqOnlyInput = onlyInput;
    const targets = new Set(rows.map(r => r.staffId));
    if (onlyInput && !targets.size) { toast('「入力スタッフのみ反映」がONですが、対象のスタッフが入力されていません'); return; }
    const inScope = sid => !onlyInput || targets.has(sid); // 置き換えの対象（ONなら入力スタッフのみ）
    let n = 0;
    if (want) {
      const only = true; // 出勤希望日から作成：入力した日だけ出勤
      if (!mon.wants) mon.wants = {};
      if (replace) for (const sid of Object.keys(mon.wants)) if (inScope(sid)) delete mon.wants[sid];
      for (const r of rows) {
        const cur = mon.wants[r.staffId];
        const days = [...new Set([...(cur ? cur.days : []), ...r.days.map(x => x.d)])].sort((a, b) => a - b);
        mon.wants[r.staffId] = { days, only };
        if (mon.fullWork) delete mon.fullWork[r.staffId];
        // 出勤希望日と重なる希望休・有給は外す
        for (const d of days) {
          const c = mon.cells[r.staffId]?.[d];
          if (c && c.t === 'o' && (c.k === 'req' || c.k === 'paid')) delete mon.cells[r.staffId][d];
        }
        n += r.days.length;
      }
      mon.wantText = text;
    } else {
      if (replace) {
        for (const [sid, row] of Object.entries(mon.cells)) {
          if (!inScope(sid)) continue;
          for (const d of Object.keys(row)) if (row[d].t === 'o' && (row[d].k === 'req' || row[d].k === 'paid')) delete row[d];
        }
      }
      for (const r of rows) for (const x of r.days) { DB.setCell(ui.ym, r.staffId, x.d, { t: 'o', k: x.paid ? 'paid' : 'req' }); n++; }
      // 希望休で入力したスタッフは、出勤希望日の設定を解除（希望休ベースで作成）
      for (const r of rows) if (mon.wants) delete mon.wants[r.staffId];
      // 「希望休以外は出勤にする」：入力したスタッフに設定（置き換え時は対象範囲の設定をいったん解除）
      const fullWork = $('#reqFullWork').checked;
      ui.reqFullWork = fullWork;
      mon.fullWork = mon.fullWork || {};
      if (replace) for (const sid of Object.keys(mon.fullWork)) if (inScope(sid)) delete mon.fullWork[sid];
      for (const r of rows) { if (fullWork) mon.fullWork[r.staffId] = true; else delete mon.fullWork[r.staffId]; }
      mon.reqText = text;
    }
    const note = rows.map(r => `${M.staff(r.staffId)?.name}：${r.days.map(x => x.d + (x.paid && !want ? '有' : '')).join(',')}`).join('\n');
    logHistory(ui.ym, want ? 'want' : 'req',
      `${want ? '出勤希望日' : '希望休'}を入力（${rows.length}名・${n}日${!want && ui.reqFullWork ? '・希望休以外は出勤' : ''}${replace ? '・置き換え' : ''}）`, histBefore, note);
    record(ui.ym, want ? '出勤希望日の入力' : '希望休の入力', histSnap);
    dropUndo();
    DB.save(); closeModal();
    if (auto) runScheduler(true, onlyInput ? targets : null);
    else { render(); toast(`${want ? '出勤希望' : '希望休'}を${n}件反映しました。シフトには「反映して自動作成」で反映されます`); }
  }

  /* ---------- セル編集 ---------- */
  function openCellEditor(sid, d, preset = {}) {
    const p = M.staff(sid);
    if (!p) return;
    const [y, m] = U.parseYM(ui.ym);
    const c = DB.cell(ui.ym, sid, d);
    editing = { sid, d };
    const type = preset.store ? 'w' : (!c ? 'none' : c.t === 'w' ? 'w' : c.k);
    const curStore = preset.store || (c && c.t === 'w' ? c.s : (p.main !== 'free' ? p.main : S().stores[0]?.id));
    const stores = S().stores.map(st => {
      const sd = M.storeDay(st, y, m, d);
      const note = !sd ? '（定休日）' : !M.canWork(p, st.id) ? '（対応外）' : '';
      return `<option value="${st.id}" ${st.id === curStore ? 'selected' : ''}>${U.esc(st.name)}${note}</option>`;
    }).join('');
    const opt = (v, l) => `<label><input type="radio" name="ceType" value="${v}" ${type === v ? 'checked' : ''}><span>${l}</span></label>`;
    openModal(`${modalHead(`${U.esc(p.name)} <small>${m}/${d}（${U.WD[U.dow(y, m, d)]}）</small>`)}
      <div class="modal-body">
        <div class="seg-radio big">${opt('w', '出勤')}${opt('req', '休(希望)')}${opt('paid', '休(有給)')}${opt('auto', '休(自動)')}${opt('closed', '休(臨時休)')}${opt('none', '未設定')}</div>
        <div id="ceWork" class="ce-work">
          <div class="f-row"><label>店舗</label><select id="ceStore">${stores}</select></div>
          <div class="f-row"><label>勤務時間</label><div><input type="time" step="900" id="ceSt" value="${c && c.t === 'w' ? U.toHM(c.st) : ''}"> 〜
            <input type="time" step="900" id="ceEn" value="${c && c.t === 'w' ? U.toHM(c.en) : ''}"></div></div>
        </div>
        <label class="chk" id="ceLockWrap"><input type="checkbox" id="ceLock" ${!c || c.lk || c.t === 'w' ? 'checked' : ''}> 固定する（自動作成・自動調整で変更しない）</label>
      </div>
      <div class="modal-foot"><button class="btn ghost" data-act="modal-close">キャンセル</button><button class="btn primary" data-act="cell-save">保存</button></div>`);
    updateCellEditor(!(c && c.t === 'w') || !!preset.store);
  }
  function updateCellEditor(resetTimes) {
    const type = document.querySelector('[name="ceType"]:checked')?.value;
    $('#ceWork').hidden = type !== 'w';
    $('#ceLockWrap').hidden = type === 'req' || type === 'paid' || type === 'closed' || type === 'none';
    if (type === 'w' && (resetTimes || !$('#ceSt').value)) {
      const [y, m] = U.parseYM(ui.ym);
      const st = M.store($('#ceStore').value), p = M.staff(editing.sid);
      const sd = st && (M.storeDay(st, y, m, editing.d) || M.storeDay({ ...st, allOpen: true, closedDates: '' }, y, m, editing.d));
      if (sd) { const [a, b] = M.defaultTimes(p, sd); $('#ceSt').value = U.toHM(a); $('#ceEn').value = U.toHM(b); }
    }
  }
  function saveCell() {
    const type = document.querySelector('[name="ceType"]:checked')?.value;
    const lk = $('#ceLock').checked ? 1 : 0;
    let v = null;
    if (type === 'w') {
      const st = U.toMin($('#ceSt').value), en = U.toMin($('#ceEn').value);
      if (st == null || en == null || en <= st) { toast('勤務時間を正しく入力してください'); return; }
      v = { t: 'w', s: $('#ceStore').value, st, en };
      if (lk) v.lk = 1;
    } else if (type === 'req' || type === 'paid') v = { t: 'o', k: type };
    else if (type === 'auto') { v = { t: 'o', k: 'auto' }; if (lk) v.lk = 1; }
    else if (type === 'closed') v = { t: 'o', k: 'closed', lk: 1 }; // 手動の臨時休は常に固定
    const before = JSON.stringify(DB.month(ui.ym).cells);
    const histSnap = monthSnap(ui.ym);
    DB.setCell(ui.ym, editing.sid, editing.d, v);
    const [, m] = U.parseYM(ui.ym);
    logHistory(ui.ym, 'edit', `${M.staff(editing.sid)?.name || ''} ${m}/${editing.d} を編集`, before);
    record(ui.ym, `${M.staff(editing.sid)?.name || ''} ${m}/${editing.d} の編集`, histSnap);
    dropUndo();
    DB.save(); closeModal(); render();
  }
  function openPicker(storeId) {
    const [y, m] = U.parseYM(ui.ym);
    const st = M.store(storeId);
    const list = S().staff.map(p => ({ p, c: DB.cell(ui.ym, p.id, ui.day) }))
      .filter(x => !(x.c && x.c.t === 'w' && x.c.s === storeId))
      .sort((a, b) => (M.canWork(b.p, storeId) - M.canWork(a.p, storeId)));
    openModal(`${modalHead(`${U.esc(st.name)} に配置（${m}/${ui.day}）`)}
      <div class="modal-body"><div class="pick-list">${list.map(({ p, c }) => {
        const now = !c ? '未設定' : c.t === 'w' ? `${M.store(c.s)?.name || ''}に出勤` : V.OFF[c.k]?.full || '休';
        return `<button class="pick" data-act="pick-staff" data-sid="${p.id}" data-store="${storeId}">
          <b>${U.esc(p.name)}</b><span class="muted">${U.esc(p.type)}・${now}</span>${M.canWork(p, storeId) ? '' : '<span class="chip warn">対応外</span>'}</button>`;
      }).join('') || '<p class="muted">配置できるスタッフがいません</p>'}</div></div>`);
  }

  /* ---------- アイコン画像 ---------- */
  function loadIcon(id, file) {
    if (!file) return;
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const size = 128, c = document.createElement('canvas');
      c.width = c.height = size;
      const ctx = c.getContext('2d');
      const s = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      M.store(id).icon = c.toDataURL('image/png');
      URL.revokeObjectURL(url);
      DB.save(); render();
    };
    img.onerror = () => toast('画像を読み込めませんでした');
    img.src = url;
  }

  /* ---------- CSV ---------- */
  /** 設定・全月のシフトを含むJSON（「バックアップを読み込む」で復元できます） */
  const backupBlob = () => new Blob([JSON.stringify(S(), null, 1)], { type: 'application/json' });
  /** 「保存」ボタン：この月のシフトCSVと、設定のJSONをまとめて保存 */
  function saveFiles() {
    if (IN_APP) { toast('アプリ内ブラウザでは保存できません。「ブラウザで開く」から操作してください'); return; }
    csvExport();
    setTimeout(() => download(backupBlob(), `settings_${U.todayStr().replace(/-/g, '_')}.json`), 400);
    toast('シフトのCSVと設定のJSONを保存しました');
  }
  function csvExport() {
    const st = S(), [y, m] = U.parseYM(ui.ym), N = U.daysInMonth(y, m);
    const cells = st.months[ui.ym]?.cells || {};
    const head = ['スタッフ', '雇用区分'];
    for (let d = 1; d <= N; d++) head.push(`${m}/${d}(${U.WD[U.dow(y, m, d)]})`);
    const rows = [head];
    for (const p of st.staff) {
      const r = [p.name, p.type];
      for (let d = 1; d <= N; d++) r.push(CSV.cellText(cells[p.id]?.[d], st));
      rows.push(r);
    }
    download(new Blob([CSV.stringify(rows)], { type: 'text/csv' }), `shift_${U.todayStr().replace(/-/g, '_')}.csv`);
  }
  async function csvImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    let text = await file.text();
    if (text.includes('�')) { // Shift_JIS（Excel保存）対策
      try { text = new TextDecoder('shift_jis').decode(await file.arrayBuffer()); } catch (err) { /* noop */ }
    }
    const rows = CSV.parse(text);
    const hi = rows.findIndex(r => r.slice(1).some(c => /^\s*\d{1,2}\/\d{1,2}/.test(c) || /^\s*\d{1,2}\s*(\(|$)/.test(c)));
    if (hi < 0) { toast('日付の見出し行が見つかりませんでした'); return; }
    const [y, m] = U.parseYM(ui.ym), N = U.daysInMonth(y, m);
    const cols = {};
    rows[hi].forEach((h, j) => {
      const r = h.match(/^\s*(?:\d{1,2}\/)?(\d{1,2})/);
      if (j > 0 && r && +r[1] >= 1 && +r[1] <= N) cols[j] = +r[1];
    });
    const st = S(), unknownNames = [], bad = [];
    const parsed = [];
    for (const r of rows.slice(hi + 1)) {
      const p = Parser.matchStaff(r[0], st.staff);
      if (!p) { if (r[0]?.trim()) unknownNames.push(r[0].trim()); continue; }
      const row = {};
      for (const [j, d] of Object.entries(cols)) {
        const v = CSV.parseCell(r[j], st, p, null);
        if (v === undefined) bad.push(`${p.name} ${d}日「${r[j]}」`);
        else if (v) row[d] = v;
      }
      parsed.push([p.id, row]);
    }
    if (!parsed.length) { toast('取り込めるスタッフの行がありませんでした'); return; }
    csvPending = { parsed, unknownNames, bad };
    openCsvModal();
  }

  /* CSV読込の確認：一括 or 個別（チェックしたスタッフのみ） */
  let csvPending = null;
  function openCsvModal() {
    const { parsed, unknownNames, bad } = csvPending;
    const cur = S().months[ui.ym]?.cells || {};
    const label = c => (c ? CSV.cellText(c, S()) : '');
    const items = parsed.map(([sid, row]) => {
      const p = M.staff(sid);
      const days = new Set([...Object.keys(row), ...Object.keys(cur[sid] || {})]);
      const diff = [...days].filter(d => label(row[d]) !== label(cur[sid]?.[d])).length;
      const work = Object.values(row).filter(c => c.t === 'w').length;
      const off = Object.values(row).filter(c => c.t === 'o').length;
      const badN = bad.filter(b => b.startsWith(p.name + ' ')).length;
      return `<label class="csv-item"><input type="checkbox" data-csvsid="${sid}" disabled>
        <b>${U.esc(p.name)}</b><span class="muted">出勤 ${work}日・休み ${off}日</span>
        ${diff ? `<span class="chip warn">変更 ${diff}日</span>` : '<span class="chip gray">変更なし</span>'}
        ${badN ? `<span class="chip ng">読めないセル ${badN}</span>` : ''}</label>`;
    }).join('');
    openModal(`${modalHead(`${ymLabel()} にCSVを読み込む`)}
      <div class="modal-body">
        <div class="seg-radio big">
          <label><input type="radio" name="csvMode" value="all" checked><span>一括（${parsed.length}名すべて）</span></label>
          <label><input type="radio" name="csvMode" value="pick"><span>個別（チェックしたスタッフのみ）</span></label>
        </div>
        <div class="csv-tools" id="csvTools" hidden>
          <button class="btn sm ghost" data-act="csv-check-all" data-on="1">すべて選択</button>
          <button class="btn sm ghost" data-act="csv-check-all" data-on="0">すべて解除</button>
        </div>
        <div class="csv-list">${items}</div>
        ${unknownNames.length ? `<p class="note warn">未登録のため読み込まないスタッフ：${U.esc(unknownNames.join('、'))}</p>` : ''}
        ${bad.length ? `<p class="note warn">解釈できないセル ${bad.length}件は空欄として読み込みます：<br>${U.esc(bad.slice(0, 5).join(' ／ '))}${bad.length > 5 ? ' …' : ''}</p>` : ''}
        <p class="tiny muted">読み込んだスタッフのこの月のシフトは、CSVの内容で上書きされます。読み込まないスタッフは変わりません。「もとに戻す」で取り消せます。</p>
      </div>
      <div class="modal-foot"><button class="btn ghost" data-act="modal-close">キャンセル</button>
        <button class="btn primary" data-act="csv-apply" id="csvApplyBtn">${parsed.length}名分を読み込む</button></div>`, 'wide');
  }
  function updateCsvModal() {
    const pick = document.querySelector('[name="csvMode"]:checked')?.value === 'pick';
    document.querySelectorAll('[data-csvsid]').forEach(cb => { cb.disabled = !pick; });
    $('#csvTools').hidden = !pick;
    const n = pick ? document.querySelectorAll('[data-csvsid]:checked').length : csvPending.parsed.length;
    const btn = $('#csvApplyBtn');
    btn.textContent = `${n}名分を読み込む`;
    btn.disabled = n === 0;
  }
  function applyCsvImport() {
    if (!csvPending) return;
    const pick = document.querySelector('[name="csvMode"]:checked')?.value === 'pick';
    const chosen = new Set([...document.querySelectorAll('[data-csvsid]:checked')].map(cb => cb.dataset.csvsid));
    const targets = csvPending.parsed.filter(([sid]) => !pick || chosen.has(sid));
    if (!targets.length) { toast('読み込むスタッフにチェックを入れてください'); return; }
    const mon = DB.month(ui.ym);
    const histBefore = JSON.stringify(mon.cells);
    const histSnap = monthSnap(ui.ym);
    for (const [sid, row] of targets) mon.cells[sid] = row;
    const names = targets.map(([sid]) => M.staff(sid)?.name).join('・');
    logHistory(ui.ym, 'csv', pick ? `CSVを個別に読み込み（${names}）` : `CSVを一括で読み込み（${targets.length}名分）`, histBefore);
    record(ui.ym, pick ? `CSVの読み込み（${names}）` : 'CSVの一括読み込み', histSnap);
    dropUndo();
    mon.updatedAt = Date.now();
    csvPending = null;
    DB.save(); closeModal(); render();
    toast(pick ? `${names}さんのシフトをCSVから読み込みました` : `CSVを読み込みました（${targets.length}名分）`);
  }
  async function backupImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const obj = JSON.parse(await file.text());
      if (!obj.stores || !obj.staff) throw new Error('形式が違います');
      if (!await ask('現在のデータをバックアップの内容で置き換えます。よろしいですか？')) return;
      DB.replace(obj); render(); toast('バックアップを読み込みました');
    } catch (err) { toast('読み込めませんでした: ' + err.message); }
  }

  /* ---------- 画像・PDF ---------- */
  let logoPng = '';
  async function getLogoPng() {
    if (logoPng) return logoPng;
    const img = new Image();
    img.src = 'assets/logo.svg';
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    c.getContext('2d').drawImage(img, 0, 0, 128, 128);
    return (logoPng = c.toDataURL('image/png'));
  }
  /** view='viewer' のときは閲覧用の形式（休みはすべて「休」・集計は出勤と休日合計のみ）で描画 */
  async function renderCanvas(view) {
    if (!window.html2canvas) throw new Error('画像化ライブラリを読み込めませんでした（オフラインの可能性）');
    const st = S(), [y, m] = U.parseYM(ui.ym);
    const isDay = ui.tab === 'day';
    const asViewer = ui.mode === 'viewer' || view === 'viewer';
    const u = asViewer && ui.mode === 'editor' ? { ...ui, mode: 'viewer', me: '', onlyMe: false, undo: null } : ui;
    const al = asViewer ? { list: [], streak: new Set(), dayShort: {}, storeShort: {} } : alerts;
    const title = isDay ? `${y}年${m}月${ui.day}日（${U.WD[U.dow(y, m, ui.day)]}）シフト` : `${y}年${m}月シフト`;
    const body = isDay ? V.day(st, u, al, { export: true }) : V.month(st, u, al, { export: true }) + V.legend(st, u);
    const stage = $('#exportStage');
    stage.innerHTML = `<div class="export-sheet ${isDay ? 'is-day' : 'is-month'}">
      <div class="ex-head"><img src="${await getLogoPng().catch(() => '')}" alt="">
        <div class="ex-title">${title}</div>
        <div class="ex-date">最終更新 ${U.fmtDateTime(st.months[ui.ym]?.updatedAt) || '—'}</div></div>${body}</div>`;
    await document.fonts.ready;
    const el = stage.firstElementChild;
    try {
      const canvas = await html2canvas(el, { scale: 2, backgroundColor: '#ffffff', logging: false, windowWidth: el.scrollWidth + 40 });
      const suffix = asViewer && ui.mode === 'editor' ? '_閲覧用' : '';
      return { canvas, name: (isDay ? `shift_${ui.ym}-${U.pad2(ui.day)}` : `shift_${ui.ym}`) + suffix };
    } finally { stage.innerHTML = ''; }
  }
  const toBlob = (canvas, type = 'image/jpeg') => new Promise(r => canvas.toBlob(r, type, 0.92));
  function buildPdf(canvas) {
    const { jsPDF } = window.jspdf;
    const land = canvas.width > canvas.height;
    const pdf = new jsPDF({ orientation: land ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });
    const pw = pdf.internal.pageSize.getWidth(), ph = pdf.internal.pageSize.getHeight(), mg = 8;
    const aw = pw - mg * 2, ah = ph - mg * 2;
    const sc = aw / canvas.width, fullH = canvas.height * sc;
    if (fullH <= ah * 1.6) {
      const k = Math.min(1, ah / fullH);
      const w = aw * k, h = fullH * k;
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', (pw - w) / 2, mg, w, h);
    } else {
      const slice = Math.floor(ah / sc);
      for (let y0 = 0, pg = 0; y0 < canvas.height; y0 += slice, pg++) {
        const c2 = document.createElement('canvas');
        c2.width = canvas.width; c2.height = Math.min(slice, canvas.height - y0);
        const ctx = c2.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c2.width, c2.height);
        ctx.drawImage(canvas, 0, y0, c2.width, c2.height, 0, 0, c2.width, c2.height);
        if (pg) pdf.addPage();
        pdf.addImage(c2.toDataURL('image/jpeg', 0.92), 'JPEG', mg, mg, aw, c2.height * sc);
      }
    }
    return pdf;
  }
  async function exportImage(kind, view) {
    busy(true, kind === 'pdf' ? 'PDFを作成しています…' : '画像を作成しています…');
    try {
      const { canvas, name } = await renderCanvas(view);
      if (IN_APP) { busy(false); await openSaveSheet(canvas, name, kind); return; }
      if (kind === 'pdf') {
        if (!window.jspdf) throw new Error('PDFライブラリを読み込めませんでした');
        download(buildPdf(canvas).output('blob'), name + '.pdf');
      } else download(await toBlob(canvas), name + '.jpg');
    } catch (err) { console.error(err); toast(err.message); }
    busy(false);
  }
  /** アプリ内ブラウザ用：画像を表示して長押し保存・共有・外部ブラウザへ誘導 */
  async function openSaveSheet(canvas, name, kind) {
    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    const file = new File([await toBlob(canvas)], name + '.jpg', { type: 'image/jpeg' });
    const canFile = !!(navigator.canShare && navigator.canShare({ files: [file] }));
    openModal(`${modalHead(kind === 'pdf' ? 'PDFの保存' : '画像の保存')}
      <div class="modal-body">
        <p class="note warn">LINEなどのアプリ内ブラウザでは、ファイルを直接ダウンロードできません。${kind === 'pdf' ? '<br>PDFは「ブラウザで開く」から保存してください。' : ''}</p>
        <p class="hint"><b>下の画像を長押し</b>して「画像を保存」（または「写真に追加」）を選ぶと保存できます。</p>
        <div class="save-preview"><img src="${dataUrl}" alt="${U.esc(name)}"></div>
        <div class="share-grid">
          ${canFile ? '<button class="share-btn" data-act="sheet-share"><span class="sicon-b">↗</span>画像を共有・保存</button>' : ''}
          ${IS_LINE ? `<a class="share-btn" href="${U.esc(externalUrl())}"><span class="sicon-b">⇱</span>Safari / Chromeで開く</a>` : ''}
        </div>
        ${IS_LINE ? '' : '<p class="tiny muted">PDFで保存したい場合は、画面右上のメニューから「ブラウザで開く」を選んでください。</p>'}
      </div>`, 'wide');
    sheetFile = file;
  }
  let sheetFile = null;

  /* ---------- 共有 ---------- */
  /** 共有：閲覧専用リンクをクリップボードにコピーするだけ */
  function copyShareLink() {
    const urlP = (async () => (ui.mode === 'viewer' ? location.href
      : `${location.origin}${location.pathname}?openExternalBrowser=1#v=${await Share.encode(S(), ui.ym)}`))();
    // Safari はクリック直後でないとコピーできないため、ClipboardItem にリンク作成の完了待ちを渡す
    let copied;
    try {
      copied = window.ClipboardItem && navigator.clipboard?.write
        ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': urlP.then(u => new Blob([u], { type: 'text/plain' })) })])
        : urlP.then(u => navigator.clipboard.writeText(u));
    } catch (e) { copied = Promise.reject(e); }
    const local = location.protocol === 'file:' || /^(localhost|127\.)/.test(location.hostname);
    const after = () => {
      if (ui.mode === 'editor') { logHistory(ui.ym, 'share', `共有リンクをコピー（${statusLabel()}版）`); DB.save(); }
    };
    Promise.all([urlP, copied]).then(() => {
      after();
      toast(local ? '共有リンクをコピーしました（※この端末内のURLのため、他のスマホでは開けません）'
        : `共有リンクをコピーしました（${ui.mode === 'editor' ? `${ymLabel()}・${statusLabel()}版` : ymLabel()}）`);
    }).catch(async err => {
      console.error(err);
      const url = await urlP.catch(() => null);
      if (!url) { toast('共有リンクを作成できませんでした'); return; }
      after();
      // クリップボードが使えない環境：リンクを表示して手動でコピー
      openModal(`${modalHead('共有リンク')}
        <div class="modal-body">
          <p class="hint">自動でコピーできなかったため、下のリンクをコピーしてください。</p>
          <input type="text" id="shareUrl" readonly value="${U.esc(url)}" style="width:100%">
        </div>
        <div class="modal-foot"><button class="btn ghost" data-act="modal-close">閉じる</button>
          <button class="btn primary" data-act="share-fallback-copy">コピー</button></div>`);
      $('#shareUrl').select();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
  return { toast };
})();
