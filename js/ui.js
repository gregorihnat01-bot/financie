/**
 * ui.js — reaktívne vykresľovanie, gestá, sheety, import a deep linky.
 *
 * Tok dát je jednosmerný:  akcia → store (uloží) → subscribe → render()
 * UI nikdy nedrží vlastnú kópiu transakcií, preto nemôže "zostať visieť" stará položka v inboxe.
 */

import { store, CATEGORIES, CAT, WALLETS, monthStats, monthInsights, accountsSummary, ACCOUNT_KINDS, shiftMonth, merchantKey, todayISO } from './store.js';
import { parseFile, parseText, extractTransactions } from './parser.js';
import { periodRange, shiftPeriod, collect, buildCsv, buildXlsx, deliver, fileName } from './export.js';

/* =========================================================================
 *  Helpers
 * ========================================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);

const money = new Intl.NumberFormat('sk-SK', { style: 'currency', currency: 'EUR' });
const moneyShort = new Intl.NumberFormat('sk-SK', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const fmt = n => money.format(Math.abs(n));
const fmtSigned = n => (n > 0 ? '+' : n < 0 ? '−' : '') + money.format(Math.abs(n));
const fmtShort = n => (n < 0 ? '−' : '') + moneyShort.format(Math.abs(n));

const dayFmt = new Intl.DateTimeFormat('sk-SK', { day: 'numeric', month: 'short' });
const dayLongFmt = new Intl.DateTimeFormat('sk-SK', { weekday: 'long', day: 'numeric', month: 'long' });
const monthFmt = new Intl.DateTimeFormat('sk-SK', { month: 'long', year: 'numeric' });
const monthShortFmt = new Intl.DateTimeFormat('sk-SK', { month: 'short' });

const isoToDate = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
function fmtDay(iso, long = false) {
  const today = todayISO();
  const y = new Date(); y.setDate(y.getDate() - 1);
  const yesterday = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`;
  if (iso === today) return 'Dnes';
  if (iso === yesterday) return 'Včera';
  return (long ? dayLongFmt : dayFmt).format(isoToDate(iso));
}
const monthLabel = m => monthFmt.format(isoToDate(m + '-01'));

const SOURCE_LABEL = { eml: 'E-mail', pdf: 'PDF výpis', text: 'Text', clipboard: 'Schránka', shortcut: 'Skratka', manual: 'Ručne', link: 'Odkaz', demo: 'Ukážka', gmail: 'Gmail', excel: 'Excel', vypis: 'Výpis' };
const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;

/* =========================================================================
 *  UI stav (iba prezentačný — žiadne dáta)
 * ========================================================================= */
const ui = {
  tab: 'inbox',
  month: todayISO().slice(0, 7),
  txFilter: 'all',
  txQuery: '',
  txLimit: 150,
  focusId: null,
};

const APP_VERSION = '22';

const TITLES = { inbox: 'Schváliť', overview: 'Prehľad', tx: 'Transakcie' };

/* =========================================================================
 *  Render
 * ========================================================================= */
function render() {
  renderBadge();
  if (ui.tab === 'inbox') renderInbox();
  else if (ui.tab === 'overview') renderOverview();
  else renderTxList();
}

function renderBadge() {
  const n = store.pending().length;
  const b = $('#inbox-badge');
  b.hidden = n === 0;
  b.textContent = n > 99 ? '99+' : n;
}

function setTab(tab) {
  if (!TITLES[tab]) return;
  ui.tab = tab;
  $('#title').textContent = TITLES[tab];
  for (const btn of $$('.tab')) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active);
  }
  for (const v of ['inbox', 'overview', 'tx']) $(`#view-${v === 'tx' ? 'tx' : v}`).hidden = v !== tab;
  window.scrollTo({ top: 0 });
  render();
}

/* ---------- 1) INBOX ---------- */
function orderedPending() {
  const list = store.pending();
  if (ui.focusId) {
    const i = list.findIndex(t => t.id === ui.focusId);
    if (i > 0) list.unshift(...list.splice(i, 1));
    else if (i < 0) ui.focusId = null;
  }
  return list;
}

function renderInbox() {
  const view = $('#view-inbox');
  const list = orderedPending();

  if (!list.length) {
    view.innerHTML = `
      <div class="all-clear">
        <span class="all-clear__check">✓</span>
        <span><b>Všetko schválené</b><span class="muted"> · ${esc(gmailConnected() ? gmailLastText() : 'žiadne platby nečakajú')}</span></span>
      </div>
      ${quickActionsHTML()}
      ${dashboardHTML()}
      ${recentApprovedHTML()}
      ${gmailConnected() ? `<p class="muted small" style="text-align:center;margin-top:18px">v${APP_VERSION}</p>` : ''}`;
    return;
  }

  const top = list[0];
  const s = store.suggest(top);
  const known = list.filter(t => store.suggest(t).source === 'rule');

  view.innerHTML = `
    <div class="inbox-head">
      <div class="inbox-head__count"><b>${list.length}</b> ${list.length === 1 ? 'čaká' : 'čakajú'} na schválenie</div>
      ${known.length > 1 ? `<button class="btn btn--sm" data-action="bulk">Schváliť známe (${known.length})</button>`
        : gmailConnected()
          ? `<button class="btn btn--sm" data-action="gmail-sync">↻ Gmail</button>`
          : `<button class="btn btn--sm" data-action="paste">📋 Vložiť</button>`}
    </div>
    <div class="stack">
      ${list.length > 2 ? '<div class="stack__ghost stack__ghost--2"></div>' : ''}
      ${list.length > 1 ? '<div class="stack__ghost stack__ghost--1"></div>' : ''}
      ${cardHTML(top, s)}
    </div>
    ${list.length > 1 ? `
      <div class="queue">
        <div class="section-title">V poradí</div>
        <div class="glass list">
          ${list.slice(1, 8).map(t => {
            const sg = store.suggest(t);
            return `<button class="list-row" data-action="focus" data-id="${esc(t.id)}">
              <span class="list-row__icon" style="--c:${CAT[sg.category].color}">${CAT[sg.category].icon}</span>
              <span class="list-row__main">
                <span class="list-row__title">${esc(t.merchant)}</span>
                <span class="list-row__sub">${fmtDay(t.date)} · návrh: ${CAT[sg.category].short}${sg.source === 'rule' ? ' ✓' : ''}</span>
              </span>
              <span class="list-row__end ${t.amount > 0 ? 'pos' : ''}">${fmtSigned(t.amount)}</span>
            </button>`;
          }).join('')}
          ${list.length > 8 ? `<div class="list-row muted small">+ ďalších ${list.length - 8}</div>` : ''}
        </div>
      </div>` : ''}
    <div class="section-title">Tento mesiac</div>
    ${quickActionsHTML()}
    ${dashboardHTML()}`;

  bindSwipe($('.card', view));
}

/* ---------- Rýchle akcie ---------- */
function quickActionsHTML() {
  const gmail = gmailConnected();
  const qa = (action, icon, label, extra = '') => `
    <button class="qa" data-action="${action}" ${extra}>
      <span class="qa__icon" aria-hidden="true">${icon}</span><span class="qa__label">${label}</span>
    </button>`;
  return `<div class="quick-actions">
    ${qa('quick-add', '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>', 'Pridať')}
    ${gmail ? qa('gmail-sync', '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>', 'Gmail')
            : qa('gmail-setup', '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>', 'Gmail')}
    ${qa('paste', '<svg viewBox="0 0 24 24"><rect x="8" y="3" width="8" height="4" rx="1"/><path d="M16 5h2a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2"/></svg>', 'Vložiť')}
    ${qa('quick-export', '<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>', 'Export')}
  </div>`;
}

/* ---------- Mini-dashboard ---------- */
const MONTHS_SK = ['január', 'február', 'marec', 'apríl', 'máj', 'jún', 'júl', 'august', 'september', 'október', 'november', 'december'];
const MONTHS_LOC = ['januári', 'februári', 'marci', 'apríli', 'máji', 'júni', 'júli', 'auguste', 'septembri', 'októbri', 'novembri', 'decembri'];

function dashboardHTML() {
  const ins = monthInsights();
  const monthIdx = Number(ins.month.slice(5, 7)) - 1;
  const budget = Number(store.state.settings.budget) || 0;
  const spent = ins.expenses;

  // Rozpočet: plnenie + tempo (kde by si mal byť pri rovnomernom míňaní)
  let budgetHTML;
  if (budget > 0) {
    const pct = Math.min(100, (spent / budget) * 100);
    const pace = Math.min(100, (ins.dayNow / ins.daysInMonth) * 100);
    const left = budget - spent;
    const state = spent > budget ? 'over' : pct > pace + 8 ? 'warn' : 'ok';
    const hint = left >= 0
      ? `Zostáva <b class="num">${fmt(left)}</b> · ${ins.daysLeft > 0 ? `${fmt(left / ins.daysLeft)}/deň na ${plural(ins.daysLeft, 'deň', 'dni', 'dní')}` : 'koniec mesiaca'}`
      : `Rozpočet prekročený o <b class="num">${fmt(-left)}</b>`;
    budgetHTML = `
      <button class="dash-budget dash-budget--${state}" data-action="budget" aria-label="Upraviť mesačný rozpočet">
        <span class="dash-budget__row"><span class="muted">Rozpočet</span><span><b class="num">${fmtShort(spent)}</b> <span class="muted">z ${fmtShort(budget)}</span></span></span>
        <span class="meter" role="img" aria-label="Minuté ${Math.round(pct)} % rozpočtu">
          <i style="width:${pct}%"></i><span class="meter__pace" style="left:${pace}%" title="Kde by si mal byť dnes"></span>
        </span>
        <span class="dash-budget__hint">${hint}</span>
      </button>`;
  } else {
    budgetHTML = `
      <button class="dash-budget dash-budget--empty" data-action="budget">
        <span>🎯 <b>Nastaviť mesačný rozpočet</b></span>
        <span class="muted small">${ins.suggestedBudget ? `Návrh podľa posledných mesiacov: ${fmtShort(ins.suggestedBudget)}` : 'Uvidíš, koľko ti ešte zostáva na každý deň'}</span>
      </button>`;
  }

  // Rozdelenie výdavkov (top kategórie)
  const spend = CATEGORIES.filter(c => c.kind === 'variable' || c.kind === 'fixed')
    .map(c => ({ c, v: ins.byCat[c.id] })).filter(x => x.v > 0).sort((a, b) => b.v - a.v);
  const catsHTML = spend.length ? `
    <div class="stackbar dash-stack" role="img" aria-label="Rozdelenie výdavkov">
      ${spend.map(x => `<span class="stackbar__seg" style="--c:${x.c.color};flex:${x.v}"></span>`).join('')}
    </div>
    <div class="dash-legend">
      ${spend.slice(0, 4).map(x => `<span><i class="swatch" style="--c:${x.c.color}"></i>${esc(x.c.short)} <b class="num">${fmtShort(x.v)}</b></span>`).join('')}
    </div>` : '';

  // Fun facts
  const facts = [];
  if (ins.dayNow && ins.variableNow > 0) facts.push(['⌀', fmt(ins.avgDaily), 'denne na bežné veci']);
  if (ins.isCurrent) facts.push(['🌿', plural(ins.noSpendDays, 'deň', 'dni', 'dní'), `bez nákupov a zábavy z ${ins.dayNow}`]);
  if (ins.prevVariable) {
    const diff = (ins.variableNow - ins.prevVariable) / ins.prevVariable * 100;
    facts.push([diff <= 0 ? '📉' : '📈', `${diff > 0 ? '+' : '−'}${Math.abs(Math.round(diff))} %`, `oproti ${MONTHS_LOC[(monthIdx + 11) % 12]} k ${ins.dayNow}. dňu`]);
  }
  if (ins.biggest) facts.push(['🏆', fmt(-ins.biggest.amount), `najväčší: ${ins.biggest.merchant}`]);

  const cf = ins.balance;
  return `
    <section class="glass dash" aria-label="Rýchly prehľad mesiaca">
      <button class="dash-hero" data-action="goto-overview">
        <span class="dash-hero__top">
          <span class="muted">${MONTHS_SK[monthIdx][0].toUpperCase() + MONTHS_SK[monthIdx].slice(1)} · cash-flow</span>
          ${ins.isCurrent ? `<span class="dash-today">Dnes ${ins.todaySpent ? `−${fmt(ins.todaySpent)}` : '0 €'}</span>` : ''}
        </span>
        <span class="dash-hero__value num ${cf >= 0 ? 'pos' : ''}">${fmtSigned(cf)}</span>
        <span class="dash-hero__sub">
          <span>Príjmy <b class="num pos">${fmtShort(ins.income)}</b></span>
          <span>Výdavky <b class="num">${fmtShort(spent)}</b></span>
          ${ins.invest ? `<span>Investované <b class="num">${fmtShort(ins.invest)}</b></span>` : ''}
        </span>
      </button>
      ${budgetHTML}
      ${accountsHTML()}
      ${catsHTML}
    </section>
    ${facts.length ? `<div class="facts">${facts.slice(0, 4).map(([icon, value, label]) => `
      <div class="glass fact"><span class="fact__icon" aria-hidden="true">${icon}</span><span class="fact__value num">${esc(value)}</span><span class="fact__label">${esc(label)}</span></div>`).join('')}</div>` : ''}`;
}

/* ---------- Stav účtov: hlavný účet, sporenie, hotovosť ---------- */
function accountsHTML() {
  const a = accountsSummary(ACCOUNT_IDS);
  if (!a) {
    return `
      <button class="dash-budget dash-budget--empty" data-action="accounts">
        <span>🏦 <b>Zadať zostatky</b></span>
        <span class="muted small">Hlavný účet, sporenie a hotovosť — appka ich potom sama prepočítava</span>
      </button>`;
  }
  const w = a.wallets;
  const days = Math.floor((Date.now() - a.updatedAt) / 86400000);
  const tile = (wal, label) => wal
    ? `<span class="acc-tile"><span class="muted">${wal.icon} ${label}${wal.delta ? ' ≈' : ''}</span><b class="num ${wal.balance < 0 ? 'neg-red' : ''}">${fmtShort(wal.balance)}</b></span>`
    : `<span class="acc-tile acc-tile--empty"><span class="muted">${label}</span><b class="muted small">＋ zadať</b></span>`;
  const moved = Object.values(w).filter(x => x.delta).map(x => `${x.icon} ${fmtSigned(x.delta)}`).join(' · ');
  return `
    <button class="dash-budget dash-accounts" data-action="accounts" aria-label="Upraviť zostatky účtov a hotovosti">
      <span class="acc-grid acc-grid--3">
        ${tile(w.main, 'Účet')}
        ${tile(w.savings, 'Sporenie')}
        ${tile(w.cash, 'Hotovosť')}
      </span>
      <span class="dash-budget__row small"><span class="muted">Spolu</span><b class="num">${fmt(a.total)}</b></span>
      <span class="dash-budget__hint">${days > 30 ? '⚠️ ' : ''}Zadané ${days === 0 ? 'dnes' : days === 1 ? 'včera' : `pred ${plural(days, 'dňom', 'dňami', 'dňami')}`}${moved ? ` · odvtedy ${moved}` : ''}</span>
    </button>`;
}

// Zadávané zostatky (sekundárny + sporiaci sa zobrazujú spolu ako Sporenie)
const DEFAULT_ACCOUNTS = [
  { id: 'main', name: 'Hlavný účet', kind: 'main' },
  { id: 'sec', name: 'Sekundárny účet', kind: 'savings' },
  { id: 'sav', name: 'Sporiaci účet', kind: 'savings' },
  { id: 'cash', name: 'Hotovosť', kind: 'cash' },
];
const ACCOUNT_IDS = DEFAULT_ACCOUNTS.map(a => a.id);
const parseMoney = v => { const r = String(v ?? '').replace(/\s|€/g, '').replace(',', '.').replace('−', '-'); return r === '' ? null : parseFloat(r); };
const r2 = n => Math.round(n * 100) / 100;

function openAccountsSheet() {
  const saved = (Array.isArray(store.state.settings.accounts) ? store.state.settings.accounts : []).filter(x => ACCOUNT_IDS.includes(x.id));
  const byId = Object.fromEntries(saved.map(x => [x.id, x]));
  const a = accountsSummary(ACCOUNT_IDS);
  const w = a?.wallets || {};
  // Polia sa predvyplnia AKTUÁLNYM stavom (posledný zadaný + pohyby od vtedy)
  const prefill = {
    main: w.main ? w.main.balance : null,
    sec: byId.sec ? Number(byId.sec.balance) : null,
    sav: byId.sav ? r2(Number(byId.sav.balance) + (w.savings?.delta || 0)) : (w.savings?.delta ? w.savings.delta : null),
    cash: w.cash ? w.cash.balance : null,
  };
  const val = n => (n == null ? '' : String(n).replace('.', ','));
  openSheet({
    title: 'Stav účtov',
    html: `
      <p class="muted small" style="margin:0 4px 12px">Polia ukazujú, koľko by si mal mať podľa appky. Ak sa to s bankou alebo peňaženkou nezhoduje, prepíš sumu.</p>
      <form id="acc-form" autocomplete="off">
        <label class="field"><span class="field__label">🏦 Hlavný účet</span><input class="input num" name="main" inputmode="decimal" placeholder="0,00" value="${val(prefill.main)}"></label>
        <div class="field__label" style="margin-top:4px">🐷 Sporenie (zobrazí sa spolu)</div>
        <div class="row">
          <label class="field"><span class="field__label">Sekundárny účet</span><input class="input num" name="sec" inputmode="decimal" placeholder="0,00" value="${val(prefill.sec)}"></label>
          <label class="field"><span class="field__label">Sporiaci účet</span><input class="input num" name="sav" inputmode="decimal" placeholder="0,00" value="${val(prefill.sav)}"></label>
        </div>
        <label class="field"><span class="field__label">💵 Hotovosť — koľko máš teraz v peňaženke</span><input class="input num" name="cash" inputmode="decimal" placeholder="0,00" value="${val(prefill.cash)}"></label>
        <button class="btn btn--primary btn--block" type="submit" style="margin-top:6px">Uložiť</button>
        ${saved.length ? '<button class="btn btn--danger btn--block" type="button" id="acc-clear" style="margin-top:10px">Odstrániť všetky zostatky</button>' : ''}
      </form>`,
    onMount(sheet, close) {
      $('#acc-form', sheet).addEventListener('submit', e => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const v = {};
        for (const id of ACCOUNT_IDS) {
          v[id] = parseMoney(fd.get(id));
          if (v[id] != null && !Number.isFinite(v[id])) { toast('Skontroluj zadané sumy'); return; }
        }
        const now = Date.now();
        const changed = id => v[id] != null && (prefill[id] == null || Math.abs(v[id] - prefill[id]) >= 0.005);
        const entry = (id, balance) => ({ id, name: DEFAULT_ACCOUNTS.find(d => d.id === id).name, kind: DEFAULT_ACCOUNTS.find(d => d.id === id).kind, balance: r2(balance), at: now });
        const next = [];
        // Hlavný účet: nezmenený ostáva (pokračuje dopočítavanie), zmenený = nový stav
        if (v.main != null) next.push(changed('main') ? entry('main', v.main) : byId.main);
        // Sporenie: ak sa zmenilo jedno z polí, uložia sa oba aktuálne
        if (changed('sec') || changed('sav') || (!byId.sec && !byId.sav)) {
          if (v.sec != null) next.push(entry('sec', v.sec));
          if (v.sav != null) next.push(entry('sav', v.sav));
        } else {
          if (byId.sec && v.sec != null) next.push(byId.sec);
          if (byId.sav && v.sav != null) next.push(byId.sav);
        }
        // Hotovosť: prvé zadanie = stav; neskoršia zmena = prepočítanie peňaženky (rozdiel)
        const cashDiff = w.cash && v.cash != null && changed('cash') ? r2(v.cash - w.cash.balance) : 0;
        if (v.cash != null) next.push(w.cash && !cashDiff ? byId.cash : (!w.cash ? entry('cash', v.cash) : byId.cash));
        const others = (store.state.settings.accounts || []).filter(x => !ACCOUNT_IDS.includes(x.id));
        store.setSetting('accounts', [...others, ...next.filter(Boolean)]);
        haptic('success');
        close();
        if (cashDiff) { setTimeout(() => openCashReconcile(w.cash.balance, v.cash), 450); return; }
        const s = accountsSummary(ACCOUNT_IDS);
        toast(s ? `🏦 Uložené · spolu ${fmt(s.total)}` : 'Zostatky odstránené');
      });
      $('#acc-clear', sheet)?.addEventListener('click', () => {
        store.setSetting('accounts', (store.state.settings.accounts || []).filter(x => !ACCOUNT_IDS.includes(x.id)));
        close(); toast('Zostatky odstránené');
      });
    },
  });
}

/** Prepočítanie peňaženky: napočítaná hotovosť sa nezhoduje s appkou. */
function openCashReconcile(expected, counted) {
  const diff = r2(counted - expected);
  openSheet({
    title: 'Prepočítanie hotovosti',
    html: `
      <div class="glass guide">
        <div style="display:flex;justify-content:space-between"><span class="muted">Podľa appky</span><b class="num">${fmt(expected)}</b></div>
        <div style="display:flex;justify-content:space-between;margin-top:4px"><span class="muted">Napočítané</span><b class="num">${fmt(counted)}</b></div>
        <div style="display:flex;justify-content:space-between;margin-top:8px;padding-top:8px;border-top:1px solid var(--hairline)"><span>Rozdiel</span><b class="num ${diff > 0 ? 'pos' : ''}">${fmtSigned(diff)}</b></div>
      </div>
      <p class="muted small" style="margin:12px 4px">${diff < 0 ? 'Pravdepodobne si niečo zaplatil v hotovosti a nezapísal to.' : 'Máš viac, než appka čakala — napr. ti niekto dal hotovosť.'}</p>
      <button class="btn btn--primary btn--block" id="rec-tx">${diff < 0 ? `Zapísať ${fmt(-diff)} ako výdavok v hotovosti` : `Zapísať ${fmt(diff)} ako príjem v hotovosti`}</button>
      <p class="muted small" style="margin:6px 4px 12px">Platba pôjde do inboxu — zvolíš kategóriu a schváliš.</p>
      <button class="btn btn--block" id="rec-fix">Len opraviť stav na ${fmt(counted)}</button>`,
    onMount(sheet, close) {
      $('#rec-tx', sheet).addEventListener('click', () => {
        store.addTransactions([{
          amount: diff, account: 'cash', date: todayISO(), source: 'manual',
          merchant: diff < 0 ? 'Nezapísané výdavky v hotovosti' : 'Nezapísaný príjem v hotovosti',
          note: 'Rozdiel pri prepočítaní peňaženky',
        }], { dedupe: false });
        close();
        setTab('inbox');
        toast('💵 Rozdiel je v inboxe — zvoľ kategóriu a schváľ');
      });
      $('#rec-fix', sheet).addEventListener('click', () => {
        const list = (store.state.settings.accounts || []).filter(x => x.id !== 'cash');
        list.push({ id: 'cash', name: 'Hotovosť', kind: 'cash', balance: counted, at: Date.now() });
        store.setSetting('accounts', list);
        close();
        toast(`💵 Hotovosť: ${fmt(counted)}`);
      });
    },
  });
}

function openBudgetSheet() {
  const ins = monthInsights();
  const current = Number(store.state.settings.budget) || 0;
  openSheet({
    title: 'Mesačný rozpočet',
    html: `
      <p class="muted small" style="margin:0 4px 12px">Koľko chceš mesačne minúť na všetky výdavky (bez investícií a presunov). Widget ti potom ukáže, koľko ešte zostáva na každý deň.</p>
      <label class="field"><input class="input input--amount num" id="budget-input" inputmode="decimal" placeholder="${ins.suggestedBudget || 1000} €" value="${current || ''}"></label>
      ${ins.suggestedBudget ? `<button class="btn btn--block btn--sm" id="budget-suggest" style="margin-bottom:10px">Použiť návrh ${fmtShort(ins.suggestedBudget)} (priemer posledných mesiacov)</button>` : ''}
      <button class="btn btn--primary btn--block" id="budget-save">Uložiť rozpočet</button>
      ${current ? '<button class="btn btn--danger btn--block" style="margin-top:10px" id="budget-off">Zrušiť rozpočet</button>' : ''}`,
    onMount(sheet, close) {
      const input = $('#budget-input', sheet);
      $('#budget-suggest', sheet)?.addEventListener('click', () => { input.value = ins.suggestedBudget; });
      $('#budget-save', sheet).addEventListener('click', () => {
        const v = parseFloat(String(input.value).replace(/\s|€/g, '').replace(',', '.'));
        if (!Number.isFinite(v) || v <= 0) { toast('Zadaj sumu rozpočtu'); return; }
        store.setSetting('budget', Math.round(v * 100) / 100);
        haptic('success');
        close();
        toast(`🎯 Rozpočet ${fmtShort(v)} mesačne`);
      });
      $('#budget-off', sheet)?.addEventListener('click', () => { store.setSetting('budget', 0); close(); toast('Rozpočet zrušený'); });
      setTimeout(() => input.focus(), 350);
    },
  });
}

/* ---------- Haptická odozva ----------
 * Android: navigator.vibrate. iPhone: Safari Vibration API nepodporuje — iOS 18+ však pri
 * prepnutí systémového prepínača (<input type="checkbox" switch>) zahrá jemný haptický „tik“.
 */
const haptic = (() => {
  let label = null;
  const iosTick = () => {
    if (!label) {
      label = document.createElement('label');
      label.setAttribute('aria-hidden', 'true');
      label.style.cssText = 'position:fixed;left:-200px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      input.tabIndex = -1;
      label.appendChild(input);
      document.body.appendChild(label);
    }
    label.click();
  };
  const PATTERN = { light: 8, medium: 14, success: [10, 50, 16], warning: [20, 60, 20] };
  return (kind = 'light') => {
    if (store.state.settings.haptics === false) return;
    try {
      if (typeof navigator.vibrate === 'function') { navigator.vibrate(PATTERN[kind] || 8); return; }
      iosTick();
      if (kind === 'success' || kind === 'warning') setTimeout(iosTick, 110);
    } catch { /* haptika je len bonus */ }
  };
})();

/** Prepínač peňaženky (Účet / Hotovosť / Sporenie) */
function walletSegHTML(attr, value, { exclude = null, allowNone = false } = {}) {
  const opts = Object.entries(WALLETS).filter(([id]) => id !== exclude).map(([id, w]) => [id, `${w.icon} ${w.short}`]);
  if (allowNone) opts.push(['none', '↗ Mimo']);
  return `<div class="segmented segmented--${opts.length}" role="radiogroup">
    ${opts.map(([id, label]) => `<button type="button" role="radio" aria-checked="${(value ?? 'none') === id}" data-${attr}="${id}" class="${(value ?? 'none') === id ? 'is-active' : ''}">${label}</button>`).join('')}
  </div>`;
}

function cardHTML(t, s) {
  const c = CAT[s.category];
  const hint = {
    chosen: `Zvolené: <b>${esc(c.short)}</b> — potvrď tlačidlom Schváliť`,
    rule: `Zapamätané pre „${esc(merchantKey(t.merchant))}“`,
    keyword: 'Odhad podľa názvu obchodníka',
    guess: 'Odhad — ťukni na správnu kategóriu',
  }[s.source];
  const isTransfer = s.category === 'transfer';
  const counter = isTransfer ? (s.counterAccount ?? null) : null;
  const atm = isTransfer && s.source !== 'chosen' && counter === 'cash';
  return `
    <article class="card" data-id="${esc(t.id)}">
      <span class="swipe-label swipe-label--yes">SCHVÁLIŤ</span>
      <span class="swipe-label swipe-label--no">NESKÔR</span>
      <div class="card__meta">
        <span>${esc(fmtDay(t.date, true))}</span>
        <span class="card__source">${t.account !== 'main' ? `${WALLETS[t.account].icon} ${esc(WALLETS[t.account].short)} · ` : ''}${esc(SOURCE_LABEL[t.source] || t.source)}</span>
      </div>
      <div class="card__amount num ${t.amount > 0 ? 'pos' : ''}">${fmtSigned(t.amount)}</div>
      <div class="card__merchant">${esc(t.merchant)}</div>
      ${t.note ? `<div class="card__note">${esc(t.note)}</div>` : ''}
      <div class="card__hint"><span class="dot dot--${s.source}"></span><span>${atm ? 'Výber hotovosti — peniaze prejdú z účtu do <b>💵 Hotovosti</b>' : hint}</span></div>
      ${isTransfer ? `
        <div class="card__counter">
          <span class="field__label">${t.amount < 0 ? 'Presun na' : 'Presun z'}</span>
          ${walletSegHTML('counter', counter, { exclude: t.account, allowNone: true })}
        </div>` : ''}
      <button class="btn btn--primary btn--approve" data-action="approve" data-cat="${c.id}">
        Schváliť <span class="emoji">${c.icon}</span> ${esc(c.short)}${isTransfer && WALLETS[counter] ? ` → ${WALLETS[counter].icon}` : ''}
      </button>
      <div class="cat-grid" role="radiogroup" aria-label="Kategória (zvolí, neschváli)">
        ${CATEGORIES.map(k => `
          <button class="cat-btn ${k.id === c.id ? 'is-selected' : ''}" style="--c:${k.color}" data-action="choose" data-cat="${k.id}" role="radio" aria-checked="${k.id === c.id}" aria-label="Zvoliť ${esc(k.name)}">
            <span class="emoji">${k.icon}</span>${esc(k.short)}
          </button>`).join('')}
      </div>
      <div class="card__footer">
        <button class="btn" data-action="snooze">↩︎ Neskôr</button>
        <button class="btn" data-action="edit">Upraviť</button>
        <button class="btn" data-action="delete">Zmazať</button>
      </div>
    </article>`;
}

function recentApprovedHTML() {
  const recent = store.approved().sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt).slice(0, 5);
  if (!recent.length) return '';
  return `<div class="section-title">Naposledy zaradené</div><div class="glass list">${recent.map(txRowHTML).join('')}</div>`;
}

/** Schválenie: animácia klonu + okamžitý commit do store (uloží + prekreslí). */
function approveTx(id, category, cardEl, dir = 1) {
  const tx = store.get(id);
  if (!tx || !CAT[category]) return;
  const key = merchantKey(tx.merchant);
  const prevRule = store.state.rules[key] || null;
  if (cardEl) flyOut(cardEl, dir);
  if (ui.focusId === id) ui.focusId = null;
  haptic('success');

  // Krok 2 zo 2: výslovné schválenie (tlačidlo / swipe) → uloží, naučí pravidlo, prekreslí inbox
  const counterAccount = category === 'transfer' ? (store.suggest({ ...tx, category: 'transfer' }).counterAccount ?? null) : null;
  store.approve(id, category, { counterAccount });

  const same = store.pendingSameMerchant(tx);
  const c = CAT[category];
  if (same.length) {
    toast(`${c.icon} ${c.short} · aj ďalšie ${same.length} od ${tx.merchant}?`, {
      label: 'Zaradiť',
      fn: () => {
        const n = store.approveMany(same.map(t => [t.id, category]));
        toast(`Zaradené ďalšie ${plural(n, 'platba', 'platby', 'platieb')}`);
      },
    });
  } else {
    toast(`${c.icon} Zaradené do ${c.short}`, {
      label: 'Späť',
      fn: () => {
        store.update(id, { status: 'pending', category: null, counterAccount: null });
        store.setRule(key, prevRule);
        ui.focusId = id;
        render();
      },
    });
  }
}

function flyOut(el, dir = 1) {
  const r = el.getBoundingClientRect();
  const clone = el.cloneNode(true);
  clone.classList.remove('is-dragging', 'is-returning');
  clone.classList.add('card--fly');
  Object.assign(clone.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, transform: el.style.transform || 'none' });
  document.body.appendChild(clone);
  clone.getBoundingClientRect(); // reflow
  requestAnimationFrame(() => {
    clone.style.transform = dir > 0
      ? 'translate(120vw, -60px) rotate(18deg)'
      : 'translate(-120vw, -40px) rotate(-18deg)';
    clone.style.opacity = '0';
  });
  setTimeout(() => clone.remove(), 480);
}

/** Swipe: doprava = schváliť návrh, doľava = neskôr. */
function bindSwipe(card) {
  if (!card) return;
  const yes = $('.swipe-label--yes', card), no = $('.swipe-label--no', card);
  let sx = 0, sy = 0, dx = 0, dragging = false, tracking = false, moved = false;
  const THRESHOLD = 110;

  card.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    tracking = true; dragging = false; moved = false; sx = e.clientX; sy = e.clientY; dx = 0;
  });
  card.addEventListener('pointermove', e => {
    if (!tracking) return;
    const mx = e.clientX - sx, my = e.clientY - sy;
    if (!dragging) {
      if (Math.abs(mx) < 10) return;
      if (Math.abs(my) > Math.abs(mx)) { tracking = false; return; } // vertikálny scroll
      dragging = true; moved = true;
      card.classList.add('is-dragging');
      card.classList.remove('is-returning');
      try { card.setPointerCapture(e.pointerId); } catch {}
    }
    dx = mx;
    card.style.transform = `translateX(${dx}px) rotate(${dx / 22}deg)`;
    const p = Math.min(1, Math.abs(dx) / THRESHOLD);
    // jemný tik pri prekročení prahu (ako v iOS appkách)
    const armed = Math.abs(dx) > THRESHOLD;
    if (armed !== card._armed) { card._armed = armed; if (armed) haptic('light'); }
    yes.style.opacity = dx > 0 ? p : 0;
    no.style.opacity = dx < 0 ? p : 0;
  });
  const end = () => {
    if (!tracking) return;
    tracking = false;
    if (!dragging) return;
    dragging = false;
    card.classList.remove('is-dragging');
    const id = card.dataset.id;
    if (dx > THRESHOLD) {
      approveTx(id, store.suggest(store.get(id)).category, card, 1);
    } else if (dx < -THRESHOLD) {
      flyOut(card, -1);
      store.snooze(id);
      toast('Presunuté na koniec frontu');
    } else {
      card.classList.add('is-returning');
      card.style.transform = '';
      yes.style.opacity = no.style.opacity = 0;
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
  // Po potiahnutí nesmie prebehnúť "click" na tlačidle pod prstom.
  card.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
}

/* ---------- 2) PREHĽAD ---------- */
function renderOverview() {
  const view = $('#view-overview');
  const st = monthStats(ui.month);
  const isCurrent = ui.month >= todayISO().slice(0, 7);
  const spendCats = CATEGORIES.filter(c => ['variable', 'fixed', 'invest'].includes(c.kind));
  const outTotal = spendCats.reduce((s, c) => s + Math.max(0, st.byCat[c.id]), 0);
  const rows = spendCats.map(c => ({ c, v: st.byCat[c.id] })).filter(r => r.v !== 0).sort((a, b) => b.v - a.v);
  const maxRow = Math.max(1, ...rows.map(r => r.v));

  const rateText = st.savingsRate == null ? 'Zatiaľ žiadny príjem v tomto mesiaci'
    : st.savingsRate < 0
      ? `Výdavky prevýšili príjem o ${fmt(st.expenses - st.income)}${st.oneOff ? ` · z toho jednorazové ${fmt(st.oneOff)}` : ''}`
      : `Ušetrené ${Math.round(st.savingsRate * 100)} % príjmu (pred investíciami)`;

  view.innerHTML = `
    <div class="month-nav">
      <button class="icon-btn" data-action="month" data-delta="-1" aria-label="Predchádzajúci mesiac"><svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg></button>
      <div class="month-nav__label">${esc(monthLabel(ui.month))}</div>
      <button class="icon-btn" data-action="month" data-delta="1" aria-label="Ďalší mesiac" ${isCurrent ? 'disabled style="opacity:.3"' : ''}><svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg></button>
    </div>

    <div class="glass hero">
      <div class="hero__label">Cash-flow mesiaca</div>
      <div class="hero__value num ${st.balance >= 0 ? 'pos' : ''}">${fmtSigned(st.balance)}</div>
      <div class="hero__sub">${rateText}</div>
    </div>

    <div class="tiles">
      <div class="glass tile"><div class="tile__label">Príjmy</div><div class="tile__value num pos">${fmtShort(st.income)}</div></div>
      <div class="glass tile"><div class="tile__label">Výdavky</div><div class="tile__value num">${fmtShort(st.expenses)}</div></div>
      <div class="glass tile"><div class="tile__label">Investované</div><div class="tile__value num">${fmtShort(st.invest)}</div></div>
    </div>
    ${st.oneOff > 0 ? `
      <div class="glass oneoff-split">
        <span><span class="muted">Bežné výdavky</span> <b class="num">${fmtShort(st.expenses - st.oneOff)}</b></span>
        <span><span class="muted">⭐ Jednorazové</span> <b class="num">${fmtShort(st.oneOff)}</b></span>
      </div>` : ''}
    <button class="btn btn--block btn--sm" style="margin-top:8px" data-action="export">📊 Export do Excelu</button>

    <div class="section-title">Stav účtov</div>
    <section class="glass dash dash--accounts">${accountsHTML()}</section>

    ${st.pending ? `
      <button class="glass alert" data-action="goto-inbox">
        <span class="alert__icon">⚡</span>
        <span class="list-row__main"><b>${plural(st.pending, 'platba čaká', 'platby čakajú', 'platieb čaká')}</b><br><span class="muted small">Schváľ ich, aby sedeli čísla.</span></span>
        <span class="muted">›</span>
      </button>` : ''}

    <div class="section-title">Kam išli peniaze</div>
    <div class="glass panel">
      ${rows.length ? `
        <div class="stackbar" role="img" aria-label="Rozdelenie výdavkov podľa kategórií">
          ${rows.filter(r => r.v > 0).map(r => `<span class="stackbar__seg" style="--c:${r.c.color};flex:${r.v}" title="${esc(r.c.short)}: ${fmt(r.v)}"></span>`).join('')}
        </div>
        <div class="legend">
          ${['variable', 'fixed', 'invest'].map(kind => {
            const v = kind === 'variable' ? st.variable : kind === 'fixed' ? st.fixed : st.invest;
            return `<span>${{ variable: 'Voľné', fixed: 'Fixné', invest: 'Investície' }[kind]} <b class="num">${outTotal ? Math.round(Math.max(0, v) / outTotal * 100) : 0} %</b></span>`;
          }).join('')}
        </div>
        <div style="margin-top:6px">
          ${rows.map(r => `
            <button class="cat-row" style="--c:${r.c.color};width:100%;text-align:left" data-action="filter-cat" data-cat="${r.c.id}">
              <span class="cat-row__icon">${r.c.icon}</span>
              <span class="cat-row__name">${esc(r.c.short)} <span class="muted small">· ${r.c.kind === 'fixed' ? 'fixné' : r.c.kind === 'invest' ? 'investícia' : 'voľné'}</span></span>
              <span class="cat-row__val">${r.v < 0 ? '+' : ''}${fmt(r.v)}</span>
              <span class="cat-row__bar"><i style="width:${Math.max(0, r.v) / maxRow * 100}%"></i></span>
            </button>`).join('')}
        </div>` : `<div class="muted small" style="text-align:center;padding:18px 0">V tomto mesiaci zatiaľ nie sú zaradené výdavky.</div>`}
    </div>

    <div class="section-title">Posledných 6 mesiacov</div>
    <div class="glass panel trend" id="trend">${trendSVG()}</div>
  `;
  bindTrend();
}

let trendData = [];
function trendSVG() {
  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(ui.month, i - 5));
  const data = trendData = months.map(m => { const s = monthStats(m); return { m, inc: s.income, out: s.expenses + s.invest, bal: s.balance }; });
  const max = Math.max(1, ...data.flatMap(d => [d.inc, d.out]));
  const W = 340, H = 150, top = 14, base = 120, colW = W / 6, bw = 14;
  const y = v => base - (Math.max(0, v) / max) * (base - top);
  const bar = (x, v, cls) => {
    const yy = y(v), h = base - yy;
    if (h < 0.5) return '';
    const r = Math.min(4, h, bw / 2);
    return `<path class="${cls}" d="M${x},${base} V${yy + r} Q${x},${yy} ${x + r},${yy} H${x + bw - r} Q${x + bw},${yy} ${x + bw},${yy + r} V${base} Z"/>`;
  };
  return `
    <div class="legend" style="margin:0 0 10px">
      <span><i class="swatch" style="--c:var(--green)"></i>Príjmy</span>
      <span><i class="swatch" style="--c:rgba(235,235,245,.55)"></i>Výdavky + investície</span>
    </div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Príjmy a výdavky za posledných 6 mesiacov">
      <line class="grid-line" x1="0" x2="${W}" y1="${top}" y2="${top}"/>
      <line class="grid-line" x1="0" x2="${W}" y1="${(top + base) / 2}" y2="${(top + base) / 2}"/>
      <line class="grid-line" x1="0" x2="${W}" y1="${base}" y2="${base}" style="stroke:rgba(255,255,255,.18)"/>
      <text class="axis-label" x="0" y="${top - 4}">${esc(fmtShort(max))}</text>
      ${data.map((d, i) => {
        const cx = i * colW + colW / 2;
        const active = d.m === ui.month;
        return `<g class="col ${active ? '' : 'is-dim'}" data-i="${i}">
          ${bar(cx - bw - 1, d.inc, 'bar-in')}
          ${bar(cx + 1, d.out, 'bar-out')}
          <text class="axis-label ${active ? 'axis-label--active' : ''}" x="${cx}" y="${base + 18}" text-anchor="middle">${esc(monthShortFmt.format(isoToDate(d.m + '-01')).replace('.', ''))}</text>
          <rect class="hit" x="${i * colW}" y="0" width="${colW}" height="${H}" data-month="${d.m}" data-i="${i}"/>
        </g>`;
      }).join('')}
    </svg>
    <div class="tooltip" id="trend-tip" hidden></div>`;
}

function bindTrend() {
  const box = $('#trend');
  if (!box) return;
  const data = trendData;
  const tip = $('#trend-tip', box);
  const svg = $('svg', box);
  const show = rect => {
    const d = data[+rect.dataset.i];
    tip.innerHTML = `<b>${esc(monthLabel(d.m))}</b>
      <div><span>Príjmy</span><span>${fmt(d.inc)}</span></div>
      <div><span>Výdavky + inv.</span><span>${fmt(d.out)}</span></div>
      <div><span>Bilancia</span><span>${fmtSigned(d.bal)}</span></div>`;
    const br = box.getBoundingClientRect(), rr = rect.getBoundingClientRect(), sr = svg.getBoundingClientRect();
    const x = Math.min(br.width - 85, Math.max(85, rr.left - br.left + rr.width / 2));
    tip.style.left = `${x}px`;
    tip.style.top = `${sr.top - br.top + 8}px`;
    tip.hidden = false;
  };
  for (const r of $$('.hit', box)) {
    r.addEventListener('pointerenter', () => show(r));
    r.addEventListener('pointerleave', () => { tip.hidden = true; });
    r.addEventListener('click', () => { ui.month = r.dataset.month; renderOverview(); });
  }
}

/* ---------- 3) TRANSAKCIE ---------- */
const TX_FILTERS = [
  ['all', 'Všetko'], ['out', 'Výdavky'], ['in', 'Príjmy'], ['pending', 'Čaká'], ['wallet:cash', '💵 Hotovosť'], ['oneoff', '⭐ Jednorazové'],
  ...CATEGORIES.map(c => [`cat:${c.id}`, `${c.icon} ${c.short}`]),
];

function renderTxFilters() {
  $('#tx-filters').innerHTML = TX_FILTERS.map(([id, label]) =>
    `<button class="chip ${ui.txFilter === id ? 'is-active' : ''}" data-filter="${id}" role="tab" aria-selected="${ui.txFilter === id}">${esc(label)}</button>`).join('');
}

/** Krátke označenie peňaženky v riadku: 💵 pri hotovosti, 🏦→💵 pri presune */
function walletTag(t) {
  const from = WALLETS[t.account];
  if (t.category === 'transfer' && WALLETS[t.counterAccount]) {
    const to = WALLETS[t.counterAccount];
    return t.amount < 0 ? `${from.icon}→${to.icon} ` : `${to.icon}→${from.icon} `;
  }
  return t.account !== 'main' ? `${from.icon} ` : '';
}

function txRowHTML(t) {
  const c = t.category ? CAT[t.category] : null;
  return `<button class="list-row" data-action="edit-tx" data-id="${esc(t.id)}">
    <span class="list-row__icon" style="--c:${c ? c.color : '#ff9f0a'}">${c ? c.icon : '⚡'}</span>
    <span class="list-row__main">
      <span class="list-row__title">${esc(t.merchant)}</span>
      <span class="list-row__sub">${t.status === 'pending' ? '<span class="pill">Čaká</span> ' : ''}${t.oneOff ? '⭐ ' : ''}${walletTag(t)}${c ? esc(c.short) : 'Nezaradené'}${t.note ? ' · ' + esc(t.note) : ''}</span>
    </span>
    <span class="list-row__end ${t.amount > 0 ? 'pos' : ''}">${fmtSigned(t.amount)}</span>
  </button>`;
}

/* ---------- Inteligentné vyhľadávanie ----------
 * „lidl“            → obchodník / poznámka
 * „šport“, „nákupy“ → kategória          „>50“, „nad 50“, „20-80“, „do 10“ → rozsah sumy
 * „september“, „okt 2026“ → mesiac      „príjem“, „výdavky“, „čaká“, „jednorazové“ → typ / stav
 * Všetky podmienky musia platiť naraz (napr. „šport >20 október“).
 */
const normText = v => String(v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const MONTH_FULL = ['januar', 'februar', 'marec', 'april', 'maj', 'jun', 'jul', 'august', 'september', 'oktober', 'november', 'december'];
const parseNum = v => parseFloat(String(v).replace(',', '.'));

function parseQuery(raw) {
  const f = { text: [], cats: new Set(), min: null, max: null, months: new Set(), type: null, pending: false, oneOff: false };
  const q = normText(raw).replace(/€|eur\b/g, ' ').replace(/(\d)\s*-\s*(\d)/g, '$1-$2').replace(/([<>]=?)\s+(\d)/g, '$1$2');
  const tokens = q.split(/\s+/).filter(Boolean);
  let year = null;
  const monthIdx = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], next = tokens[i + 1];
    const NUM = /^\d+(?:[.,]\d+)?$/;
    let m;
    if ((m = /^(>=?|<=?)(\d+(?:[.,]\d+)?)$/.exec(t))) { m[1][0] === '>' ? (f.min = parseNum(m[2])) : (f.max = parseNum(m[2])); continue; }
    if ((m = /^(\d+(?:[.,]\d+)?)(?:-|\.\.)(\d+(?:[.,]\d+)?)$/.exec(t))) { f.min = parseNum(m[1]); f.max = parseNum(m[2]); continue; }
    if (['nad', 'od', 'viac', 'aspon', 'min'].includes(t) && next && NUM.test(next)) { f.min = parseNum(next); i++; continue; }
    if (['pod', 'do', 'menej', 'max'].includes(t) && next && NUM.test(next)) { f.max = parseNum(next); i++; continue; }
    if (/^20\d\d$/.test(t)) { year = t; continue; }
    if (t.length >= 3) {
      // „sep“, „sept“, „september“ áno — „decathlon“ nie (token musí byť začiatkom názvu mesiaca)
      const mi = MONTH_FULL.findIndex(k => k.startsWith(t) || (t.length > k.length && t.startsWith(k) && /^(a|i|e|om|och)?$/.test(t.slice(k.length))));
      if (mi >= 0) { monthIdx.push(mi); continue; }
    }
    if (/^(prijm|prijem|mzd|vyplat)/.test(t)) { f.cats.add('income'); continue; }
    if (/^(vydav|vydaj)/.test(t)) { f.type = 'out'; continue; }
    if (/^cak/.test(t)) { f.pending = true; continue; }
    if (/^(hotov|cash|kes)/.test(t)) { f.wallet = 'cash'; continue; }
    if (/^(jednoraz|⭐)/.test(t)) { f.oneOff = true; continue; }
    if (t.length >= 3) {
      const cat = CATEGORIES.find(c => c.id !== 'income' && (normText(c.short).startsWith(t) || normText(c.name).split(/[^a-z]+/).some(w => w.length >= 3 && w.startsWith(t))));
      if (cat) { f.cats.add(cat.id); continue; }
    }
    f.text.push(t);
  }
  const now = todayISO();
  for (const mi of monthIdx) {
    let y = year || now.slice(0, 4);
    const key = `${y}-${String(mi + 1).padStart(2, '0')}`;
    if (!year && key > now.slice(0, 7)) y = String(Number(y) - 1); // „december“ v novembri = minulý rok
    f.months.add(`${y}-${String(mi + 1).padStart(2, '0')}`);
  }
  if (year && !monthIdx.length) f.year = year;
  return f;
}

function queryChips(f) {
  const chips = [];
  for (const id of f.cats) chips.push(`${CAT[id].icon} ${CAT[id].short}`);
  if (f.min != null && f.max != null) chips.push(`💶 ${fmt(f.min)} – ${fmt(f.max)}`);
  else if (f.min != null) chips.push(`💶 nad ${fmt(f.min)}`);
  else if (f.max != null) chips.push(`💶 do ${fmt(f.max)}`);
  for (const m of f.months) chips.push(`📅 ${monthLabel(m)}`);
  if (f.year) chips.push(`📅 rok ${f.year}`);
  if (f.type) chips.push(f.type === 'in' ? '↓ Príjmy' : '↑ Výdavky');
  if (f.pending) chips.push('⚡ Čaká');
  if (f.wallet) chips.push(`${WALLETS[f.wallet].icon} ${WALLETS[f.wallet].label}`);
  if (f.oneOff) chips.push('⭐ Jednorazové');
  for (const t of f.text) chips.push(`🔍 „${t}“`);
  return chips;
}

function filteredTx() {
  const fq = parseQuery(ui.txQuery);
  const f = ui.txFilter;
  return store.state.transactions
    .filter(t => {
      if (f === 'out' && t.amount >= 0) return false;
      if (f === 'in' && t.amount <= 0) return false;
      if (f === 'pending' && t.status !== 'pending') return false;
      if (f === 'oneoff' && !t.oneOff) return false;
      if (f.startsWith('wallet:') && t.account !== f.slice(7) && t.counterAccount !== f.slice(7)) return false;
      if (f.startsWith('cat:') && t.category !== f.slice(4)) return false;
      if (fq.wallet && t.account !== fq.wallet && t.counterAccount !== fq.wallet) return false;
      if (fq.cats.size && !fq.cats.has(t.category)) return false;
      const abs = Math.abs(t.amount);
      if (fq.min != null && abs < fq.min) return false;
      if (fq.max != null && abs > fq.max) return false;
      if (fq.months.size && !fq.months.has(t.date.slice(0, 7))) return false;
      if (fq.year && !t.date.startsWith(fq.year)) return false;
      if (fq.type === 'in' && t.amount <= 0) return false;
      if (fq.type === 'out' && t.amount >= 0) return false;
      if (fq.pending && t.status !== 'pending') return false;
      if (fq.oneOff && !t.oneOff) return false;
      if (!fq.text.length) return true;
      const hay = normText(`${t.merchant} ${t.note} ${t.category ? CAT[t.category].name : ''} ${t.amount.toFixed(2)} ${t.amount.toFixed(2).replace('.', ',')}`);
      return fq.text.every(w => hay.includes(w));
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
}

function renderTxList() {
  renderTxFilters();
  const box = $('#tx-list');
  const all = filteredTx();
  if (!all.length) {
    const chips = ui.txQuery.trim() ? queryChips(parseQuery(ui.txQuery)) : [];
    box.innerHTML = `${chips.length ? `<div class="query-chips">${chips.map(c => `<span class="query-chip">${esc(c)}</span>`).join('')}</div>` : ''}<div class="empty" style="padding-top:40px"><h2>Nič sa nenašlo</h2><p>${store.state.transactions.length ? 'Skús iný filter alebo hľadaný výraz.' : 'Zatiaľ žiadne transakcie. Importuj e-mail alebo PDF výpis.'}</p></div>`;
    return;
  }
  const list = all.slice(0, ui.txLimit);
  const groups = [];
  for (const t of list) {
    const g = groups[groups.length - 1];
    if (g && g.date === t.date) g.items.push(t);
    else groups.push({ date: t.date, items: [t] });
  }
  const total = all.reduce((s, t) => s + t.amount, 0);
  const chips = ui.txQuery.trim() ? queryChips(parseQuery(ui.txQuery)) : [];
  box.innerHTML = `
    ${chips.length ? `<div class="query-chips" aria-label="Rozpoznaný filter">${chips.map(c => `<span class="query-chip">${esc(c)}</span>`).join('')}</div>` : ''}
    <div class="muted small" style="margin:10px 6px 0">${plural(all.length, 'transakcia', 'transakcie', 'transakcií')} · spolu <span class="num">${fmtSigned(total)}</span></div>
    ${groups.map(g => `
      <div class="day-head"><span>${esc(fmtDay(g.date, true))}</span><span class="num">${fmtSigned(g.items.reduce((s, t) => s + t.amount, 0))}</span></div>
      <div class="glass list">${g.items.map(txRowHTML).join('')}</div>`).join('')}
    ${all.length > list.length ? `<button class="btn btn--block" style="margin-top:16px" data-action="more">Zobraziť ďalšie (${all.length - list.length})</button>` : ''}`;
}

/* =========================================================================
 *  Bottom sheet
 * ========================================================================= */
let activeSheet = null;

function openSheet({ title, html, onMount }) {
  closeSheet(true);
  const root = $('#sheet-root');
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="sheet-backdrop" data-close></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet__grab"></div>
      <div class="sheet__head">
        <div class="sheet__title">${esc(title)}</div>
        <button class="btn btn--ghost" data-close>Hotovo</button>
      </div>
      <div class="sheet__body">${html}</div>
    </div>`;
  root.appendChild(wrap);
  const sheet = $('.sheet', wrap);
  const close = () => closeSheet();
  $$('[data-close]', wrap).forEach(b => b.addEventListener('click', close));
  bindSheetDrag(sheet, close);
  activeSheet = { wrap, close };
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.add('sheet-open')));
  onMount?.(sheet, close);
  return { sheet, close };
}

function closeSheet(instant = false) {
  if (!activeSheet) return;
  const { wrap } = activeSheet;
  activeSheet = null;
  document.body.style.overflow = '';
  if (instant) { wrap.remove(); return; }
  wrap.classList.remove('sheet-open');
  setTimeout(() => wrap.remove(), 420);
}

/** Potiahnutie sheetu nadol ho zavrie (len keď je obsah odscrollovaný hore). */
function bindSheetDrag(sheet, close) {
  let sy = 0, dy = 0, active = false;
  const grab = e => e.target.closest('.sheet__grab, .sheet__head') || sheet.scrollTop <= 0;
  sheet.addEventListener('touchstart', e => {
    if (!grab(e) || e.target.closest('input, textarea, select')) return;
    active = true; sy = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  sheet.addEventListener('touchmove', e => {
    if (!active) return;
    dy = e.touches[0].clientY - sy;
    if (dy > 0) { sheet.style.transition = 'none'; sheet.style.transform = `translateY(${dy}px)`; }
  }, { passive: true });
  sheet.addEventListener('touchend', () => {
    if (!active) return;
    active = false;
    sheet.style.transition = '';
    if (dy > 120) close();
    sheet.style.transform = '';
  });
}

function catGridHTML(selected, action = 'pick-cat') {
  return `<div class="cat-grid">${CATEGORIES.map(c => `
    <button type="button" class="cat-btn ${c.id === selected ? 'is-selected' : ''}" style="--c:${c.color}" data-action="${action}" data-cat="${c.id}">
      <span class="emoji">${c.icon}</span>${esc(c.short)}
    </button>`).join('')}</div>`;
}

/* ---------- Pridať ručne ---------- */
function openAddSheet(prefill = {}) {
  let type = prefill.type || (prefill.amount > 0 ? 'in' : 'out');
  let cat = null;
  let wallet = WALLETS[prefill.account] ? prefill.account : 'main';
  let from = 'main', to = 'cash';
  let oneOff = false;
  openSheet({
    title: 'Nová platba',
    html: `
      <form id="add-form" autocomplete="off">
        <div class="segmented segmented--3" role="tablist">
          <button type="button" data-type="out" class="${type === 'out' ? 'is-active' : ''}">Výdavok</button>
          <button type="button" data-type="in" class="${type === 'in' ? 'is-active' : ''}">Príjem</button>
          <button type="button" data-type="move" class="${type === 'move' ? 'is-active' : ''}">Presun</button>
        </div>
        <label class="field"><input class="input input--amount num" name="amount" inputmode="decimal" placeholder="0,00 €" value="${prefill.amount ? esc(String(Math.abs(prefill.amount)).replace('.', ',')) : ''}" required></label>

        <div id="add-wallet">
          <div class="field__label">Zaplatené z / prijaté do</div>
          <div id="add-wallet-seg"></div>
        </div>
        <div id="add-move" hidden>
          <div class="field__label">Z peňaženky</div><div id="add-from-seg"></div>
          <div class="field__label">Do peňaženky</div><div id="add-to-seg"></div>
          <p class="muted small" style="margin:-4px 4px 12px">Napr. výber z bankomatu (Účet → Hotovosť). Presun sa do výdavkov neráta, len zmení zostatky.</p>
        </div>

        <label class="field"><span class="field__label" id="add-merchant-label">Obchodník / popis</span><input class="input" name="merchant" placeholder="napr. Lidl" value="${esc(prefill.merchant || '')}"></label>
        <label class="field"><span class="field__label">Dátum</span><input class="input" type="date" name="date" value="${esc(prefill.date || todayISO())}"></label>
        <label class="field"><span class="field__label">Poznámka (nepovinné)</span><input class="input" name="note" value="${esc(prefill.note || '')}"></label>
        <div id="add-extra">
          <button type="button" class="switch-row" id="add-oneoff" role="switch" aria-checked="false">
            <span class="switch-row__text"><span>⭐ Jednorazový výdavok</span><span class="switch-row__sub">Väčší nákup, ktorý sa neopakuje každý mesiac</span></span>
            <span class="switch" aria-hidden="true"></span>
          </button>
          <div class="field__label" style="margin-top:6px">Kategória (nepovinné — inak ide do inboxu na schválenie)</div>
          ${catGridHTML(null)}
        </div>
        <button class="btn btn--primary btn--block" style="margin-top:16px" type="submit" id="add-submit">Pridať do inboxu</button>
      </form>`,
    onMount(sheet, close) {
      const form = $('#add-form', sheet);
      const submit = $('#add-submit', sheet);
      const draw = () => {
        const move = type === 'move';
        $('#add-wallet', sheet).hidden = move;
        $('#add-move', sheet).hidden = !move;
        $('#add-extra', sheet).hidden = move;
        $('#add-oneoff', sheet).hidden = type !== 'out';
        $('#add-wallet-seg', sheet).innerHTML = walletSegHTML('wallet', wallet);
        $('#add-from-seg', sheet).innerHTML = walletSegHTML('from', from);
        $('#add-to-seg', sheet).innerHTML = walletSegHTML('to', to, { exclude: from });
        $('#add-merchant-label', sheet).textContent = move ? 'Popis (nepovinné)' : 'Obchodník / popis';
        $$('[data-type]', sheet).forEach(x => x.classList.toggle('is-active', x.dataset.type === type));
        submit.textContent = move ? `Pridať presun ${WALLETS[from].icon} → ${WALLETS[to].icon}`
          : cat ? `Pridať a zaradiť ${CAT[cat].icon}` : 'Pridať do inboxu';
      };
      draw();
      form.addEventListener('click', e => {
        const t = e.target.closest('button');
        if (!t) return;
        if (t.dataset.type) { type = t.dataset.type; draw(); }
        else if (t.dataset.wallet) { wallet = t.dataset.wallet; draw(); }
        else if (t.dataset.from) { from = t.dataset.from; if (to === from) to = Object.keys(WALLETS).find(w => w !== from); draw(); }
        else if (t.dataset.to) { to = t.dataset.to; draw(); }
        else if (t.id === 'add-oneoff') { oneOff = !oneOff; t.setAttribute('aria-checked', String(oneOff)); }
        else if (t.dataset.action === 'pick-cat') {
          cat = cat === t.dataset.cat ? null : t.dataset.cat;
          $$('[data-action="pick-cat"]', sheet).forEach(x => x.classList.toggle('is-selected', x.dataset.cat === cat));
          if (cat === 'income') type = 'in';
          draw();
        }
      });
      form.addEventListener('submit', e => {
        e.preventDefault();
        const fd = new FormData(form);
        const value = parseFloat(String(fd.get('amount')).replace(/\s|€/g, '').replace(',', '.'));
        if (!Number.isFinite(value) || value === 0) { toast('Zadaj platnú sumu'); return; }
        const date = fd.get('date') || todayISO();
        const note = String(fd.get('note') || '').trim();
        let merchant = String(fd.get('merchant') || '').trim();

        if (type === 'move') {
          const label = from === 'main' && to === 'cash' ? 'Výber hotovosti' : from === 'cash' && to === 'main' ? 'Vklad hotovosti' : `Presun ${WALLETS[from].short} → ${WALLETS[to].short}`;
          store.addTransactions([{
            amount: -Math.abs(value), merchant: merchant || label, date, note, source: 'manual',
            account: from, counterAccount: to, category: 'transfer', status: 'approved',
          }], { dedupe: false });
          haptic('success');
          close();
          toast(`${WALLETS[from].icon} → ${WALLETS[to].icon} Presun ${fmt(value)} uložený`);
          return;
        }
        if (!merchant) { toast('Zadaj obchodníka alebo popis'); return; }
        const amount = type === 'in' ? Math.abs(value) : -Math.abs(value);
        const { items } = store.addTransactions([{
          amount, merchant, date, note, source: prefill.source || 'manual', account: wallet, oneOff: type === 'out' && oneOff,
        }], { dedupe: false });
        // Kategória zvolená vo formulári + ťuknutie na „Pridať a zaradiť“ = výslovné schválenie
        if (cat && items[0]) store.approve(items[0].id, cat);
        close();
        toast(cat ? `${CAT[cat].icon} Pridané a zaradené${wallet !== 'main' ? ` · ${WALLETS[wallet].icon} ${WALLETS[wallet].short}` : ''}` : 'Pridané do inboxu na schválenie');
        if (!cat) setTab('inbox');
      });
      if (!prefill.amount) setTimeout(() => $('[name="amount"]', sheet).focus(), 350);
    },
  });
}

/* ---------- Úprava transakcie ----------
 * Zmeny sa uložia až tlačidlom. Čakajúca platba ostáva čakajúca, kým ju výslovne neschváliš.
 */
function openEditSheet(id) {
  const t = store.get(id);
  if (!t) return;
  const pending = t.status === 'pending';
  let cat = t.category || (pending ? store.suggest(t).category : null);
  let wallet = t.account;
  let counter = t.counterAccount ?? (cat === 'transfer' ? store.suggest({ ...t, category: 'transfer' }).counterAccount ?? null : null);
  let oneOff = t.oneOff;
  openSheet({
    title: pending ? 'Platba čaká na schválenie' : 'Upraviť platbu',
    html: `
      <form id="edit-form" autocomplete="off">
        <label class="field"><span class="field__label">Suma (záporná = výdavok)</span><input class="input input--amount num" name="amount" inputmode="decimal" value="${esc(String(t.amount).replace('.', ','))}"></label>
        <label class="field"><span class="field__label">Obchodník</span><input class="input" name="merchant" value="${esc(t.merchant)}"></label>
        <label class="field"><span class="field__label">Dátum</span><input class="input" type="date" name="date" value="${esc(t.date)}"></label>
        <label class="field"><span class="field__label">Poznámka</span><input class="input" name="note" value="${esc(t.note)}"></label>
        <div class="field__label">Peňaženka</div>
        <div id="edit-wallet"></div>
        <button type="button" class="switch-row" id="edit-oneoff" role="switch" aria-checked="${oneOff}">
          <span class="switch-row__text"><span>⭐ Jednorazový výdavok</span><span class="switch-row__sub">V Prehľade sa ráta zvlášť</span></span>
          <span class="switch" aria-hidden="true"></span>
        </button>
        <div class="field__label" style="margin-top:6px">Kategória${pending ? ' — zvolí sa, schváliš tlačidlom nižšie' : ''}</div>
        ${catGridHTML(cat, 'set-cat')}
        <div id="edit-counter" style="margin-top:12px"></div>
        ${pending ? `
          <button class="btn btn--primary btn--block btn--approve" style="margin-top:16px" type="submit" data-mode="approve" id="edit-approve"></button>
          <button class="btn btn--block" style="margin-top:10px" type="submit" data-mode="save">Uložiť bez schválenia</button>`
        : `<button class="btn btn--primary btn--block" style="margin-top:16px" type="submit" data-mode="save">Uložiť zmeny</button>`}
        <button class="btn btn--danger btn--block" style="margin-top:10px" type="button" id="edit-delete">Zmazať platbu</button>
      </form>`,
    onMount(sheet, close) {
      const form = $('#edit-form', sheet);
      const draw = () => {
        $('#edit-wallet', sheet).innerHTML = walletSegHTML('wallet', wallet);
        $('#edit-counter', sheet).innerHTML = cat === 'transfer'
          ? `<div class="field__label">${String(form.amount.value).trim().startsWith('-') || String(form.amount.value).trim().startsWith('−') ? 'Presun na' : 'Presun z'}</div>${walletSegHTML('counter', counter, { exclude: wallet, allowNone: true })}`
          : '';
        $$('[data-action="set-cat"]', sheet).forEach(x => x.classList.toggle('is-selected', x.dataset.cat === cat));
        const ab = $('#edit-approve', sheet);
        if (ab) ab.innerHTML = cat ? `Schváliť <span class="emoji">${CAT[cat].icon}</span> ${esc(CAT[cat].short)}` : 'Zvoľ kategóriu';
      };
      draw();
      form.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b || b.type === 'submit') return;
        if (b.dataset.action === 'set-cat') { cat = b.dataset.cat; if (cat === 'transfer' && counter == null) counter = store.suggest({ ...t, category: 'transfer' }).counterAccount ?? null; draw(); }
        else if (b.dataset.wallet) { wallet = b.dataset.wallet; if (counter === wallet) counter = null; draw(); }
        else if (b.dataset.counter) { counter = b.dataset.counter; draw(); }
        else if (b.id === 'edit-oneoff') { oneOff = !oneOff; b.setAttribute('aria-checked', String(oneOff)); }
      });
      form.addEventListener('submit', e => {
        e.preventDefault();
        const mode = e.submitter?.dataset.mode || 'save';
        const fd = new FormData(form);
        const amount = parseFloat(String(fd.get('amount')).replace(/\s|€/g, '').replace(',', '.').replace('−', '-'));
        if (!Number.isFinite(amount) || amount === 0) { toast('Zadaj platnú sumu'); return; }
        const patch = {
          amount, merchant: String(fd.get('merchant')).trim() || t.merchant, date: fd.get('date'), note: String(fd.get('note')).trim(),
          account: wallet, oneOff, category: cat, counterAccount: cat === 'transfer' ? counter : null,
        };
        if (pending) {
          store.choose(id, patch); // uloží zmeny, platba ostáva čakajúca
          if (mode === 'approve') {
            if (!cat) { toast('Najprv zvoľ kategóriu'); return; }
            close();
            approveTx(id, cat);
          } else {
            close();
            toast('Uložené · platba stále čaká na schválenie');
          }
          return;
        }
        store.update(id, patch);
        close();
        toast('Uložené');
      });
      $('#edit-delete', sheet).addEventListener('click', () => { close(); deleteTx(id); });
    },
  });
}

function deleteTx(id) {
  haptic('warning');
  const removed = store.remove(id);
  if (removed) toast('Platba zmazaná', { label: 'Späť', fn: () => store.restore(removed) });
}

/* ---------- Nastavenia ---------- */
function openSettings() {
  const n = store.state.transactions.length;
  const rules = store.rules().length;
  const row = (action, icon, title, sub = '', extra = '') =>
    `<button class="list-row" data-action="${action}" ${extra}>
      <span class="list-row__icon" style="--c:#8e8e93">${icon}</span>
      <span class="list-row__main"><span class="list-row__title">${title}</span>${sub ? `<span class="list-row__sub">${sub}</span>` : ''}</span>
      <span class="muted">›</span></button>`;
  openSheet({
    title: 'Nastavenia',
    html: `
      <div class="section-title">Import platieb</div>
      <div class="glass list settings-group">
        ${row('gmail', '📬', 'Automatický import z Gmailu', gmailConnected() ? `Pripojené · ${esc(gmailLastText())}` : 'Platby z mailov banky sa načítajú samé')}
        ${row('import', '📥', 'Vybrať súbory', 'E-mail (.eml), PDF výpis, .txt, import .json — aj viac naraz')}
        ${row('paste', '📋', 'Vložiť zo schránky', 'Skopírovaný text bankovej notifikácie')}
        ${row('paste-manual', '✍️', 'Vložiť text ručne')}
      </div>

      <div class="section-title">iPhone</div>
      <div class="glass list settings-group">
        ${row('guide', '⚡', 'Automatizácia cez Skratky', 'Nová platba z mailu jedným ťuknutím')}
        ${row('install', '📲', 'Pridať na plochu', 'Appka bez lišty prehliadača')}
      </div>

      <div class="section-title">Appka</div>
      <div class="glass list settings-group">
        ${row('look', '🎨', 'Vzhľad', (LOOKS.find(l => l.id === (store.state.settings.look || '')) || LOOKS[0]).name)}
        <button type="button" class="list-row" role="switch" id="set-haptics" aria-checked="${store.state.settings.haptics !== false}">
          <span class="list-row__icon" style="--c:#8e8e93">📳</span>
          <span class="list-row__main"><span class="list-row__title">Haptická odozva</span><span class="list-row__sub">Jemné ťuknutia pri ovládaní (iPhone s iOS 18+, Android)</span></span>
          <span class="switch" aria-hidden="true"></span>
        </button>
        ${row('budget', '🎯', 'Mesačný rozpočet', Number(store.state.settings.budget) ? fmtShort(store.state.settings.budget) : 'Nenastavený')}
        ${row('accounts', '🏦', 'Stav účtov a hotovosti', accountsSummary(ACCOUNT_IDS) ? `Spolu ${fmt(accountsSummary(ACCOUNT_IDS).total)}` : 'Nezadané')}
      </div>

      <div class="section-title">Pravidlá</div>
      <div class="glass list settings-group">
        ${row('rules', '🧠', 'Naučené pravidlá', plural(rules, 'pravidlo', 'pravidlá', 'pravidiel'))}
      </div>

      <div class="section-title">Dáta · ${plural(n, 'transakcia', 'transakcie', 'transakcií')}</div>
      <div class="glass list settings-group">
        ${row('export-xlsx', '📊', 'Export do Excelu / CSV', 'Týždeň, mesiac, rok alebo celkovo')}
        ${row('export', '💾', 'Exportovať zálohu (JSON)', 'Na obnovenie dát v appke')}
        ${row('restore', '♻️', 'Obnoviť zo zálohy')}
        ${row('demo', '🧪', 'Načítať ukážkové dáta')}
        ${row('wipe', '🗑️', '<span style="color:var(--red)">Vymazať všetky dáta</span>')}
      </div>
      <p class="muted small" style="margin:16px 4px 0;text-align:center">Dáta sú uložené len v tomto zariadení (LocalStorage).<br>Nikam sa neposielajú.<br>Verzia ${APP_VERSION}</p>`,
    onMount(sheet, close) {
      $('#set-haptics', sheet).addEventListener('click', e => {
        const on = e.currentTarget.getAttribute('aria-checked') !== 'true';
        store.setSetting('haptics', on);
        e.currentTarget.setAttribute('aria-checked', String(on));
        if (on) haptic('success');
      });
      sheet.addEventListener('click', e => {
        const b = e.target.closest('[data-action]');
        if (!b) return;
        const a = b.dataset.action;
        if (a === 'look') openLookSheet();
        else if (a === 'gmail') openGmailSheet();
        else if (a === 'budget') openBudgetSheet();
        else if (a === 'accounts') openAccountsSheet();
        else if (a === 'import') { close(); $('#file-input').click(); }
        else if (a === 'paste') { close(); pasteFromClipboard(); }
        else if (a === 'paste-manual') openPasteSheet();
        else if (a === 'guide') openGuide();
        else if (a === 'install') openInstallGuide();
        else if (a === 'rules') openRules();
        else if (a === 'export') exportBackup();
        else if (a === 'export-xlsx') openExportSheet();
        else if (a === 'restore') { $('#backup-input').click(); }
        else if (a === 'demo') { loadDemo(); close(); }
        else if (a === 'wipe') {
          // Potvrdenie druhým ťuknutím (bez natívneho confirm(), ktorý niektoré prostredia blokujú)
          if (b.dataset.armed) { store.reset(); close(); toast('Všetko vymazané'); return; }
          b.dataset.armed = '1';
          $('.list-row__title', b).innerHTML = '<span style="color:var(--red)">Ťukni znova — vymaže sa všetko</span>';
          setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; $('.list-row__title', b).innerHTML = '<span style="color:var(--red)">Vymazať všetky dáta</span>'; } }, 4000);
        }
      });
    },
  });
}

function openPasteSheet(initial = '') {
  openSheet({
    title: 'Vložiť text',
    html: `
      <p class="muted small" style="margin:0 4px 10px">Vlož text bankovej notifikácie, SMS alebo riadky z výpisu. Suma, obchodník a dátum sa rozpoznajú automaticky.</p>
      <textarea class="input" id="paste-text" placeholder="Platba kartou u obchodníka LIDL vo výške 23,40 EUR…">${esc(initial)}</textarea>
      <button class="btn btn--primary btn--block" style="margin-top:12px" id="paste-go">Rozpoznať platby</button>`,
    onMount(sheet, close) {
      $('#paste-go', sheet).addEventListener('click', () => {
        const text = $('#paste-text', sheet).value;
        if (!text.trim()) return;
        if (importParsed(parseText(text, 'text'))) close();
      });
    },
  });
}

function openRules() {
  const rules = store.rules();
  openSheet({
    title: 'Naučené pravidlá',
    html: rules.length ? `
      <p class="muted small" style="margin:0 4px 10px">Vznikajú automaticky pri každom schválení. Nová platba od rovnakého obchodníka dostane rovnakú kategóriu.</p>
      <div class="glass list" id="rules-list">
        ${rules.map(([k, c]) => `
          <div class="list-row">
            <span class="list-row__icon" style="--c:${CAT[c].color}">${CAT[c].icon}</span>
            <span class="list-row__main"><span class="list-row__title">${esc(k)}</span><span class="list-row__sub">${esc(CAT[c].name)}</span></span>
            <button class="btn btn--sm btn--danger" data-rule="${esc(k)}">Zmazať</button>
          </div>`).join('')}
      </div>` : `<div class="empty" style="padding:20px"><p>Zatiaľ žiadne pravidlá. Schváľ prvú platbu a appka si ju zapamätá.</p></div>`,
    onMount(sheet) {
      sheet.addEventListener('click', e => {
        const b = e.target.closest('[data-rule]');
        if (!b) return;
        store.deleteRule(b.dataset.rule);
        b.closest('.list-row').remove();
      });
    },
  });
}

function appBaseURL() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

function openGuide() {
  const base = appBaseURL();
  openSheet({
    title: 'iOS Skratky',
    html: `
      <div class="glass guide">
        <p><b>Cieľ:</b> keď ti príde mail od banky, platba sa sama pripraví a v appke ju schváliš jedným ťuknutím.</p>
        <div class="note"><b>Používaš Gmail?</b> Jednoduchšie je <b>⚙️ → Automatický import z Gmailu</b>. Funguje bez Skratiek a bez ťukania: platby čakajú v appke hneď, ako ju otvoríš.</div>
        <div class="note"><b>Prečo nie <code>financie://</code>?</b> iOS nedovoľuje webovým appkám registrovať vlastnú URL schému. Rovnakú úlohu plní tento https odkaz s parametrami — funguje identicky, a ak appku raz zabalíš do natívneho obalu, parametre ostanú rovnaké.</div>
      </div>

      <div class="section-title">Spôsob A · Cez schránku (odporúčané)</div>
      <div class="glass guide">
        <p class="muted small" style="margin-bottom:10px">Funguje aj s appkou pridanou na plochu (tá má vlastné úložisko oddelené od Safari).</p>
        <ol>
          <li>Otvor <b>Skratky → Automatizácia → +</b> → <b>E-mail</b>.</li>
          <li><b>Odosielateľ:</b> adresa notifikácií tvojej banky. Voliteľne <b>Predmet obsahuje</b>: „platba“ alebo „transakcia“. Zvoľ <b>Spustiť okamžite</b>.</li>
          <li>Pridaj akciu <b>Kopírovať do schránky</b> a ako vstup zvoľ <b>Vstup skratky</b> (ťukni na premennú → <i>Obsah</i>/<i>Telo</i>).</li>
          <li>Pridaj akciu <b>Zobraziť upozornenie</b>: „Nová platba — otvor Financie“.</li>
          <li>V appke ťukni na <b>📋 Vložiť</b> v inboxe → karta je pripravená → <b>Schváliť</b>.</li>
        </ol>
      </div>

      <div class="section-title">Spôsob B · Priamy odkaz</div>
      <div class="glass guide">
        <p class="muted small" style="margin-bottom:10px">Plne automatické, ale iOS otvára odkazy v Safari — používaj potom appku v Safari (záložka), nie z plochy.</p>
        <ol>
          <li>Automatizácia <b>E-mail</b> ako vyššie.</li>
          <li>Akcia <b>Text</b> → vlož <b>Vstup skratky</b> (Telo).</li>
          <li>Akcia <b>Kódovať URL</b> (URL Encode).</li>
          <li>Akcia <b>Otvoriť URL</b> s textom:<code class="code">${esc(base)}?import=1&amp;text=[Kódovaný text]</code></li>
        </ol>
        <p class="small muted" style="margin-top:6px">Alebo, ak si sumu vytiahneš sám (akcia <i>Zhodovať text</i>):</p>
        <code class="code">${esc(base)}?add=1&amp;amount=-12.50&amp;merchant=Lidl&amp;date=${todayISO()}</code>
      </div>

      <div class="section-title">Podporované parametre</div>
      <div class="glass guide small">
        <p><code>add=1</code> + <code>amount</code> (záporná = výdavok), <code>merchant</code>, <code>date</code> (YYYY-MM-DD), <code>note</code>, <code>type=income|expense</code>, <code>category</code> (napr. <code>groceries</code>) → platba ide do inboxu (s kategóriou rovno do štatistík).</p>
        <p style="margin-top:8px"><code>import=1&amp;text=…</code> → text sa rozparsuje ako notifikácia.<br><code>import=clipboard</code> → appka ponúkne vloženie zo schránky.<br><code>tab=overview|tx|inbox</code> → otvorí daný tab.</p>
        <p style="margin-top:8px" class="muted">Kategórie: ${CATEGORIES.map(c => `<code>${c.id}</code>`).join(' ')}</p>
      </div>
      <button class="btn btn--block" style="margin-top:14px" id="copy-base">Kopírovať adresu appky</button>`,
    onMount(sheet) {
      $('#copy-base', sheet).addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(base); toast('Adresa skopírovaná'); }
        catch { toast(base); }
      });
    },
  });
}

function openInstallGuide() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  openSheet({
    title: 'Pridať na plochu',
    html: `<div class="glass guide">${standalone
      ? '<p>✅ Appka už beží ako samostatná aplikácia z plochy.</p>'
      : `<ol>
          <li>Otvor túto stránku v <b>Safari</b>.</li>
          <li>Ťukni na <b>Zdieľať</b> <span aria-hidden="true">(štvorec so šípkou)</span>.</li>
          <li>Zvoľ <b>Pridať na plochu</b> a potvrď.</li>
        </ol>
        <div class="note">Appka potom beží na celú obrazovku, funguje offline a má vlastnú ikonu.</div>`}</div>`,
  });
}

/* =========================================================================
 *  Export do Excelu / CSV
 * ========================================================================= */
const exportPrefs = { kind: 'month', anchor: null, format: 'xlsx', pending: true };

function openExportSheet(preset = {}) {
  Object.assign(exportPrefs, preset);
  exportPrefs.anchor ??= todayISO();
  const seg = (name, options, value) => `
    <div class="segmented segmented--${options.length}" role="tablist">
      ${options.map(([v, label]) => `<button type="button" data-${name}="${v}" class="${v === value ? 'is-active' : ''}">${label}</button>`).join('')}
    </div>`;

  openSheet({
    title: 'Export',
    html: `<div id="export-body"></div>`,
    onMount(sheet, close) {
      const body = $('#export-body', sheet);
      const draw = () => {
        const p = exportPrefs;
        const range = periodRange(p.kind, p.anchor);
        const data = collect(range, { includePending: p.pending });
        const s = data.summary;
        const atEnd = p.kind !== 'all' && range.to >= todayISO();
        body.innerHTML = `
          <div class="field__label">Obdobie</div>
          ${seg('kind', [['week', 'Týždeň'], ['month', 'Mesiac'], ['year', 'Rok'], ['all', 'Celkovo']], p.kind)}
          ${p.kind === 'all' ? '' : `
            <div class="month-nav">
              <button class="icon-btn" data-shift="-1" aria-label="Predchádzajúce obdobie"><svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg></button>
              <div class="month-nav__label">${esc(range.label)}</div>
              <button class="icon-btn" data-shift="1" aria-label="Ďalšie obdobie" ${atEnd ? 'disabled style="opacity:.3"' : ''}><svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg></button>
            </div>`}

          <div class="glass guide" style="margin-bottom:14px">
            <div style="display:flex;justify-content:space-between;gap:12px"><span class="muted">Transakcií</span><b class="num">${data.rows.length}</b></div>
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:4px"><span class="muted">Príjmy</span><b class="num pos">${fmt(s.income)}</b></div>
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:4px"><span class="muted">Výdavky</span><b class="num">${fmt(s.expenses)}</b></div>
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:4px"><span class="muted">Investície</span><b class="num">${fmt(s.invest)}</b></div>
            <div style="display:flex;justify-content:space-between;gap:12px;margin-top:4px"><span class="muted">Zostatok</span><b class="num ${s.balance >= 0 ? 'pos' : ''}">${fmtSigned(s.balance)}</b></div>
            ${data.pending ? `<p class="small muted" style="margin-top:8px">⚡ ${plural(data.pending, 'platba čaká', 'platby čakajú', 'platieb čaká')} na schválenie — v súbore budú so stavom „Čaká“, do súhrnu sa nerátajú.</p>` : ''}
          </div>

          <div class="field__label">Platby</div>
          ${seg('pending', [['1', 'Všetky'], ['0', 'Len schválené']], p.pending ? '1' : '0')}

          <div class="field__label">Formát</div>
          ${seg('format', [['xlsx', 'Excel (.xlsx)'], ['csv', 'CSV']], p.format)}
          <p class="small muted" style="margin:-4px 4px 14px">${p.format === 'xlsx'
            ? 'Hárky: Transakcie (s filtrom a súčtami), Súhrn podľa kategórií, Po mesiacoch.'
            : 'Jeden zoznam transakcií. Otvorí sa v Exceli, Numbers aj Google Tabuľkách.'}</p>

          <button class="btn btn--primary btn--block btn--approve" id="export-go" ${data.rows.length ? '' : 'disabled'}>
            ${data.rows.length ? `Exportovať ${plural(data.rows.length, 'transakciu', 'transakcie', 'transakcií')}` : 'V tomto období nie sú platby'}
          </button>`;
      };
      draw();

      body.addEventListener('click', async e => {
        const t = e.target.closest('button');
        if (!t) return;
        const p = exportPrefs;
        if (t.dataset.kind) { p.kind = t.dataset.kind; p.anchor = todayISO(); draw(); }
        else if (t.dataset.shift) { p.anchor = shiftPeriod(p.kind, p.anchor, +t.dataset.shift); draw(); }
        else if (t.dataset.pending) { p.pending = t.dataset.pending === '1'; draw(); }
        else if (t.dataset.format) { p.format = t.dataset.format; draw(); }
        else if (t.id === 'export-go') {
          t.disabled = true;
          t.textContent = 'Pripravujem súbor…';
          try {
            const range = periodRange(p.kind, p.anchor);
            const data = collect(range, { includePending: p.pending });
            const blob = p.format === 'xlsx' ? await buildXlsx(data) : buildCsv(data);
            const result = await deliver(blob, fileName(range, p.format));
            if (result !== 'cancelled') { close(); toast(result === 'shared' ? '📊 Export pripravený' : '📊 Súbor stiahnutý'); }
            else draw();
          } catch (err) {
            toast(err.message || 'Export sa nepodaril');
            draw();
          }
        }
      });
    },
  });
}

/* =========================================================================
 *  Import
 * ========================================================================= */
function importParsed(items, { goToInbox = true } = {}) {
  if (!items.length) {
    toast('Nenašiel som žiadnu sumu. Skús iný text alebo pridaj ručne.', { label: 'Pridať', fn: () => openAddSheet() });
    return false;
  }
  const { added, skipped } = store.addTransactions(items);
  if (!added) { toast(skipped ? 'Tieto platby už v appke sú' : 'Nič nové na import'); return true; }
  toast(`${plural(added, 'nová platba', 'nové platby', 'nových platieb')} na schválenie${skipped ? ` · ${skipped} duplicitných preskočených` : ''}`);
  if (goToInbox) setTab('inbox');
  return true;
}

/**
 * Súbor pripravený na import (napr. súhrny z Excelu):
 * { "financieImport": 1, "label": "…", "transactions": [{ date, amount, merchant, category, note, oneOff }] }
 * Položky s kategóriou sa rovno schvália. Opakovaný import nevytvorí duplicity.
 */
function importPrepared(data) {
  const list = (data.transactions || []).map(t => ({
    ...t,
    source: t.source || 'excel',
    status: CAT[t.category] ? 'approved' : 'pending',
  }));
  // Položky s vlastným ID (výpis z banky) sa kontrolujú len podľa ID — rovnaké platby v ten istý deň sú legitímne
  const withIds = list.length > 0 && list.every(t => t.id);
  const { added, skipped } = store.addTransactions(list, { dedupe: !withIds });
  toast(added
    ? `📥 Importované: ${plural(added, 'položka', 'položky', 'položiek')}${data.label ? ` · ${data.label}` : ''}${skipped ? ` (${skipped} už v appke boli)` : ''}`
    : 'Tieto položky už v appke sú');
  if (added) { ui.month = list.map(t => t.date).sort().pop().slice(0, 7); setTab('overview'); }
}

async function importFiles(files) {
  const all = [];
  const errors = [];
  for (const f of files) {
    try {
      if (/\.json$/i.test(f.name) || f.type === 'application/json') {
        const data = JSON.parse(await f.text());
        if (data?.financieImport) { importPrepared(data); continue; }
        if (Array.isArray(data?.transactions)) throw new Error('Toto je záloha appky. Použi ⚙️ → Obnoviť zo zálohy.');
        throw new Error('Neznámy formát JSON.');
      }
      all.push(...await parseFile(f));
    } catch (e) { errors.push(`${f.name}: ${e.message}`); }
  }
  if (errors.length) { toast(errors[0]); return; }
  if (!all.length && files.some(f => /\.json$/i.test(f.name))) return;
  importParsed(all);
}

async function pasteFromClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    if (!text?.trim()) { toast('Schránka je prázdna'); return; }
    importParsed(parseText(text, 'clipboard'));
  } catch {
    openPasteSheet(); // prehliadač nepovolil čítanie → ručné vloženie (dlhé podržanie → Vložiť)
  }
}

function exportBackup() {
  const blob = new Blob([store.exportJSON()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `financie-zaloha-${todayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function loadDemo() {
  const d = n => { const x = new Date(); x.setDate(x.getDate() - n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
  const approved = [];
  for (let m = 0; m < 4; m++) {
    const o = m * 30;
    approved.push(
      { date: d(o + 9), amount: 2150, merchant: 'Mzda ACME s.r.o.', category: 'income' },
      { date: d(o + 7), amount: -650, merchant: 'Nájomné byt', category: 'housing' },
      { date: d(o + 6), amount: -84.2, merchant: 'ZSE Energia', category: 'housing' },
      { date: d(o + 5), amount: -13.99, merchant: 'Netflix.com', category: 'subs' },
      { date: d(o + 5), amount: -11.99, merchant: 'Spotify', category: 'subs' },
      { date: d(o + 4), amount: -300, merchant: 'Finax ETF', category: 'invest' },
      { date: d(o + 3), amount: -(62 + m * 7.3), merchant: 'Lidl Bratislava', category: 'groceries' },
      { date: d(o + 2), amount: -(48 + m * 4.1), merchant: 'Kaufland', category: 'groceries' },
      { date: d(o + 12), amount: -(55 + m * 3), merchant: 'Slovnaft', category: 'transport' },
      { date: d(o + 14), amount: -(38.5 + m * 6), merchant: 'Bistro Na rohu', category: 'fun' },
      { date: d(o + 16), amount: -(22.9 + m * 2), merchant: 'Wolt', category: 'fun' },
      { date: d(o + 18), amount: -(41.3 + m * 5), merchant: 'Tesco', category: 'groceries' },
    );
  }
  const res = store.addTransactions(approved.map(t => ({ ...t, source: 'demo' })));
  const catOf = Object.fromEntries(approved.map(a => [a.merchant, a.category]));
  store.approveMany(res.items.map(t => [t.id, catOf[t.merchant]]));
  store.addTransactions([
    { date: d(0), amount: -27.45, merchant: 'Lidl Bratislava', source: 'eml' },
    { date: d(0), amount: -4.2, merchant: 'Starbucks Eurovea', source: 'eml' },
    { date: d(1), amount: -60, merchant: 'Shell Senec', source: 'eml' },
    { date: d(1), amount: -9.99, merchant: 'Apple.com/bill', source: 'eml' },
    { date: d(2), amount: -35, merchant: 'PAYPAL *NEZNAMY', source: 'pdf' },
  ]);
  toast('Ukážkové dáta načítané');
  setTab('inbox');
}

/* =========================================================================
 *  Deep linky  (https://…/?add=1&amount=… , ?import=1&text=… , financie://add?…)
 * ========================================================================= */
export function handleLink(href) {
  let url;
  try { url = new URL(href, location.href); } catch { return false; }
  const p = url.searchParams;
  // Podpora pre budúci natívny obal: financie://add?amount=… → action = "add"
  const nativeAction = url.protocol === 'financie:' ? (url.hostname || url.pathname.replace(/^\/+/, '')) : '';
  const action = nativeAction || (p.has('add') ? 'add' : p.has('import') ? 'import' : '');

  if (p.get('tab')) setTab(p.get('tab'));

  if (action === 'add') {
    const raw = String(p.get('amount') || '').replace(/\s/g, '').replace(',', '.').replace('−', '-');
    let amount = parseFloat(raw);
    const merchant = (p.get('merchant') || p.get('m') || '').trim();
    if (!Number.isFinite(amount) || amount === 0) {
      openAddSheet({ merchant, source: 'shortcut' });
      return true;
    }
    const type = (p.get('type') || '').toLowerCase();
    if (type === 'income' || type === 'in') amount = Math.abs(amount);
    else if (type === 'expense' || type === 'out' || !/^[+-]/.test(raw)) amount = raw.startsWith('+') ? Math.abs(amount) : -Math.abs(amount);
    const { items, skipped } = store.addTransactions([{
      amount, merchant: merchant || 'Platba zo Skratky',
      date: /^\d{4}-\d{2}-\d{2}$/.test(p.get('date') || '') ? p.get('date') : todayISO(),
      note: p.get('note') || '', source: 'shortcut',
    }]);
    const cat = p.get('category');
    if (items[0] && CAT[cat]) { store.approve(items[0].id, cat); toast(`${CAT[cat].icon} Platba pridaná a zaradená`); }
    else if (items[0]) { ui.focusId = items[0].id; setTab('inbox'); toast('Nová platba čaká na schválenie'); }
    else if (skipped) toast('Táto platba už v appke je');
    return true;
  }

  if (action === 'import') {
    const text = p.get('text') || p.get('body') || '';
    const mode = p.get('import');
    if (text) importParsed(parseText(text, 'shortcut'));
    else if (mode === 'clipboard') {
      setTab('inbox');
      openSheet({
        title: 'Nová platba',
        html: `<p class="muted" style="margin:0 4px 14px">Skratka skopírovala notifikáciu do schránky. Ťukni pre vloženie:</p>
               <button class="btn btn--primary btn--block btn--approve" id="clip-go">📋 Vložiť zo schránky</button>`,
        onMount(sheet, close) { $('#clip-go', sheet).addEventListener('click', () => { close(); pasteFromClipboard(); }); },
      });
    } else openSettings();
    return true;
  }
  return false;
}

function consumeLaunchURL() {
  const handled = handleLink(location.href);
  if (handled || location.search) {
    // vyčisti URL, aby refresh neimportoval znova
    history.replaceState(null, '', location.pathname);
  }
}

/* =========================================================================
 *  Automatický import z Gmailu (cez Google Apps Script v účte používateľa)
 * ========================================================================= */
const GMAIL_THROTTLE_MS = 60_000;
const GMAIL_SCRIPT_URL = 'https://github.com/gregorihnat01-bot/financie/blob/main/apps-script/Code.gs';
let gmailBusy = false;
let gmailLastAttempt = 0;

const gmailConnected = () => Boolean(store.state.settings.gmailUrl && store.state.settings.gmailToken);

function relTime(ms) {
  if (!ms) return 'ešte nikdy';
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'práve teraz';
  if (min < 60) return `pred ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `pred ${h} h`;
  return dayFmt.format(new Date(ms));
}
const gmailLastText = () => store.state.settings.gmailError
  ? `⚠️ ${store.state.settings.gmailError}`
  : `kontrola ${relTime(store.state.settings.gmailLastOk)}`;

function gmailStatusLine() {
  if (!gmailConnected()) return '';
  return `<p class="muted small" style="margin-top:14px">📬 Gmail · ${esc(gmailLastText())} · v${APP_VERSION}</p>`;
}

/**
 * Rozdelí odkaz "https://script.google.com/macros/s/…/exec?token=…" na adresu a kľúč.
 * Kľúč môže chýbať, ak ho už poznáme (napr. z /dev odkazu vloženého predtým).
 */
function parseGmailLink(input) {
  const raw = String(input).trim().match(/https:\/\/script\.google\S+/)?.[0];
  let u;
  try { u = new URL(raw); } catch { throw new Error('Toto nie je platný odkaz zo script.google.com.'); }
  if (!/^script\.google(usercontent)?\.com$/.test(u.hostname)) throw new Error('Odkaz musí byť zo script.google.com.');
  const token = u.searchParams.get('token') || '';
  u.searchParams.delete('token');
  u.hash = '';
  return { url: u.toString(), token, isDev: u.pathname.endsWith('/dev'), isExec: u.pathname.endsWith('/exec') };
}

/**
 * JSONP: odpoveď sa načíta ako <script>, takže na ňu neplatia CORS pravidlá.
 * Ak skript ešte nepozná ?callback= (stará verzia), zlyhá hneď a použije sa fetch.
 */
function jsonp(url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const name = `__financieCb${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    const el = document.createElement('script');
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      delete window[name];
      el.remove();
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, new Error('timeout')), timeoutMs);
    window[name] = data => finish(resolve, data);
    el.onerror = () => finish(reject, new Error('jsonp-error'));
    el.onload = () => setTimeout(() => finish(reject, new Error('jsonp-no-callback')), 50);
    el.src = `${url}&callback=${name}`;
    document.head.appendChild(el);
  });
}

async function fetchGmail(cfg, after) {
  const base = `${cfg.gmailUrl}${cfg.gmailUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(cfg.gmailToken)}&after=${after}&_=${Date.now()}`;
  let jsonpWhy = '';
  try {
    const data = await jsonp(base);
    if (data && data.ok) return data;
    if (data && data.error === 'unauthorized') throw new Error('Nesprávny kľúč. Skopíruj odkaz z protokolu znova.');
    jsonpWhy = data?.error || 'prázdna odpoveď';
  } catch (e) {
    if (e.message.startsWith('Nesprávny')) throw e;
    jsonpWhy = {
      'jsonp-no-callback': 'skript je stará verzia (Deploy → New version)',
      'jsonp-error': 'Google vrátil chybovú stránku',
      timeout: 'bez odpovede',
    }[e.message] || e.message;
  }
  try {
    return await fetchGmailPlain(cfg, after);
  } catch (e) {
    // Diagnostika pre ladenie: ktorý spôsob zlyhal a prečo
    throw new Error(`${e.message} [JSONP: ${jsonpWhy}]`);
  }
}

async function fetchGmailPlain(cfg, after) {
  const sep = cfg.gmailUrl.includes('?') ? '&' : '?';
  // _= mení adresu pri každom volaní (namiesto cache: 'no-store', kvôli ktorému Safari pridáva hlavičky
  // a Google takú požiadavku odmietne cez CORS)
  const url = `${cfg.gmailUrl}${sep}token=${encodeURIComponent(cfg.gmailToken)}&after=${after}&_=${Date.now()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', credentials: 'omit' });
    if (!res.ok) throw new Error(`Skript vrátil chybu ${res.status}`);
    let data;
    try { data = await res.json(); }
    catch { throw new Error('Skript nevracia dáta. Je nasadený s prístupom „Ktokoľvek“?'); }
    if (!data.ok) throw new Error(data.error === 'unauthorized' ? 'Nesprávny kľúč. Skopíruj odkaz z protokolu znova.' : data.error || 'Neznáma chyba skriptu');
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Gmail skript neodpovedá. Skús to o chvíľu.');
    // Google pri chybe vráti HTML stránku bez CORS hlavičiek → prehliadač hlási len TypeError
    if (e instanceof TypeError) throw new Error(navigator.onLine ? 'Skript nevrátil dáta. Otvor „Otestovať v Safari“ v nastaveniach Gmailu.' : 'Si offline.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Stiahne nové notifikácie, rozparsuje ich tým istým parserom ako import EML a pridá do inboxu. */
async function syncGmail({ manual = false } = {}) {
  const cfg = store.state.settings;
  if (!gmailConnected()) { if (manual) openGmailSheet(); return null; }
  if (gmailBusy) return null;
  if (!manual && Date.now() - gmailLastAttempt < GMAIL_THROTTLE_MS) return null;
  gmailBusy = true;
  gmailLastAttempt = Date.now();
  if (manual) toast('Kontrolujem Gmail…');
  try {
    // 2 dni prekryv kvôli oneskoreným mailom; duplicity stráži zoznam ID správ
    const after = cfg.gmailLastSync ? cfg.gmailLastSync - 2 * 86400 : 0;
    const data = await fetchGmail(cfg, after);
    const seen = new Set(cfg.gmailSeen || []);
    const parsed = [];
    for (const item of data.items || []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      parsed.push(...extractTransactions(`${item.subject}\n${item.text}`, {
        source: 'gmail', subject: item.subject, fallbackDate: String(item.date).slice(0, 10),
      }));
    }
    const { added } = parsed.length ? store.addTransactions(parsed) : { added: 0 };
    store.setSettings({ gmailLastSync: data.now, gmailSeen: [...seen].slice(-500), gmailLastOk: Date.now(), gmailError: '' });
    if (added) toast(`📬 ${plural(added, 'nová platba', 'nové platby', 'nových platieb')} z Gmailu`);
    else if (manual) toast('Žiadne nové platby');
    return added;
  } catch (e) {
    store.setSetting('gmailError', e.message);
    if (manual) toast(e.message);
    return null;
  } finally {
    gmailBusy = false;
  }
}

function openGmailSheet() {
  const s = store.state.settings;
  const connected = gmailConnected();
  openSheet({
    title: 'Import z Gmailu',
    html: `
      <div class="glass guide">
        ${connected
          ? `<p><b>✅ Pripojené.</b> Nové platby sa načítajú pri každom otvorení appky.</p>
             <p class="muted small" style="margin-top:6px">${esc(gmailLastText())}</p>`
          : `<p>Malý skript vo <b>tvojom</b> Google účte číta notifikácie banky. Appka si ich pri otvorení stiahne a platby čakajú v inboxe na schválenie.</p>`}
      </div>

      <label class="field" style="margin-top:14px">
        <span class="field__label" id="gmail-label">${s.gmailPendingToken && !connected
          ? '✓ Kľúč mám. Teraz vlož Web app URL (končí na /exec)'
          : 'Odkaz z Apps Scriptu (s ?token=…)'}</span>
        <input class="input" id="gmail-link" type="url" autocomplete="off" autocapitalize="off" spellcheck="false"
          placeholder="https://script.google.com/macros/s/…/exec?token=…"
          value="${connected ? esc(`${s.gmailUrl}${s.gmailUrl.includes('?') ? '&' : '?'}token=${s.gmailToken}`) : ''}">
      </label>
      <button class="btn btn--primary btn--block" id="gmail-save">${connected ? 'Uložiť a skontrolovať' : 'Pripojiť'}</button>
      ${connected ? `
        <div class="row" style="margin-top:10px">
          <button class="btn" id="gmail-now">↻ Skontrolovať teraz</button>
          <button class="btn btn--danger" id="gmail-off">Odpojiť</button>
        </div>
        <a class="btn btn--block" style="margin-top:10px;text-decoration:none" target="_blank" rel="noopener"
           href="${esc(`${s.gmailUrl}${s.gmailUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(s.gmailToken)}&after=${Math.floor(Date.now() / 1000) - 86400}`)}">🔍 Otestovať v Safari</a>
        <div class="glass guide small" style="margin-top:10px">
          <p><b>Čo má Safari ukázať:</b> text začínajúci <code>{"ok":true</code>, vtedy je všetko v poriadku.</p>
          <ul style="padding-left:18px;margin-top:6px">
            <li><b>Prihlásenie do Google / „nemáte prístup“:</b> nasadenie nemá prístup <b>Ktokoľvek</b> (Anyone).</li>
            <li><b>„Script function not found: doGet“:</b> nasadil si verziu bez kódu. Daj Deploy → Manage deployments → ✏️ → Version: <b>New version</b> → Deploy.</li>
            <li><b>„Authorization is required“ / chyba Gmailu:</b> v editore spusti funkciu <b>setup</b> a povoľ prístup.</li>
            <li><b>{"ok":false,"error":"unauthorized"}:</b> zlý kľúč, vlož odkaz z protokolu znova.</li>
          </ul>
        </div>` : ''}

      <div class="section-title">Nastavenie (raz, cca 5 minút — najľahšie na počítači)</div>
      <div class="glass guide">
        <ol>
          <li>Otvor <b>script.google.com</b> → <b>Nový projekt</b>.</li>
          <li>Obsah súboru <code>Code.gs</code> nahraď skriptom z GitHubu:
            <code class="code">${esc(GMAIL_SCRIPT_URL)}</code>
            a ulož (⌘S / Ctrl+S).</li>
          <li><b>Nasadiť → Nové nasadenie</b> → ozubené koliesko → <b>Webová aplikácia</b>.<br>
            Spustiť ako: <b>Ja</b> · Kto má prístup: <b>Ktokoľvek</b> → <b>Nasadiť</b>.</li>
          <li>Povoľ prístup ku Gmailu. Google ukáže varovanie „neoverená aplikácia“, lebo skript je tvoj vlastný: <b>Rozšírené → Prejsť na projekt</b>.</li>
          <li>Hore vyber funkciu <b>setup</b> → <b>Spustiť</b>. V <b>Protokole vykonávania</b> sa objaví riadok <i>ODKAZ PRE APPKU</i>. Vlož ho sem vyššie → <b>Pripojiť</b>.</li>
          <li>Ak odkaz končí na <code>/dev</code>, appka si z neho vezme kľúč. Potom v Apps Scripte otvor <b>Deploy → Manage deployments</b>, skopíruj <b>Web app URL</b> (končí na <code>/exec</code>) a vlož ju sem tiež.</li>
        </ol>
        <div class="note"><b>Bezpečnosť:</b> skript Gmail iba číta, a len maily od banky (ČSOB <code>info@servis.csob.sk</code>). Odkaz s kľúčom nikomu neposielaj. Ak unikne, spusti v skripte <code>resetToken</code>.</div>
      </div>`,
    onMount(sheet, close) {
      $('#gmail-save', sheet).addEventListener('click', async () => {
        const input = $('#gmail-link', sheet);
        let link;
        try { link = parseGmailLink(input.value); }
        catch (e) { toast(e.message); return; }
        const token = link.token || store.state.settings.gmailPendingToken || store.state.settings.gmailToken;
        if (link.isDev || !link.isExec) {
          // /dev odkaz funguje len v editore — kľúč si ale zapamätáme
          if (link.token) store.setSetting('gmailPendingToken', link.token);
          input.value = '';
          input.placeholder = 'https://script.google.com/macros/s/…/exec';
          $('#gmail-label', sheet).textContent = token
            ? '✓ Kľúč mám. Teraz vlož Web app URL (končí na /exec)'
            : 'Vlož Web app URL (končí na /exec) aj s ?token=…';
          toast('Tento odkaz končí na /dev. V Apps Scripte: Deploy → Manage deployments → skopíruj Web app URL.');
          return;
        }
        if (!token) { toast('Chýba kľúč. Vlož celý riadok z protokolu (s ?token=…).'); return; }
        const cfg = { gmailUrl: link.url, gmailToken: token, gmailPendingToken: '' };
        const changed = cfg.gmailUrl !== s.gmailUrl || cfg.gmailToken !== s.gmailToken;
        store.setSettings({ ...cfg, ...(changed ? { gmailLastSync: 0, gmailError: '' } : {}) });
        close();
        const added = await syncGmail({ manual: true });
        if (added !== null) setTab('inbox');
      });
      $('#gmail-now', sheet)?.addEventListener('click', () => { close(); syncGmail({ manual: true }); });
      $('#gmail-off', sheet)?.addEventListener('click', () => {
        store.setSettings({ gmailUrl: '', gmailToken: '', gmailLastSync: 0, gmailError: '' });
        close();
        toast('Gmail odpojený');
      });
    },
  });
}

/* =========================================================================
 *  Vzhľady (prepínač na porovnanie). Zoznam musí sedieť s LOOKS v index.html.
 * ========================================================================= */
const LOOKS = [
  { id: '', name: 'Pôvodný', desc: 'Čierna OLED, sklenené karty, zelená', sw: ['#000', '#1c1c1e', '#30d158'] },
  { id: 'blocek', name: 'Bloček', desc: 'Pokladničný bloček: papier, strojové písmo, prerušované čiary', sw: ['#e9eae6', '#fbfbf8', '#161616'], light: true,
    font: 'IBM+Plex+Mono:wght@400;500;700' },
  { id: 'tabula', name: 'Tabuľa', desc: 'Výsledková tabuľa: grafit, jantárová, veľké úzke číslice', sw: ['#1b1e21', '#2d3237', '#ffb020'],
    font: 'Barlow+Condensed:wght@600;700&family=Barlow:wght@400;500;600' },
  { id: 'plagat', name: 'Plagát', desc: 'Švajčiarsky plagát: biela, čierne linky, červená', sw: ['#ffffff', '#000000', '#e2231a'], light: true,
    font: 'Archivo:wght@400;600;800;900' },
  { id: 'pastel', name: 'Pastel', desc: 'Mäkký a svetlý: mätová, biele zaoblené karty', sw: ['#eaf0ec', '#ffffff', '#1f6f4a'], light: true,
    font: 'Nunito:wght@500;600;700;800' },
  { id: 'zamat', name: 'Zamat', desc: 'Privátne bankovníctvo: lesná zelená, mosadz, pätkové číslice', sw: ['#0e2a22', '#1a4134', '#c9a24f'],
    font: 'Fraunces:opsz,wght@9..144,500;9..144,600&family=Figtree:wght@400;500;600' },
];
const launchLook = document.documentElement.getAttribute('data-look') || '';

function applyLook(id, { save = true } = {}) {
  const look = LOOKS.find(l => l.id === id) || LOOKS[0];
  const root = document.documentElement;
  if (look.id) root.setAttribute('data-look', look.id); else root.removeAttribute('data-look');
  let link = document.getElementById('look-font');
  if (look.font) {
    if (!link) { link = document.createElement('link'); link.rel = 'stylesheet'; link.id = 'look-font'; document.head.appendChild(link); }
    const href = `https://fonts.googleapis.com/css2?family=${look.font}&display=swap`;
    if (link.href !== href) link.href = href;
  } else if (link) link.remove();
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', look.sw[0]);
  if (save) store.setSetting('look', look.id);
  renderLookSwitch();
}

/** Plávajúci prepínač: ‹ názov › a zavrieť. Ostáva, kým ho používateľ nezatvorí. */
function renderLookSwitch() {
  let el = document.getElementById('look-switch');
  const show = store.state.settings.lookSwitch !== false;
  document.body.classList.toggle('has-look-switch', show);
  if (!show) { el?.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'look-switch';
    el.className = 'look-switch';
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Prepínač vzhľadu');
    document.body.appendChild(el);
    el.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      const i = LOOKS.findIndex(l => l.id === (store.state.settings.look || ''));
      if (b.dataset.step) applyLook(LOOKS[(i + Number(b.dataset.step) + LOOKS.length) % LOOKS.length].id);
      else if (b.dataset.open) openLookSheet();
      else if (b.dataset.close) { store.setSetting('lookSwitch', false); renderLookSwitch(); toast('Prepínač skrytý. Vzhľad zmeníš v nastaveniach.'); }
    });
  }
  const i = Math.max(0, LOOKS.findIndex(l => l.id === (store.state.settings.look || '')));
  el.innerHTML = `
    <button data-step="-1" aria-label="Predchádzajúci vzhľad"><svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg></button>
    <button data-open="1" class="look-switch__name">${esc(LOOKS[i].name)}<small>${i + 1} z ${LOOKS.length}</small></button>
    <button data-step="1" aria-label="Ďalší vzhľad"><svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg></button>
    <button data-close="1" aria-label="Skryť prepínač"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
}

function openLookSheet() {
  const current = store.state.settings.look || '';
  const statusNote = () => {
    const a = LOOKS.find(l => l.id === launchLook), b = LOOKS.find(l => l.id === (store.state.settings.look || ''));
    return (navigator.standalone && Boolean(a?.light) !== Boolean(b?.light))
      ? '<p class="muted small" style="margin:12px 4px 0">Farba stavového riadka (hodiny, batéria) sa prispôsobí po zatvorení a otvorení appky.</p>' : '';
  };
  openSheet({
    title: 'Vzhľad',
    html: `
      <div class="look-list" role="radiogroup" aria-label="Vzhľad appky">
        ${LOOKS.map(l => `
          <button type="button" class="look-option" role="radio" aria-checked="${l.id === current}" data-look-id="${l.id}">
            <span class="look-option__swatch" aria-hidden="true">${l.sw.map(c => `<i style="background:${c}"></i>`).join('')}</span>
            <span class="look-option__name">${esc(l.name)}</span>
            <span class="look-option__desc">${esc(l.desc)}</span>
          </button>`).join('')}
      </div>
      <button type="button" class="switch-row" role="switch" id="look-switch-toggle" aria-checked="${store.state.settings.lookSwitch !== false}" style="margin-top:14px">
        <span class="switch-row__text"><span>Prepínač na porovnanie</span><span class="switch-row__sub">Šípky nad spodnou lištou na všetkých obrazovkách</span></span>
        <span class="switch" aria-hidden="true"></span>
      </button>
      <div id="look-note">${statusNote()}</div>`,
    onMount(sheet) {
      sheet.addEventListener('click', e => {
        const opt = e.target.closest('[data-look-id]');
        if (opt) {
          applyLook(opt.dataset.lookId);
          $$('[data-look-id]', sheet).forEach(x => x.setAttribute('aria-checked', String(x === opt)));
          $('#look-note', sheet).innerHTML = statusNote();
          return;
        }
        const t = e.target.closest('#look-switch-toggle');
        if (t) {
          const on = t.getAttribute('aria-checked') !== 'true';
          t.setAttribute('aria-checked', String(on));
          store.setSetting('lookSwitch', on);
          renderLookSwitch();
        }
      });
    },
  });
}

/* =========================================================================
 *  Toast
 * ========================================================================= */
let toastTimer = null;
function toast(msg, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="toast__action">${esc(action.label)}</button>` : ''}`;
  if (action) $('.toast__action', el).addEventListener('click', () => { hide(); action.fn(); }, { once: true });
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  const hide = () => el.classList.remove('is-visible');
  toastTimer = setTimeout(hide, action ? 4500 : 2400);
}

/* =========================================================================
 *  Globálne eventy (delegácia — viazané iba raz)
 * ========================================================================= */
function bindEvents() {
  // Jemná haptika pri ťuknutí (schválenie a mazanie majú vlastnú, výraznejšiu)
  document.addEventListener('click', e => {
    const el = e.target.closest('button, .chip, [role="switch"]');
    if (!el || el.disabled) return;
    const a = el.dataset.action;
    if (a === 'approve' || a === 'delete' || el.id === 'edit-delete') return;
    haptic('light');
  }, true);

  $('.tabbar').addEventListener('click', e => {
    const t = e.target.closest('.tab');
    if (t) setTab(t.dataset.tab);
  });
  $('#btn-add').addEventListener('click', () => openAddSheet());
  $('#btn-settings').addEventListener('click', openSettings);

  $('#view-inbox').addEventListener('click', e => {
    const cb = e.target.closest('[data-counter]');
    if (cb) {
      const id = cb.closest('.card')?.dataset.id;
      ui.focusId = id;
      // voľba cieľa zároveň zvolí kategóriu Presun (inak by sa cieľ pri návrhu neuložil)
      store.choose(id, { category: 'transfer', counterAccount: cb.dataset.counter });
      return;
    }
    const b = e.target.closest('[data-action]');
    if (!b) return;
    const card = b.closest('.card');
    const id = card?.dataset.id || b.dataset.id;
    switch (b.dataset.action) {
      case 'approve': approveTx(id, b.dataset.cat, card, 1); break;
      case 'choose': {
        // Krok 1 zo 2: len zvolí kategóriu — platba ostáva v inboxe, kým ju používateľ neschváli
        const tx = store.get(id);
        const patch = { category: b.dataset.cat };
        if (b.dataset.cat === 'transfer' && tx && tx.counterAccount == null) patch.counterAccount = store.suggest({ ...tx, category: 'transfer' }).counterAccount ?? null;
        ui.focusId = id;
        store.choose(id, patch);
        break;
      }
      case 'snooze': flyOut(card, -1); store.snooze(id); toast('Presunuté na koniec frontu'); break;
      case 'edit': openEditSheet(id); break;
      case 'delete': flyOut(card, -1); deleteTx(id); break;
      case 'focus': ui.focusId = id; renderInbox(); window.scrollTo({ top: 0, behavior: 'smooth' }); break;
      case 'bulk': {
        const pairs = store.pending().map(t => [t.id, store.suggest(t)]).filter(([, s]) => s.source === 'rule').map(([id, s]) => [id, s.category]);
        const n = store.approveMany(pairs);
        toast(`✓ Schválených ${n} známych platieb`);
        break;
      }
      case 'paste': pasteFromClipboard(); break;
      case 'gmail-sync': syncGmail({ manual: true }); break;
      case 'gmail-setup': openGmailSheet(); break;
      case 'quick-add': openAddSheet(); break;
      case 'quick-export': openExportSheet({ kind: 'month', anchor: todayISO() }); break;
      case 'budget': openBudgetSheet(); break;
      case 'accounts': openAccountsSheet(); break;
      case 'goto-overview': ui.month = todayISO().slice(0, 7); setTab('overview'); break;
      case 'import': $('#file-input').click(); break;
      case 'edit-tx': openEditSheet(id); break;
    }
  });

  $('#view-overview').addEventListener('click', e => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    if (b.dataset.action === 'month') { ui.month = shiftMonth(ui.month, +b.dataset.delta); renderOverview(); }
    else if (b.dataset.action === 'export') openExportSheet({ kind: 'month', anchor: `${ui.month}-01` });
    else if (b.dataset.action === 'accounts') openAccountsSheet();
    else if (b.dataset.action === 'goto-inbox') setTab('inbox');
    else if (b.dataset.action === 'filter-cat') { ui.txFilter = `cat:${b.dataset.cat}`; ui.txQuery = ''; $('#tx-search').value = ''; setTab('tx'); }
  });

  // Swipe medzi mesiacmi v prehľade
  let ox = null;
  $('#view-overview').addEventListener('touchstart', e => { ox = e.touches[0].clientX; }, { passive: true });
  $('#view-overview').addEventListener('touchend', e => {
    if (ox == null || e.target.closest('.trend')) return;
    const dx = e.changedTouches[0].clientX - ox; ox = null;
    if (Math.abs(dx) > 80) {
      const next = shiftMonth(ui.month, dx < 0 ? 1 : -1);
      if (next <= todayISO().slice(0, 7)) { ui.month = next; renderOverview(); }
    }
  });

  let searchTimer;
  $('#tx-search').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { ui.txQuery = e.target.value; ui.txLimit = 150; renderTxList(); }, 120);
  });
  $('#tx-filters').addEventListener('click', e => {
    const c = e.target.closest('[data-filter]');
    if (!c) return;
    ui.txFilter = c.dataset.filter; ui.txLimit = 150;
    renderTxList();
  });
  $('#tx-list').addEventListener('click', e => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    if (b.dataset.action === 'edit-tx') openEditSheet(b.dataset.id);
    if (b.dataset.action === 'more') { ui.txLimit += 300; renderTxList(); }
  });

  $('#file-input').addEventListener('change', async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) { toast('Spracúvam…'); await importFiles(files); }
  });
  $('#backup-input').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { const n = store.importJSON(await f.text()); closeSheet(); toast(`Obnovené: ${plural(n, 'transakcia', 'transakcie', 'transakcií')}`); }
    catch (err) { toast(`Chyba zálohy: ${err.message}`); }
  });

  // Drag & drop súborov (desktop / iPad)
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer?.files?.length) importFiles([...e.dataTransfer.files]);
  });

  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });
}

/* =========================================================================
 *  Štart
 * ========================================================================= */
store.subscribe((_, reason) => {
  render();
  if (store.error) toast(store.error);
  if (reason === 'sync') toast('Dáta aktualizované');
});

bindEvents();
applyLook(store.state.settings.look || '', { save: false });
setTab('inbox');
consumeLaunchURL();

// Automatický import z Gmailu: pri štarte a pri každom návrate do appky
syncGmail();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncGmail(); });

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {}));
  // Keď sa nainštaluje nová verzia, raz sa obnovíme, aby hneď bežal nový kód
  let reloaded = false;
  const hadController = Boolean(navigator.serviceWorker.controller); // prvá inštalácia = bez reloadu
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !hadController) return;
    reloaded = true;
    if (!activeSheet) location.reload();
  });
}

// Ladenie z konzoly: window.financie.store
window.financie = { store, handleLink };
