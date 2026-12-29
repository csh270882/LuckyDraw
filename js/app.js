/* ============================================================
 * 線上抽獎系統 app.js
 * ============================================================ */
(() => {
  'use strict';

  const STORE_KEY = 'luckydraw.v1';
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const DIGITS = '0123456789'.split('');
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  /* ---------------- 狀態 ---------------- */
  // round：目前輪次，每按一次清除中獎人員（且本輪有人中獎）就進入下一輪
  let state = { people: [], prizes: [], winners: {}, round: 1 };
  let currentPrizeId = null;
  let busy = false;
  // 逐一抽出本輪已抽人數，達到抽出人數即停止
  let stepDrawn = 0;
  // 按過逐一抽出後鎖住一次抽出，直到清除中獎人員
  let allDrawLocked = false;
    // 按過一次抽出後鎖住抽出人數與兩個抽獎按鈕，直到按下繼續下一個獎項
  let countLocked = false;
  let pendingReveal = 0;
  // 抽獎畫面上目前顯示的中獎人員（清除後歸零）
  let shownWinners = [];
  const WINNERS_PER_PAGE = 20;
  let winnerPage = 0;
  const MAX_DRAW_PER_ROUND = 999;
  const DEFAULT_PRIZE_ID = '__default_draw_prize__';

  function defaultPrize() {
    return { id: DEFAULT_PRIZE_ID, name: '抽獎', qty: state.people.length, unit: '名', separate: false };
  }
  function drawPrizes() {
    return state.prizes.length ? state.prizes : [defaultPrize()];
  }
  function prizeById(id) {
    return drawPrizes().find(x => x.id === id) || null;
  }
  function drawTitleOf(prize) {
    if (!prize) return '';
    return prize.id === DEFAULT_PRIZE_ID ? '' : prize.name;
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        state = { people: s.people || [], prizes: s.prizes || [], winners: s.winners || {}, round: s.round || 1 };
      }
    } catch (e) { /* 忽略 */ }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
    catch (e) { toast('無法儲存到瀏覽器（儲存空間不足或被停用）', true); }
  }

  const winnersOf = (id) => state.winners[id] || [];
  const currentRoundWinners = (id) => winnersOf(id).filter(w => w.round === state.round);
  const isDone = (p) => winnersOf(p.id).length >= p.qty;
  function wonCodes() {
    const set = new Set();
    Object.values(state.winners).forEach(list => list.forEach(w => set.add(w.code)));
    return set;
  }
  function eligiblePeople() {
    const won = wonCodes();
    return state.people.filter(p => !won.has(p.code));
  }
  function totalWinners() {
    return Object.values(state.winners).reduce((s, l) => s + l.length, 0);
  }

  /* ---------------- 公平亂數 ---------------- */
  function randInt(n) {
    if (n <= 0) return 0;
    const max = Math.floor(0x100000000 / n) * n;
    const buf = new Uint32Array(1);
    let x;
    do { crypto.getRandomValues(buf); x = buf[0]; } while (x >= max);
    return x % n;
  }
  /** Fisher–Yates 洗牌：回傳完全打散後的新陣列 */
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = randInt(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  /** 顯示用排序：先依單位，再依員工代號（不影響抽獎用的亂數順序） */
  const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });
  function sortByUnitCode(arr) {
    return arr.slice().sort((a, b) => collator.compare(a.unit, b.unit) || collator.compare(a.code, b.code));
  }
  function pickRandom(arr, n) {
    const a = arr.slice();
    const k = Math.min(n, a.length);
    for (let i = 0; i < k; i++) {
      const j = i + randInt(a.length - i);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, k);
  }

  /* ---------------- 員工代號格式處理 ---------------- */
  // 第 1 位：A–Z；後面固定 4 位數字，抽獎拉霸一律顯示 5 字元。
  function codeChars(code) {
    const s = String(code || '').toUpperCase().trim();
    let letter = s.charAt(0);
    if (!/[A-Z]/.test(letter)) letter = 'A';
    const digits = s.slice(1).replace(/\D/g, '').padStart(4, '0').slice(-4);
    return [letter, ...digits.split('')];
  }
  const displayCode = (code) => codeChars(code).join('');

  /* ---------------- 拉霸滾輪 ---------------- */
  class Reel {
    constructor(symbols, isLetter) {
      this.symbols = symbols;
      this.cur = 0;
      this.anim = null;
      this.el = document.createElement('div');
      this.el.className = 'reel' + (isLetter ? ' letter' : '');
      this.strip = document.createElement('div');
      this.strip.className = 'strip';
      this.el.appendChild(this.strip);
      this.renderList([symbols[0]]);
    }
    renderList(list) {
      this.strip.innerHTML = list.map(s => `<div class="sym">${s}</div>`).join('');
    }
    set(symbol) {
      const i = this.symbols.indexOf(symbol);
      this.cur = i < 0 ? 0 : i;
      this.renderList([this.symbols[this.cur]]);
    }
    finishNow() { if (this.anim) this.anim.finish(); }
    /**
     * 先等速轉 rounds 圈，再減速停在 target
     */
    async spinTo(target, { rounds = 2, linearMs = 1400, decelMs = 1600 } = {}) {
      const N = this.symbols.length;
      const c = this.cur;
      let t = this.symbols.indexOf(target);
      if (t < 0) t = 0;
      const d = N + ((t - c + N) % N);           // 減速段：再走一圈多一點，停在目標
      const fast = rounds * N;                     // 等速段：rounds 圈
      const total = fast + d;
      const list = new Array(total + 1);
      for (let k = 0; k <= total; k++) list[k] = this.symbols[(c + k) % N];
      this.renderList(list);
      const h = this.el.clientHeight || 100;

      // 讓減速段起始速度與等速段相同，銜接自然
      const r = fast > 0 ? (fast * decelMs) / (linearMs * d) : 2;
      const x1 = 0.22, y1 = Math.min(x1 * r, 1);
      const decelEase = `cubic-bezier(${x1}, ${y1.toFixed(3)}, 0.3, 1)`;
      const dur = (fast > 0 ? linearMs : 0) + decelMs;
      const keyframes = fast > 0
        ? [
            { transform: 'translateY(0)', easing: 'linear' },
            { transform: `translateY(${-fast * h}px)`, offset: linearMs / dur, easing: decelEase },
            { transform: `translateY(${-total * h}px)` }
          ]
        : [
            { transform: 'translateY(0)', easing: 'cubic-bezier(.2,.7,.3,1)' },
            { transform: `translateY(${-total * h}px)` }
          ];

      this.el.classList.remove('landed');
      this.el.classList.add('blur');
      const blurOff = setTimeout(() => this.el.classList.remove('blur'), (fast > 0 ? linearMs : 0) + decelMs * 0.55);
      this.anim = this.strip.animate(keyframes, { duration: dur, fill: 'forwards' });
      try { await this.anim.finished; } catch (e) { /* canceled */ }
      clearTimeout(blurOff);
      this.anim.cancel();
      this.anim = null;
      this.cur = t;
      this.renderList([target]);
      this.el.classList.remove('blur');
      void this.el.offsetWidth;
      this.el.classList.add('landed');
    }
  }

  let reels = [];
  function buildReels(count = 5) {
    const wrap = $('#reels');
    wrap.innerHTML = '';
    const digitCount = Math.max(3, Number(count || 5) - 1);
    reels = [new Reel(LETTERS, true), ...Array.from({ length: digitCount }, () => new Reel(DIGITS, false))];
    reels.forEach(r => wrap.appendChild(r.el));
  }
  function ensureReels(count) {
    if (reels.length !== count) buildReels(count);
  }
  function setReels(code) {
    const chars = code ? codeChars(code) : ['A', '0', '0', '0', '0'];
    ensureReels(chars.length);
    reels.forEach((r, i) => r.set(chars[i]));
  }
  /** 分開抽：每個字元先轉兩輪，再由左而右依序減速停下 */
  function spinSeparate(code) {
    const chars = codeChars(code);
    ensureReels(chars.length);
    return Promise.all(reels.map((r, i) =>
      r.spinTo(chars[i], { rounds: 2, linearMs: 800, decelMs: 900 + i * 250 })));
  }
  /** 一次抽：拉霸快速轉動 */
  function spinQuick(code, first) {
    const chars = codeChars(code);
    ensureReels(chars.length);
    return Promise.all(reels.map((r, i) =>
      first
        ? r.spinTo(chars[i], { rounds: 1, linearMs: 900, decelMs: 900 + i * 180 })
        : r.spinTo(chars[i], { rounds: 0, decelMs: 520 + i * 70 })));
  }

  function requestedDrawCount(allowEmpty = false) {
    const el = $('#draw-count');
    const raw = String(el.value || '').trim();
    if (!raw) return allowEmpty ? null : 1;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return allowEmpty ? null : 1;
    return Math.max(1, Math.min(MAX_DRAW_PER_ROUND, n));
  }

  function shouldAnimateDraw() {
    return !!$('#draw-animate')?.checked;
  }

  function nextDrawablePrize() {
    const list = drawPrizes();
    return list.find(p => !isDone(p)) || list[0] || null;
  }
  function ensureCurrentPrize() {
    const p = currentPrize();
    if (!p || isDone(p)) {
      const next = nextDrawablePrize();
      currentPrizeId = next ? next.id : null;
      return next;
    }
    return p;
  }

  /* ---------------- 畫面切換 ---------------- */
  function showView(name) {
    if (busy) { toast('抽獎進行中，請稍候'); return; }
    ['draw', 'admin'].forEach(v => $('#view-' + v).classList.toggle('hidden', v !== name));
    $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.nav === name));
    if (name === 'draw') {
      const p = ensureCurrentPrize();
      currentPrizeId = p ? p.id : null;
      $('#draw-prize-name').textContent = drawTitleOf(p);
      const list = currentRoundWinners(currentPrizeId);
      setReels(list.length ? list[list.length - 1].code : null);
      if (list.length) showBanner(list[list.length - 1], false); else hideBanner();
      renderWinnerList();
      updateDrawUI();
    }
    if (name === 'admin') renderAdmin();
    window.scrollTo({ top: 0 });
  }

  /* ---------------- 抽獎畫面 ---------------- */
  function openDraw(id) {
    const p = prizeById(id);
    if (!p || isDone(p)) return;
    currentPrizeId = id;
    showView('draw');
    $('#draw-prize-name').textContent = drawTitleOf(p);
    const list = currentRoundWinners(id);
    setReels(list.length ? list[list.length - 1].code : null);
    if (list.length) showBanner(list[list.length - 1], false); else hideBanner();
    renderWinnerList(false);
    updateDrawUI();
  }
  function currentPrize() { return prizeById(currentPrizeId); }

  function updateDrawUI() {
    const p = ensureCurrentPrize();
    const hasPeople = state.people.length > 0;
    const countInput = $('#draw-count');
    const animateToggle = $('#draw-animate');
    const btnStep = $('#btn-draw-step');
    const btnAll = $('#btn-draw-all');
    if (!hasPeople || !p) {
      $('#draw-prize-name').textContent = !hasPeople ? '請先匯入抽獎人員名單' : '尚無可抽獎項';
      // $('#winner-count').textContent = '';
      shownWinners = [];
      winnerPage = 0;
      renderWinnerPage();
      countInput.disabled = true;
      animateToggle.disabled = true;
      btnStep.disabled = true;
      btnAll.disabled = true;
      if ($('#btn-back')) $('#btn-back').disabled = busy;
      $('#btn-export-prize').disabled = true;
      return;
    }
    const n = winnersOf(p.id).length;
    const remain = p.qty - n;
    updateWinnerCount();
    const canDraw = remain > 0;
    // 按過逐一抽出（allDrawLocked）或一次抽出（countLocked）後都鎖住抽出人數
    countInput.disabled = busy || !canDraw || countLocked || allDrawLocked;
    if (remain <= 0) {
      animateToggle.disabled = true;
      btnStep.disabled = true;
      btnAll.disabled = true;
    } else {
      const max = Math.min(remain, eligiblePeople().length, MAX_DRAW_PER_ROUND) + stepDrawn;
      countInput.max = String(Math.max(1, max));
      const current = requestedDrawCount(true);
      if (current !== null && current > max) countInput.value = String(max);
      animateToggle.disabled = busy;
      btnStep.disabled = busy || countLocked || (current !== null && stepDrawn >= Math.min(current, max));
      btnAll.disabled = busy || allDrawLocked || countLocked;
    }
    if ($('#btn-back')) $('#btn-back').disabled = busy;
    $('#btn-export-prize').disabled = busy || shownWinners.length === 0;
    updateWinnerPager();
  }

  function winnerLi(w, animate) {
    const li = document.createElement('li');
    if (animate) li.className = 'pop';
    li.innerHTML = `<span class="w-no">${w.order}</span>
      <span class="w-code">${esc(displayCode(w.code))}</span>
      <span class="w-name">${esc(w.name)}</span>
      <span class="w-unit">${esc(w.unit)}</span>`;
    return li;
  }
  const winnerPageCount = () => Math.max(1, Math.ceil(shownWinners.length / WINNERS_PER_PAGE));
  // 抽獎進度：本輪已揭曉人數 / 設定的抽出人數
  function updateDrawProgress() {
    const el = $('#draw-progress');
    const wanted = requestedDrawCount(true);
    const done = shownWinners.length;
    el.textContent = wanted === null
      ? (done ? `已抽出 ${done} 位` : '')
      : ` ${Math.min(done, wanted)} / ${wanted}`;
  }
  function renderWinnerPage(animateItem = null) {
    const ol = $('#winner-list');
    ol.innerHTML = '';
    winnerPage = Math.min(Math.max(0, winnerPage), winnerPageCount() - 1);
    const start = winnerPage * WINNERS_PER_PAGE;
    let animatedLi = null;
    shownWinners.slice(start, start + WINNERS_PER_PAGE).forEach(w => {
      const li = winnerLi(w, w === animateItem);
      if (w === animateItem) animatedLi = li;
      ol.appendChild(li);
    });
    updateWinnerPager();
    return animatedLi;
  }
  function updateWinnerPager() {
    updateDrawProgress();
    const pages = winnerPageCount();
    $('#winner-pager').classList.toggle('hidden', shownWinners.length <= WINNERS_PER_PAGE);
    $('#winner-page-info').textContent = `${winnerPage + 1} / ${pages}`;
    $('#btn-page-prev').disabled = busy || winnerPage <= 0;
    $('#btn-page-next').disabled = busy || winnerPage >= pages - 1;
  }
  function renderWinnerList() {
    shownWinners = currentRoundWinners(currentPrizeId);
    winnerPage = winnerPageCount() - 1;
    renderWinnerPage();
  }
  function appendWinner(w) {
    shownWinners.push(w);
    // 抽出新得獎者時跳到最後一頁
    winnerPage = winnerPageCount() - 1;
    const li = renderWinnerPage(w);
    pendingReveal = Math.max(0, pendingReveal - 1);
    updateWinnerCount();
  }
  // 暫停顯示得獎統計：前：畫面上的中獎人數；後：尚未中獎的人數（尚未揭曉者仍計入）
  function updateWinnerCount() {
    // const shown = $('#winner-list').children.length;
    // $('#winner-count').textContent = `${shown} / ${eligiblePeople().length + pendingReveal}`;
  }
  function showBanner(w, celebrate) {
    const b = $('#winner-banner');
    $('.wb-code', b).textContent = displayCode(w.code);
    $('.wb-name', b).textContent = w.name;
    $('.wb-unit', b).textContent = w.unit;
    b.classList.remove('show');
    void b.offsetWidth;
    b.classList.add('show');
    if (celebrate) confetti();
  }
  function hideBanner() { $('#winner-banner').classList.remove('show'); }

  function clearDrawCount() {
    $('#draw-count').value = '';
  }

  function clearDrawWinners() {
    const p = ensureCurrentPrize();
    if (busy) return;
    if (Object.values(state.winners).some(l => l.some(w => w.round === state.round))) {
      state.round++;
      save();
    }
    clearDrawCount();
    stepDrawn = 0;
    allDrawLocked = false;
    countLocked = false;
    shownWinners = [];
    winnerPage = 0;
    renderWinnerPage();
    hideBanner();
    setReels(null);
    updateDrawUI();
    toast('已清空畫面顯示與抽出人數');
  }

  function setBusy(v) {
    busy = v;
    $('.machine').classList.toggle('spinning', v);
    updateDrawUI();
  }

  function stamp() {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${z(d.getMonth() + 1)}/${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
  }

  async function doDraw(mode) {
    const p = ensureCurrentPrize();
    if (!p || busy || !state.people.length) return;
    if (mode === 'all' && allDrawLocked) return;
    if (countLocked) return;
    const wanted = requestedDrawCount(true);
    if (wanted === null) {
      toast('請先輸入抽出人數', true);
      $('#draw-count').focus();
      return;
    }
    if (mode === 'step' && stepDrawn >= wanted) {
      //toast(`已抽出設定的 ${wanted} 位，請按清除或調整抽出人數`);
      return;
    }
    const list = winnersOf(p.id);
    const remain = p.qty - list.length;
    if (remain <= 0) return;
    // 每次抽獎前再打散一次候選名單，然後隨機抽出
    const pool = shuffle(eligiblePeople());
    if (pool.length === 0) { toast('已沒有可抽獎的人員（所有人都已得獎）', true); return; }

    const count = Math.min(mode === 'step' ? 1 : wanted, remain, pool.length);
    const picked = pickRandom(pool, count);
    const time = stamp();
    const newWinners = picked.map((person, i) => ({
      order: list.length + i + 1, code: person.code, name: person.name, unit: person.unit, time, round: state.round
    }));
    // 先寫入紀錄，避免重新整理頁面造成重抽
    state.winners[p.id] = list.concat(newWinners);
    save();
    pendingReveal = newWinners.length;
    stepDrawn = mode === 'step' ? stepDrawn + newWinners.length : 0;
    if (mode === 'step') allDrawLocked = true;
    else countLocked = true;

    setBusy(true);
    hideBanner();
    $('.machine').scrollIntoView({ block: 'center', behavior: 'smooth' });
    try {
      if (mode === 'all' && !shouldAnimateDraw()) {
        newWinners.forEach((winner) => appendWinner(winner));
        const last = newWinners[newWinners.length - 1];
        setReels(last.code);
        showBanner(last, true);
      } else if (mode === 'step') {
        for (let i = 0; i < newWinners.length; i++) {
          await spinSeparate(newWinners[i].code);
          showBanner(newWinners[i], i === newWinners.length - 1);
          appendWinner(newWinners[i]);
          if (i < newWinners.length - 1) await sleep(280);
        }
      } else {
        for (let i = 0; i < newWinners.length; i++) {
          await spinQuick(newWinners[i].code, i === 0);
          showBanner(newWinners[i], i === newWinners.length - 1);
          appendWinner(newWinners[i]);
          if (i < newWinners.length - 1) await sleep(280);
        }
      }
    } finally {
      pendingReveal = 0;
      setBusy(false);
    }
    // 逐一抽出要等本輪抽滿設定人數才算抽完
    if (mode !== 'step' || stepDrawn >= wanted || picked.length < count) {
      if (shownWinners.length > WINNERS_PER_PAGE) {
        winnerPage = 0;
        renderWinnerPage();
      }
      setTimeout(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }), 800);
    }
    if (picked.length < count) {
      toast(`可抽人數不足，本次僅抽出 ${picked.length} 位`, true);
    } else if (mode === 'step' && stepDrawn >= wanted) {
      toast(`已抽出設定的 ${wanted} 位`);
    }
    if (isDone(p)) {
      toast(`「${p.name}」已全部抽完，可匯出得獎名單`);
      const next = drawPrizes().find(x => !isDone(x));
      if (next && next.id !== p.id) openDraw(next.id);
    }
  }

  /* ---------------- 匯入 ---------------- */
  function findCol(header, keys, fallback) {
    const h = header.map(x => String(x || '').replace(/\s/g, ''));
    for (const k of keys) {
      const i = h.findIndex(x => x.includes(k));
      if (i >= 0) return i;
    }
    return fallback;
  }
  const cell = (row, i) => String(row[i] ?? '').trim();
  async function importPeople(file) {
    const st = $('#status-people');
    try {
      const rows = await XLSXLite.readFirstSheet(await file.arrayBuffer());
      if (rows.length < 2) throw new Error('檔案中沒有資料');
      const head = rows[0];
      const ci = findCol(head, ['員工代號', '代號', '工號', '編號'], 0);
      const ni = findCol(head, ['姓名', '名字'], 1);
      const ui = findCol(head, ['單位', '部門'], 2);
      const seen = new Set();
      let dup = 0;
      const people = [];
      rows.slice(1).forEach(r => {
        const code = cell(r, ci).toUpperCase();
        if (!code) return;
        if (seen.has(code)) { dup++; return; }
        seen.add(code);
        people.push({ code, name: cell(r, ni), unit: cell(r, ui) });
      });
      if (!people.length) throw new Error('找不到任何員工資料');
      if (totalWinners() > 0 && !confirm('重新匯入人員名單將清除目前所有得獎紀錄，確定要繼續嗎？')) { st.textContent = ''; return; }
      // 匯入後先打散人員順序，避免同單位的人員集中排列
      state.people = shuffle(people);
      state.winners = {};
      state.round = 1;
      save();
      st.className = 'status';
      st.textContent = `✓ 已匯入 ${people.length} 位人員，並已亂數打散排序` + (dup ? `（略過重複代號 ${dup} 筆）` : '') + `｜${file.name}`;
      renderAdmin();
      showView('draw');
    } catch (e) {
      st.className = 'status err';
      st.textContent = '匯入失敗：' + e.message;
    }
  }

  function bindDrop(labelSel, inputSel, handler) {
    const label = $(labelSel), input = $(inputSel);
    input.addEventListener('change', () => { if (input.files[0]) handler(input.files[0]); input.value = ''; });
    ['dragenter', 'dragover'].forEach(ev => label.addEventListener(ev, e => { e.preventDefault(); label.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => label.addEventListener(ev, e => { e.preventDefault(); label.classList.remove('over'); }));
    label.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) handler(f); });
  }

  /* ---------------- 匯出 ---------------- */
  const HEAD = ['獎品名稱', '輪次', '序號', '員工代號', '姓名', '單位', '抽出時間'];
  const roundText = (w) => (w.round ? `第 ${w.round} 輪` : '');
  const winnerRow = (p, w) => [p.name, roundText(w), w.order, w.code, w.name, w.unit, w.time || ''];
  const winnerRows = (p) => winnersOf(p.id).map(w => winnerRow(p, w));
  const safeFile = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_').trim();
  function dateTag() {
    const d = new Date(), z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
  }

  function exportPrize(id) {
    const p = prizeById(id);
    if (!p) return;
    const rows = winnerRows(p);
    if (!rows.length) { toast('此獎項尚無得獎者', true); return; }
    const blob = XLSXLite.write([{ name: p.name, rows: [HEAD, ...rows] }]);
    XLSXLite.download(blob, `得獎名單_${safeFile(p.name)}_${dateTag()}.xlsx`);
    toast('已匯出「' + p.name + '」得獎名單');
  }
  function exportShownWinners() {
    const p = currentPrize();
    if (!p) return;
    if (!shownWinners.length) { toast('目前畫面上沒有中獎人員', true); return; }
    const rows = shownWinners.map(w => winnerRow(p, w));
    const blob = XLSXLite.write([{ name: p.name, rows: [HEAD, ...rows] }]);
    XLSXLite.download(blob, `得獎名單_${safeFile(p.name)}_${dateTag()}.xlsx`);
    toast(`已匯出目前的 ${rows.length} 位中獎人員`);
  }
  function exportAll() {
    const withWinners = drawPrizes().filter(p => winnersOf(p.id).length);
    if (!withWinners.length) { toast('目前尚無任何得獎紀錄', true); return; }
    const all = withWinners.flatMap(winnerRows);
    const sheets = [{ name: '得獎總表', rows: [HEAD, ...all] }]
      .concat(withWinners.map(p => ({ name: p.name, rows: [HEAD, ...winnerRows(p)] })));
    XLSXLite.download(XLSXLite.write(sheets), `全部得獎名單_${dateTag()}.xlsx`);
    toast(`已匯出 ${all.length} 筆得獎紀錄`);
  }
  function exportRemaining() {
    const list = sortByUnitCode(eligiblePeople());
    if (!state.people.length) { toast('尚未匯入人員名單', true); return; }
    const rows = [['員工代號', '姓名', '單位'], ...list.map(p => [p.code, p.name, p.unit])];
    XLSXLite.download(XLSXLite.write([{ name: '未得獎人員', rows }]), `未得獎人員名單_${dateTag()}.xlsx`);
    toast(`已匯出 ${list.length} 位未得獎人員`);
  }

  /* ---------------- 後臺表格 ---------------- */
  function renderAdmin() {
    // 已匯入資料時隱藏對應的拖放區，改顯示「重新匯入」按鈕
    $('#drop-people').classList.toggle('hidden', state.people.length > 0);
    $('#btn-reimport-people').classList.toggle('hidden', !state.people.length);
    renderPeopleTable();
  }
  function renderPeopleTable() {
    const q = $('#people-search').value.trim().toLowerCase();
    const wonBy = {};
    drawPrizes().forEach(p => winnersOf(p.id).forEach(w => { wonBy[w.code] = roundText(w) || '已得獎'; }));
    // 匯入時已亂數打散，直接沿用該順序
    const list = state.people.filter(p => !q || [p.code, p.name, p.unit].some(v => String(v).toLowerCase().includes(q)));
    $('#admin-people-count').textContent = state.people.length ? `${state.people.length} 人（已得獎 ${Object.keys(wonBy).length}）` : '';
    $('#tbl-people tbody').innerHTML = list.length ? list.map((p, i) => `<tr>
        <td class="num">${i + 1}</td><td class="num">${esc(p.code)}</td><td>${esc(p.name)}</td><td>${esc(p.unit)}</td>
        <td>${wonBy[p.code] ? `<span class="ok">${esc(wonBy[p.code])}</span>` : ''}</td></tr>`).join('')
      : `<tr class="empty-row"><td colspan="5">${state.people.length ? '查無符合的人員' : '尚未匯入人員名單'}</td></tr>`;
  }

  /* ---------------- Toast ---------------- */
  let toastTimer;
  function toast(msg, err) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('err', !!err);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  /* ---------------- 彩帶 ---------------- */
  function confetti() {
    const cv = $('#confetti');
    const ctx = cv.getContext('2d');
    const W = cv.width = innerWidth * devicePixelRatio;
    const H = cv.height = innerHeight * devicePixelRatio;
    const colors = ['#e8b23a', '#f6d27a', '#d63a44', '#ff8a5c', '#4aa3df', '#5cbf7f'];
    const parts = Array.from({ length: 160 }, () => ({
      x: W / 2 + (Math.random() - .5) * W * .3, y: H * .35,
      vx: (Math.random() - .5) * 26 * devicePixelRatio, vy: (-Math.random() * 22 - 6) * devicePixelRatio,
      s: (6 + Math.random() * 8) * devicePixelRatio, r: Math.random() * 6, vr: (Math.random() - .5) * .4,
      c: colors[(Math.random() * colors.length) | 0]
    }));
    const start = performance.now();
    (function frame(now) {
      const t = now - start;
      ctx.clearRect(0, 0, W, H);
      parts.forEach(p => {
        p.vy += .6 * devicePixelRatio; p.vx *= .99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r);
        ctx.globalAlpha = Math.max(0, 1 - t / 2600);
        ctx.fillStyle = p.c; ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); ctx.restore();
      });
      if (t < 2600) requestAnimationFrame(frame); else ctx.clearRect(0, 0, W, H);
    })(start);
  }

  /* ---------------- 事件 ---------------- */
  function bind() {
    document.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-nav]');
      if (nav) { showView(nav.dataset.nav); return; }
      const ex = e.target.closest('[data-export]');
      if (ex) { exportPrize(ex.dataset.export); return; }
      const rs = e.target.closest('[data-reset]');
      if (rs) {
        const p = prizeById(rs.dataset.reset);
        if (p && confirm(`確定要清除「${p.name}」的得獎紀錄嗎？這些人員將可重新參加抽獎。`)) {
          delete state.winners[p.id]; save(); renderAdmin(); toast('已重置「' + p.name + '」');
        }
      }
    });
    $('#btn-back')?.addEventListener('click', () => showView('admin'));
    $('#btn-draw-step').addEventListener('click', () => doDraw('step'));
    $('#btn-draw-all').addEventListener('click', () => doDraw('all'));
    $('#btn-clear-draw').addEventListener('click', clearDrawWinners);
    $('#btn-page-prev').addEventListener('click', () => { winnerPage--; renderWinnerPage(); });
    $('#btn-page-next').addEventListener('click', () => { winnerPage++; renderWinnerPage(); });
    $('#btn-export-prize').addEventListener('click', exportShownWinners);
    $('#btn-export-all').addEventListener('click', exportAll);
    $('#btn-export-remaining').addEventListener('click', exportRemaining);
    $('#btn-reset-winners').addEventListener('click', () => {
      if (!totalWinners()) { toast('目前沒有得獎紀錄'); return; }
      if (confirm('確定要清除所有得獎紀錄嗎？此動作無法復原，建議先匯出得獎名單。')) {
        state.winners = {}; state.round = 1; save(); renderAdmin(); toast('已清除所有得獎紀錄');
      }
    });
    $('#btn-clear-all').addEventListener('click', () => {
      if (confirm('確定要清除全部資料（人員、得獎紀錄）嗎？')) {
        state = { people: [], prizes: [], winners: {}, round: 1 }; save(); renderAdmin();
        $('#status-people').textContent = '';
        showView('admin');
        toast('已清除全部資料');
      }
    });
    $('#people-search').addEventListener('input', renderPeopleTable);
    $('#draw-count').addEventListener('input', () => {
      const clean = requestedDrawCount(true);
      if (clean !== null && $('#draw-count').value !== String(clean)) $('#draw-count').value = String(clean);
      stepDrawn = 0;
      updateDrawUI();
    });
    bindDrop('#drop-people', '#file-people', importPeople);
    $('#btn-reimport-people').addEventListener('click', () => $('#file-people').click());
    document.addEventListener('keydown', (e) => {
      // 抽獎畫面可按空白鍵或 Enter 抽獎
      if ((e.code === 'Space' || e.key === 'Enter') && !$('#view-draw').classList.contains('hidden')
          && !busy && !$('#btn-draw-step').disabled && !e.target.closest('input, textarea')) {
        e.preventDefault(); doDraw('step');
      }
    });
    window.addEventListener('beforeunload', (e) => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
  }

  /* ---------------- 啟動 ---------------- */
  load();
  buildReels();
  bind();
  showView(state.people.length ? 'draw' : 'admin');
})();
