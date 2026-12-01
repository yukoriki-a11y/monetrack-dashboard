// 画面全体の制御：認証ゲート → フィルタ → 各ビューの描画

import { $, $$, el, num, yen, pct, compact, ymd, addDays, fmtDateTime, daysBetween, downloadCsv, debounce, statusBadge, nameNode, ENT_LABEL, hostLink } from './util.js?v=202612011102';
import { hasConn, saveConn, clearConn, getConn, sb, signIn, signOut, currentUser, onAuthChange, api, updatePassword, sendPasswordReset } from './db.js?v=202612011102';
import * as ch from './charts.js?v=202612011102';
import { renderTable, resetSort } from './table.js?v=202612011102';
import { initImporter, loadImportHistory } from './importer.js?v=202612011102';
import { dayKind, holidayName } from './holiday.js?v=202612011102';
import * as cfg from './settings.js?v=202612011102';

// 保存されている見た目の設定を、何より先に <html> へ当てる
// （あとから当てると一瞬だけ既定の配色が見えてしまう）
cfg.applyToDocument();

// ---- 状態 --------------------------------------------------------------

// フィルタはページごとに別々に持つ。
// サマリーで8月を見ながら、成果データでは9月を見る、といった使い分けができる。
// タブを戻すと、そのページで見ていた条件に戻る。
// 絞り込みの3状態:
//   null … 絞らない（＝全部。チェックは全部入って見える）
//   [..] … その相手だけ
//   []   … 「全員外す」を押した状態。全部とは区別して0件にする。
const newFilter = () => ({
  from: null, to: null, month: '', preset: '',
  statuses: null, advertisers: null, affiliates: null,
});

// 選択肢を配列に均す（null は「全部」なので空配列扱いで数えない）
const asList = (v) => (Array.isArray(v) ? v : []);

const state = {
  view: 'summary',
  filters: {},          // ビュー名 → フィルタ
  filter: newFilter(),  // いま見ているビューのフィルタ（filters の中身への参照）
  meta: null,           // dash_filters の結果
  grain: 'day',
  dim: 'product',
  summaryRows: [],      // サマリーの日別行
  dayRanks: {},         // 日ごとの順位（軸 → { days, ranked }）。CSV出力でも使う
  affiliates: [],       // アフィリエイター一覧のキャッシュ
  compare: newPickState('affiliate', true),   // 広告主/アフィリエイター（内訳を塗り分け）
  list: {               // 広告主タブ / アフィリエイタータブ
    advertiser: { search: '', rows: [], grain: 'day', filled: true, hiddenBands: new Set() },
    affiliate:  { search: '', rows: [], grain: 'day', filled: true, hiddenBands: new Set() },
  },
  // 比較: 2つの枠に別々の相手を入れて、同じ見方で並べる
  versus: {
    layout: 'row',        // row = 左右 / col = 上下
    mode: 'line',         // line | pie | rank
    metric: 'sales',
    grain: 'day',
    filled: true,         // 線グラフのとき、内訳を面で塗り分けるか
    hiddenBands: new Set(),
    panes: [
      { dim: 'affiliate', picked: [], data: null },
      { dim: 'affiliate', picked: [], data: null },
    ],
  },
  // 見せ方は bars（棒グラフ）/ table（表）/ daily（日別・画面いっぱい）
  rank: { metric: 'sales', mode: 'bars', dayDim: 'affiliate', data: {}, open: new Set() },
  detail: {
    page: 0, size: 100, search: '', rows: [], total: 0,
    colFilters: {},                        // 列名 → 選んだ値の配列（見出しのフィルタ）
    sort: { key: 'occurred_at', dir: 'desc' },
  },
};

// 「相手を選んで時系列で見る」画面（広告主/アフィリエイター・比較）の共通の持ち物
function newPickState(dim, filled) {
  return {
    dim,
    metric: 'conversions',
    grain: 'day',
    filled,
    // null = まだ選んでいない（上位を自動選択する） / [] = 明示的に空にした
    picked: { affiliate: null, advertiser: null },
    candidates: [],
    query: '',
    rows: [],
    // 凡例をクリックして隠した帯。描き直しても消えないようここに置く。
    hiddenBands: new Set(),
  };
}

// いま読み込まれている版。index.html の ?v=... がそのまま入る（bump.ps1 が更新する）。
// 「直したのに変わらない」ときにキャッシュかどうかを目で確認できるようにしている。
const BUILD = new URL(import.meta.url).searchParams.get('v') || 'dev';

// ---- 起動 --------------------------------------------------------------

// 招待メールや再設定メールのリンクは、URL の # に一時的な鍵と type を付けて
// 戻ってくる（type=invite / recovery など）。supabase-js がそれを読み取って
// セッションを作り、# を消してしまうので、消される前にここで見ておく。
const AUTH_LINK = (() => {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  const q = new URLSearchParams(location.search);
  const pick = (k) => h.get(k) || q.get(k);
  return {
    type: pick('type') || '',
    error: pick('error_description') || pick('error') || '',
  };
})();

// この2つで来た人は、まだ自分のパスワードを持っていない（決めてもらう）
let needPassword = ['invite', 'recovery'].includes(AUTH_LINK.type);

boot();

async function boot() {
  wireSetup();
  wireLogin();
  wireSetPass();

  if (!hasConn()) return show('setup');

  try {
    sb();
  } catch {
    return show('setup');
  }

  // リンクが期限切れ・使用済みだと、鍵の代わりに理由が付いて戻ってくる
  if (AUTH_LINK.error) {
    needPassword = false;
    show('login');
    const err = $('#login-err');
    err.hidden = false;
    err.textContent = `リンクが使えませんでした（${AUTH_LINK.error}）。`
      + '期限切れか、すでに使用済みの可能性があります。'
      + '「パスワードを忘れた」から再送してください。';
    return;
  }

  onAuthChange((user) => {
    if (!user) return show('login');
    if (needPassword) return askPassword(user);
    startApp(user);
  });

  const user = await currentUser();
  if (!user) return show('login');
  if (needPassword) return askPassword(user);
  startApp(user);
}

function show(which) {
  for (const id of ['setup', 'login', 'setpass', 'app']) {
    $('#' + id).hidden = id !== which;
  }
}

// ---- パスワードを決める ------------------------------------------------

function askPassword(user) {
  show('setpass');
  $('#setpass-title').textContent = AUTH_LINK.type === 'recovery'
    ? 'パスワードを再設定してください'
    : 'パスワードを決めてください';
  $('#setpass-who').textContent = user.email
    ? `${user.email} のパスワードを設定します`
    : '';
  $('#setpass-a').focus();
}

function wireSetPass() {
  const submit = async () => {
    const a = $('#setpass-a').value;
    const b = $('#setpass-b').value;
    const err = $('#setpass-err');
    const fail = (msg) => { err.hidden = false; err.textContent = msg; };
    err.hidden = true;

    if (a.length < 8) return fail('8文字以上にしてください');
    if (a !== b) return fail('2つの入力が一致しません');

    try {
      busy(true);
      await updatePassword(a);
      // 決め終わったので、次からは普通のログイン画面でよい
      needPassword = false;
      // URL に残った鍵を消しておく（履歴に残さない）
      history.replaceState(null, '', location.pathname);
      const user = await currentUser();
      if (user) startApp(user);
      else show('login');
    } catch (e) {
      fail(e.message === 'New password should be different from the old password.'
        ? '前と同じパスワードは使えません'
        : e.message);
    } finally {
      busy(false);
    }
  };
  $('#setpass-btn').addEventListener('click', submit);
  $('#setpass-b').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

// ---- 接続設定 / ログイン ------------------------------------------------

function wireSetup() {
  // 鍵は表示しない（設定済みかどうかは placeholder で示す）
  const { url, key } = getConn();
  $('#setup-url').value = url;
  if (key) $('#setup-key').placeholder = '（設定済み。変更するときだけ入力）';

  $('#setup-save').addEventListener('click', () => {
    const u = $('#setup-url').value.trim();
    const k = $('#setup-key').value.trim();
    const err = $('#setup-err');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(u)) {
      err.hidden = false;
      err.textContent = 'Project URL の形式が違います（https://xxxx.supabase.co）';
      return;
    }
    if (k.length < 30) {
      err.hidden = false;
      err.textContent = '公開用APIキー（Publishable / anon public）を貼り付けてください';
      return;
    }
    // service_role / secret のキーを誤って貼るのを防ぐ
    if (/^sb_secret_/i.test(k) || isServiceRoleJwt(k)) {
      err.hidden = false;
      err.textContent =
        'これは service_role（管理者）のキーです。RLS を無視できるため使えません。'
        + 'Publishable / anon public のキーを貼ってください。';
      return;
    }
    err.hidden = true;
    saveConn(u, k);
    location.reload();
  });

  $('#setup-reset').addEventListener('click', () => {
    clearConn();
    location.reload();
  });
}

// 旧形式（JWT）のキーは payload の role で見分けられる。
// service_role を貼られたらブラウザに保存させない。
function isServiceRoleJwt(key) {
  const parts = key.split('.');
  if (parts.length !== 3) return false;
  try {
    const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json).role === 'service_role';
  } catch {
    return false;
  }
}

function wireLogin() {
  const doLogin = async () => {
    const err = $('#login-err');
    err.hidden = true;
    try {
      busy(true);
      await signIn($('#login-email').value.trim(), $('#login-pass').value);
    } catch (e) {
      err.hidden = false;
      err.textContent = e.message === 'Invalid login credentials'
        ? 'メールアドレスまたはパスワードが違います'
        : e.message;
    } finally {
      busy(false);
    }
  };
  $('#login-btn').addEventListener('click', doLogin);
  $('#login-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });

  // パスワードを忘れた人に再設定メールを送る。
  // 「そのメールアドレスは登録が無い」とは返さない（誰が登録済みかを
  // 外から調べられてしまうため）。送ったかどうかに関わらず同じ文言を出す。
  $('#login-forgot').addEventListener('click', async () => {
    const email = $('#login-email').value.trim();
    const err = $('#login-err');
    const msg = $('#login-msg');
    err.hidden = true;
    msg.hidden = true;
    if (!email) {
      err.hidden = false;
      err.textContent = 'メールアドレスを入れてから押してください';
      return;
    }
    try {
      busy(true);
      await sendPasswordReset(email);
    } catch (e) {
      console.error(e);
    } finally {
      busy(false);
      msg.hidden = false;
      msg.textContent = `${email} に再設定用のメールを送りました。`
        + '届かない場合は迷惑メールもご確認ください。';
    }
  });
}

// ---- アプリ本体 --------------------------------------------------------

let started = false;

async function startApp(user) {
  show('app');
  $('#who').textContent = user.email || '';
  $('#build').textContent = `版 ${BUILD}`;
  if (started) return;
  started = true;

  $('#logout').addEventListener('click', async () => {
    await signOut();
    location.reload();
  });

  wireTabs();
  wireNavToggle();
  buildMonthOptions();
  wireFilters();
  wireViewControls();
  wireSettings();
  wireEntityLinks();
  initImporter({ onImported: async () => { await loadMeta(); await render(); } });

  await loadMeta();

  // 最初のページ（サマリー）は直近3カ月で開く。
  // 全期間だと日別明細が長くなりすぎて、いつも横スクロールになるため。
  state.filters.summary = state.filter;
  $$('#presets .chip').forEach((c) => c.classList.toggle('is-active', c.dataset.preset === 'm3'));
  applyPreset('m3');
  await render();
}

function wireTabs() {
  $('#tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn || !btn.dataset.view) return;   // 設定ボタンもナビの中にいる
    if (btn.dataset.view === state.view) return;

    // 出ていくページの条件を確定させてから切り替える
    if (state.view !== 'import') readFilterInputs();
    switchView(btn.dataset.view);
  });
}

// その画面で出していない絞り込みは、値が残っていても効かせない。
// 例: アフィリエイターの画面から名前を押してランキングへ移ると、
//     引き継いだ「bpr530だけ」がそのまま残り、1人しか出ない状態になっていた。
//     ランキングは絞り込みを出さない画面なので、ここで外す。
function clearHiddenPickers(f, view) {
  for (const kind of pickerOff(view)) {
    f[kind === 'advertiser' ? 'advertisers' : 'affiliates'] = null;
  }
}

function switchView(view) {
  state.view = view;
  state.filter = filterFor(view);
  clearHiddenPickers(state.filter, view);
  ch.hideTooltip();     // 出しっぱなしの内訳ツールチップを畳む

  $$('.tab[data-view]').forEach((t) => t.classList.toggle('is-active', t.dataset.view === view));
  // hidden を外してから render する。Chart.js は非表示の器で初期化すると
  // 0x0 に固定され、あとから resize しても戻らないため順序が重要。
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== view; });
  $('#filterbar').hidden = view === 'import';

  if (view !== 'import') syncFilterUI();
  render();
}

// そのページのフィルタを取り出す。初めて開くページは、
// いま見ている条件を引き継いで始める（毎回ゼロからだと面倒なので）。
// 広告主 / アフィリエイターの画面は、最初は誰も選ばれていない状態で開く。
// 全員ぶんのかたまりを並べても見きれないので、右上で選んでから出す。
const START_EMPTY = { advertiser: 'advertisers', affiliate: 'affiliates' };

// まだ誰も選んでいない画面では、選ぶ場所が分かるように縁取る。
// 選んだ瞬間に外れてほしいので、チェックの反映側からも呼ぶ。
function markWaitingPicker() {
  const key = START_EMPTY[state.view];
  const sel = key ? state.filter[key] : null;
  const waiting = Array.isArray(sel) && sel.length === 0;
  $('#f-advertiser-dd').classList.toggle('is-waiting', waiting && key === 'advertisers');
  $('#f-affiliate-dd').classList.toggle('is-waiting', waiting && key === 'affiliates');
}

function filterFor(view) {
  if (!state.filters[view]) {
    const base = state.filter;
    const copy = (v) => (Array.isArray(v) ? [...v] : v);
    const f = base
      ? {
        ...base,
        statuses: copy(base.statuses),
        advertisers: copy(base.advertisers),
        affiliates: copy(base.affiliates),
      }
      : newFilter();
    clearHiddenPickers(f, view);
    // [] は「ひとつも選んでいない」の意味（null=全部 とは区別している）
    const key = START_EMPTY[view];
    if (key) f[key] = [];
    state.filters[view] = f;
  }
  return state.filters[view];
}

// ページごとに、フィルタ帯のどの絞り込みを出さないか。
//   広告主の画面 … 主役は広告主なので、人の絞り込みは出さない（逆も同じ）
//   広告主/アフィリエイター・比較 … 相手は画面の中で選ぶので、どちらも出さない
//   ランキング … 全員を並べるのが目的なので、相手の絞り込みは出さない
const PICKER_OFF = {
  advertiser: ['affiliate'],
  affiliate: ['advertiser'],
  compare: ['advertiser', 'affiliate'],
  versus: ['advertiser', 'affiliate'],
  rank: ['advertiser', 'affiliate'],
};
const pickerOff = (view) => PICKER_OFF[view] || [];

// フィルタ帯の見た目を、いま見ているページの条件に合わせる
function syncFilterUI() {
  const f = state.filter;
  const off = pickerOff(state.view);
  $('#f-advertiser-dd').hidden = off.includes('advertiser');
  $('#f-affiliate-dd').hidden = off.includes('affiliate');

  markWaitingPicker();

  $('#f-from').value = f.from || '';
  $('#f-to').value = f.to || '';
  $('#f-month').value = f.month || '';
  $$('#presets .chip').forEach((c) => c.classList.toggle('is-active', c.dataset.preset === f.preset));
  buildStatusBoxes();
  buildPicker('advertiser', state.meta?.advertisers || []);
  buildPicker('affiliate', state.meta?.affiliates || []);
}

// ---- 左ナビの開閉 ------------------------------------------------------
// 畳んだ状態はこのブラウザに覚えさせる。
// 幅が足りない画面では自動で畳む（手動で開いていても物理的に入らないので）。
const LS_NAV = 'afd.navCollapsed';
const NAV_NARROW = 1180;

function wireNavToggle() {
  let manual = localStorage.getItem(LS_NAV) === '1';

  const apply = () => {
    $('#app').classList.toggle('nav-collapsed', manual || innerWidth <= NAV_NARROW);
  };

  $('#nav-toggle').addEventListener('click', () => {
    manual = !$('#app').classList.contains('nav-collapsed');
    localStorage.setItem(LS_NAV, manual ? '1' : '0');
    apply();
  });
  addEventListener('resize', debounce(apply, 150));
  apply();
}

function wireFilters() {
  $('#f-apply').addEventListener('click', () => {
    // 日付を直接いじった場合は、月やプリセットの選択を外す
    state.filter.month = '';
    state.filter.preset = '';
    $('#f-month').value = '';
    $$('#presets .chip').forEach((c) => c.classList.remove('is-active'));
    readFilterInputs();
    render();
  });
  $('#presets').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    $$('#presets .chip').forEach((c) => c.classList.toggle('is-active', c === btn));
    applyPreset(btn.dataset.preset);
    render();
  });
  // 年月をカタカタ変えるとその月に切り替わる
  $('#f-month').addEventListener('change', () => {
    applyMonth($('#f-month').value);
    render();
  });

  // 開いたドロップダウン以外は閉じる。
  // フィルタ帯を横スクロールさせている（=はみ出しが切られる）ので、
  // メニューは position: fixed にして開いた瞬間に位置を計算する。
  // 比較タブのドロップダウンは描き直すたびに作られるので、
  // 「そのときある details 全部」を毎回引き直す。
  for (const dd of $$('#filterbar details.dropdown')) {
    dd.addEventListener('toggle', () => {
      if (!dd.open) return;
      for (const other of $$('details.dropdown')) if (other !== dd) other.open = false;
      placeMenu(dd);
    });
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('details.dropdown')) return;
    for (const dd of $$('details.dropdown')) dd.open = false;
  });
  addEventListener('resize', debounce(() => {
    for (const dd of $$('details.dropdown')) if (dd.open) placeMenu(dd);
  }, 100));
}

// ドロップダウンのメニューを、ボタンの真下（画面からはみ出すなら内側に寄せて）置く
function placeMenu(dd) {
  const menu = dd.querySelector('.menu');
  const anchor = dd.querySelector('summary').getBoundingClientRect();
  menu.style.top = `${anchor.bottom + 4}px`;
  menu.style.left = '0px';        // 幅を測るためいったん左に置く
  const width = menu.offsetWidth;
  const left = Math.min(anchor.left, Math.max(8, innerWidth - width - 8));
  menu.style.left = `${left}px`;
  menu.style.maxHeight = `${Math.max(160, innerHeight - anchor.bottom - 20)}px`;
}

function wireViewControls() {
  // 想定マネートラック報酬率。入れた値はこのブラウザに覚えさせる。
  const saved = localStorage.getItem(LS_MT_RATE);
  if (saved !== null) $('#mt-rate').value = saved;
  $('#mt-rate').addEventListener('change', () => {
    localStorage.setItem(LS_MT_RATE, String(mtRate()));
    resetSort($('#t-summary'));
    render();
  });

  // 広告主/アフィリエイター（内訳を塗り分ける画面）
  wirePickView('cmp', state.compare);

  // 比較
  segClick('#vs-count', 'vscount', (v) => { setVersusPanes(Number(v)); });
  segClick('#vs-layout', 'vslayout', (v) => { state.versus.layout = v; });
  segClick('#vs-mode', 'vsmode', (v) => { state.versus.mode = v; });
  segClick('#vs-metric', 'vsmetric', (v) => { state.versus.metric = v; });
  segClick('#vs-grain', 'vsgrain', (v) => { state.versus.grain = v; });
  $('#vs-fill').addEventListener('change', (e) => {
    state.versus.filled = e.target.checked;
    render();
  });

  // ランキング
  segClick('#rank-mode', 'rankmode', (v) => { state.rank.mode = v; });
  segClick('#rank-metric', 'rankmetric', (v) => { state.rank.metric = v; });


  // 広告主タブ / アフィリエイタータブ
  for (const kind of ['advertiser', 'affiliate']) {
    const input = $(`#${kind}-search`);
    const run = () => {
      state.list[kind].search = input.value.trim();
      render();
    };
    input.addEventListener('input', debounce(run, 300));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });

    segClick(`#${kind}-grain`, 'egrain', (v) => { state.list[kind].grain = v; });
    $(`#${kind}-fill`).addEventListener('change', (e) => {
      state.list[kind].filled = e.target.checked;
      render();
    });
  }

  $('#detail-go').addEventListener('click', () => {
    state.detail.search = $('#detail-search').value.trim();
    state.detail.page = 0;
    renderDetail();
  });
  $('#detail-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#detail-go').click();
  });
  $('#detail-allcols').addEventListener('change', () => {
    resetSort($('#t-detail'));
    renderDetail();
  });
  // 列フィルタ・並べ替え・検索を、まとめて既定に戻す
  $('#detail-reset').addEventListener('click', () => {
    const d = state.detail;
    d.colFilters = {};
    d.sort = { ...DETAIL_DEFAULT_SORT };
    d.search = '';
    d.page = 0;
    $('#detail-search').value = '';
    renderDetail();
  });
  $('#detail-prev').addEventListener('click', () => {
    if (state.detail.page > 0) { state.detail.page -= 1; renderDetail(); }
  });
  $('#detail-next').addEventListener('click', () => {
    const max = Math.ceil(state.detail.total / state.detail.size) - 1;
    if (state.detail.page < max) { state.detail.page += 1; renderDetail(); }
  });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-export]');
    if (btn) exportCsv(btn.dataset.export);
  });
}

// チップの列。押したものだけ is-active にして、値を渡して描き直す。
function segClick(sel, dataKey, set) {
  const box = $(sel);
  if (!box) return;
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn || !(dataKey in btn.dataset)) return;
    $$(`${sel} .chip`).forEach((x) => x.classList.toggle('is-active', x === btn));
    set(btn.dataset[dataKey]);
    render();
  });
}

// 「広告主/アフィリエイター」の操作系。
// prefix は HTML 側の id と data 属性の頭（'cmp'）。
function wirePickView(prefix, st) {
  const seg = (name, set) => {
    const box = $(`#${prefix}-${name}`);
    if (!box) return;
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('.chip');
      if (!btn) return;
      $$(`#${prefix}-${name} .chip`).forEach((x) => x.classList.toggle('is-active', x === btn));
      set(btn.dataset[prefix + name]);
      render();
    });
  };
  seg('dim', (v) => {
    st.dim = v;
    st.query = '';
    st.hiddenBands.clear();       // 軸が変われば塗り分けの相手も変わる
    $(`#${prefix}-search`).value = '';
  });
  seg('metric', (v) => { st.metric = v; });
  seg('grain', (v) => { st.grain = v; });

  $(`#${prefix}-fill`).addEventListener('change', (e) => {
    st.filled = e.target.checked;
    render();
  });

  const search = $(`#${prefix}-search`);
  const runSearch = () => { st.query = search.value.trim(); renderPickList(prefix, st); };
  search.addEventListener('input', debounce(runSearch, 200));
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  $(`#${prefix}-search-go`).addEventListener('click', runSearch);

  // 全員選択は「いま一覧に出ているぶん」。検索で絞ってから押せる。
  $(`#${prefix}-all`).addEventListener('click', () => {
    st.picked[st.dim] = visibleCandidates(st).map((r) => r.label);
    render();
  });
  $(`#${prefix}-top5`).addEventListener('click', () => {
    st.picked[st.dim] = st.candidates.slice(0, 5).map((r) => r.label);
    render();
  });
  $(`#${prefix}-clear`).addEventListener('click', () => {
    st.picked[st.dim] = [];
    render();
  });
}

// ---- 設定 --------------------------------------------------------------

function wireSettings() {
  const dlg = $('#settings');
  const themeSel = $('#set-theme');
  const paletteSel = $('#set-palette');
  const statusChk = $('#set-status-color');
  const densitySel = $('#set-density');

  paletteSel.replaceChildren(...Object.entries(cfg.PALETTES)
    .map(([value, p]) => el('option', { value, text: p.label })));

  const showPreview = () => {
    $('#palette-preview').replaceChildren(
      ...(cfg.PALETTES[paletteSel.value] || cfg.PALETTES.standard).colors
        .map((c) => {
          const sw = el('i');
          sw.style.background = c;
          return sw;
        }));
  };

  const sync = () => {
    const s = cfg.settings();
    themeSel.value = s.theme;
    paletteSel.value = s.palette;
    statusChk.checked = s.statusColor;
    densitySel.value = s.density;
    showPreview();
  };

  // 配色を変えると Chart.js が持っている色は古いままなので、作り直す
  const applyAndRedraw = (patch) => {
    cfg.update(patch);
    sync();
    ch.destroyAll();
    render();
  };

  themeSel.addEventListener('change', () => applyAndRedraw({ theme: themeSel.value }));
  paletteSel.addEventListener('change', () => applyAndRedraw({ palette: paletteSel.value }));
  densitySel.addEventListener('change', () => applyAndRedraw({ density: densitySel.value }));
  statusChk.addEventListener('change', () => cfg.update({ statusColor: statusChk.checked }));
  $('#set-reset').addEventListener('click', () => { cfg.reset(); applyAndRedraw({}); });

  $('#open-settings').addEventListener('click', () => { sync(); dlg.showModal(); });
  sync();
}

// ---- フィルタ ----------------------------------------------------------

async function loadMeta() {
  // 起動直後に一度だけ失敗することがある（接続の立ち上がり）。
  // ここで諦めるとフィルタが空のまま残ってしまうので、1回だけ入れ直す。
  try {
    state.meta = await api.filters();
  } catch (first) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      state.meta = await api.filters();
    } catch (e) {
      toast('フィルタ情報の取得に失敗: ' + e.message);
      state.meta = null;
      return;
    }
  }
  const m = state.meta;

  buildStatusBoxes();
  buildPicker('advertiser', m.advertisers || []);
  buildPicker('affiliate', m.affiliates || []);
  readFilterInputs();
  updatePickerLabel('advertiser');
  updatePickerLabel('affiliate');
}

// ステータスの色分け。承認=緑 / 保留=黄 / 却下=赤。
// 実際の色は CSS 側（設定でオフにもできる）。
export const STATUS_CLASS = (s) =>
  (s === '承認' ? 'st-ok' : s === '却下' ? 'st-ng' : s === '保留' ? 'st-hold' : 'st-other');

// ステータスのチェックボックス。いま見ているページの条件を反映する。
// 何も選んでいない状態（初期）は「全部オン」として扱う。
function buildStatusBoxes() {
  const box = $('#f-status');
  const statuses = state.meta?.statuses || [];
  const sel = state.filter.statuses;      // null なら全部オン
  box.replaceChildren();
  for (const s of statuses) {
    const cb = el('input', { type: 'checkbox', value: s });
    cb.checked = sel === null || sel.includes(s);
    cb.addEventListener('change', () => { readFilterInputs(); render(); });
    box.append(el('label', { class: `inline check status ${STATUS_CLASS(s)}` },
      cb, el('i', { class: 'dot' }), s));
  }
  if (!statuses.length) box.append(el('span', { class: 'muted small', text: 'データ未取込' }));
}

// チェックの状態を絞り込みの値に直す。
// 全部入っていれば null（＝絞らない）。0個なら []（＝全員外した）。
function readBoxes(sel) {
  const boxes = $$(sel);
  if (!boxes.length) return null;
  const checked = boxes.filter((b) => b.checked).map((b) => b.value);
  return checked.length === boxes.length ? null : checked;
}

function readFilterInputs() {
  const off = pickerOff(state.view);
  // 条件が変われば件数も変わる。ページ送りは1ページ目に戻す。
  state.detail.page = 0;
  state.filter.from = $('#f-from').value || state.filter.from;
  state.filter.to = $('#f-to').value || state.filter.to;
  state.filter.statuses = readBoxes('#f-status input[type=checkbox]');
  // 出していない側の絞り込みは、引き継いだ値が残っていても効かせない
  state.filter.advertisers = off.includes('advertiser') ? null
    : readBoxes('#f-advertiser input[type=checkbox]');
  state.filter.affiliates = off.includes('affiliate') ? null
    : readBoxes('#f-affiliate input[type=checkbox]');
}

// ---- 広告主 / アフィリエイターの選択（お気に入り付き） ------------------

const PICKERS = {
  advertiser: { label: '広告主', box: '#f-advertiser', tag: '#f-advertiser-label', key: 'advertisers' },
  affiliate:  { label: 'アフィリエイター', box: '#f-affiliate', tag: '#f-affiliate-label', key: 'affiliates' },
};

const LS_FAV = (kind) => `afd.fav.${kind}`;

// ドロップダウン内の検索語。作り直しても消えないようにここに置く。
const pickerQuery = { advertiser: '', affiliate: '' };

function favorites(kind) {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_FAV(kind)) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function toggleFavorite(kind, name) {
  const set = favorites(kind);
  if (set.has(name)) set.delete(name);
  else set.add(name);
  localStorage.setItem(LS_FAV(kind), JSON.stringify([...set]));
}

// 一覧をお気に入り優先で並べる（★が上、その中はもとの順）
function sortByFavorite(items, fav) {
  return items.slice().sort((a, b) => (fav.has(b) ? 1 : 0) - (fav.has(a) ? 1 : 0));
}

function buildPicker(kind, items) {
  const p = PICKERS[kind];
  const box = $(p.box);
  const fav = favorites(kind);
  const sel = state.filter[p.key];     // null なら「全部」＝チェックも全部入れて見せる

  box.replaceChildren();

  if (!items.length) {
    box.append(el('p', { class: 'muted small menu-empty', text: 'データ未取込' }));
    updatePickerLabel(kind);
    return;
  }

  const apply = () => {
    readFilterInputs();
    updatePickerLabel(kind);
    markWaitingPicker();
    render();
  };
  // 検索中は、見えている行だけを「すべて / 解除」の対象にする
  // （絞り込んだつもりで隠れているものまで動くと分からなくなるため）
  const visibleBoxes = () =>
    $$(`${p.box} .pick`).filter((row) => !row.hidden)
      .map((row) => row.querySelector('input[type=checkbox]'));
  const setAll = (on) => {
    visibleBoxes().forEach((c) => { c.checked = on; });
    apply();
  };
  const setFavOnly = () => {
    const f = favorites(kind);
    $$(`${p.box} input[type=checkbox]`).forEach((c) => { c.checked = f.has(c.value); });
    apply();
  };

  // 検索欄。件数が多いので絞れないと選べない。
  // 星の付け外しで作り直すため、打ちかけの語は覚えておく。
  const search = el('input', {
    type: 'search',
    class: 'menu-search',
    placeholder: `${p.label}を検索`,
    value: pickerQuery[kind] || '',
  });
  const runSearch = () => {
    pickerQuery[kind] = search.value;
    const q = search.value.trim().toLowerCase();
    for (const row of $$(`${p.box} .pick`)) {
      row.hidden = Boolean(q) && !row.dataset.name.includes(q);
    }
  };
  search.addEventListener('input', runSearch);
  // details の中なので、Enter でフォーム送信や閉じる動作に流れないようにする
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  box.append(el('div', { class: 'menu-tools' },
    search,
    el('div', { class: 'seg' },
      el('button', { type: 'button', class: 'chip', text: 'すべて', onclick: () => setAll(true) }),
      el('button', { type: 'button', class: 'chip', text: '全員外す', onclick: () => setAll(false) }),
      el('button', { type: 'button', class: 'chip', text: '★だけ', title: 'お気に入りに付けたものだけで絞る', onclick: setFavOnly }),
    ),
  ));

  for (const name of sortByFavorite(items, fav)) {
    const cb = el('input', { type: 'checkbox', value: name });
    cb.checked = sel === null || sel.includes(name);
    cb.addEventListener('change', apply);

    const star = el('button', {
      type: 'button',
      class: `fav${fav.has(name) ? ' on' : ''}`,
      text: fav.has(name) ? '★' : '☆',
      title: 'お気に入り',
    });
    // ラベルの中のボタンなので、クリックがチェックに伝わらないようにする
    star.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleFavorite(kind, name);
      buildPicker(kind, items);
    });

    box.append(el('label', { class: 'pick', 'data-name': String(name).toLowerCase() },
      cb, el('span', { class: 'name', text: name }), star));
  }
  runSearch();          // 打ちかけの検索語があれば、作り直した直後にも効かせる
  updatePickerLabel(kind);
}

function updatePickerLabel(kind) {
  const p = PICKERS[kind];
  const sel = state.filter[p.key];
  const tag = $(p.tag);
  if (sel === null) { tag.textContent = `${p.label}: 全て`; return; }
  if (!sel.length) { tag.textContent = `${p.label}: なし`; return; }
  const fav = favorites(kind);
  const allFav = sel.length === fav.size && sel.every((x) => fav.has(x));
  tag.textContent =
    `${p.label}: ${allFav ? '★のみ' : sel.length === 1 ? sel[0] : sel.length + '件'}`;
}

function applyPreset(preset) {
  const m = state.meta || {};
  const today = new Date();

  state.filter.preset = preset;
  state.filter.month = '';
  $('#f-month').value = '';

  // データがある最後の日。これを「直近」の起点にする。
  // 今日を起点にすると、取り込みが数日遅れているだけで空の期間を見てしまう。
  const maxs = [m.cv_date_max, m.ck_date_max].filter(Boolean).sort();
  const last = maxs.length ? new Date(maxs[maxs.length - 1]) : today;

  if (preset === 'all') {
    const mins = [m.cv_date_min, m.ck_date_min].filter(Boolean).sort();
    setRange(mins[0] || ymd(addDays(today, -30)), maxs[maxs.length - 1] || ymd(today));
    return;
  }
  if (preset === 'm3') {
    // 直近3カ月。月の途中で切らず、3カ月前の1日から。
    setRange(ymd(new Date(last.getFullYear(), last.getMonth() - 2, 1)), ymd(last));
    return;
  }
  // 数字を渡された場合は「その日数ぶん（最後の日を含む）」
  setRange(ymd(addDays(last, -(Number(preset) - 1))), ymd(last));
}

// 月の選択肢を作る。新しい月が上、いちばん下が 2025/1。
const MONTH_FLOOR = { year: 2025, month: 1 };

function buildMonthOptions() {
  const sel = $('#f-month');
  const now = new Date();
  const opts = [el('option', { value: '', text: '月を選ぶ' })];
  for (let y = now.getFullYear(), m = now.getMonth() + 1;
    y > MONTH_FLOOR.year || (y === MONTH_FLOOR.year && m >= MONTH_FLOOR.month);) {
    const value = `${y}-${String(m).padStart(2, '0')}`;
    opts.push(el('option', { value, text: `${y}/${m}` }));
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  sel.replaceChildren(...opts);
}

// 年月（YYYY-MM）→ その月の1日〜末日
function applyMonth(value) {
  const m = /^(\d{4})-(\d{1,2})$/.exec(value || '');
  if (!m) return;
  const year = Number(m[1]);
  const month = Number(m[2]);
  state.filter.month = value;
  state.filter.preset = '';
  $$('#presets .chip').forEach((c) => c.classList.remove('is-active'));
  setRange(ymd(new Date(year, month - 1, 1)), ymd(new Date(year, month, 0)));
}

function setRange(from, to) {
  $('#f-from').value = from;
  $('#f-to').value = to;
  readFilterInputs();
}

// ---- 描画の入口 --------------------------------------------------------

// いまの条件を人が読める形で書き出す。空っぽの画面の理由を説明するのに使う。
function filterSummaryText() {
  const f = state.filter;
  const bits = [`${f.from} 〜 ${f.to}`];
  const part = (label, v) => {
    if (v === null || v === undefined) return;
    bits.push(v.length ? `${label} ${v.length}件` : `${label} なし`);
  };
  part('ステータス', f.statuses);
  part('広告主', f.advertisers);
  part('アフィリエイター', f.affiliates);
  return bits.join(' / ');
}

async function render() {
  if (state.view === 'import') { loadImportHistory(); return; }
  // 期間が決まっていないと問い合わせようがない。黙って戻ると
  // 「何も出てこない」画面になるので、理由を出しておく。
  if (!state.filter.from || !state.filter.to) {
    if (state.view === 'detail') showDetailEmpty('期間を選んでください');
    return;
  }

  busy(true);
  try {
    if (state.view === 'summary')            await renderSummary();
    else if (state.view === 'compare')       await renderPickView('cmp', state.compare);
    else if (state.view === 'versus')        await renderVersus();
    else if (state.view === 'advertiser')    await renderEntity('advertiser');
    else if (state.view === 'affiliate')     await renderEntity('affiliate');
    else if (state.view === 'rank')          await renderRank();
    else if (state.view === 'detail')        await renderDetail();
  } catch (e) {
    toast(e.message);
    console.error(e);
    // 失敗したまま前の中身が残る／空のままになるのを避ける
    if (state.view === 'detail') showDetailEmpty('読み込めませんでした: ' + e.message);
  } finally {
    busy(false);
  }
}

// 成果データを、理由つきの空表示にする
function showDetailEmpty(reason) {
  const table = $('#t-detail');
  table.replaceChildren(el('tbody', {}, el('tr', {},
    el('td', { class: 'empty' },
      el('div', { text: reason }),
      el('div', { class: 'muted small', text: 'いまの条件: ' + filterSummaryText() })))));
  $('#detail-count').textContent = '';
  $('#detail-page').textContent = '';
  $('#detail-prev').disabled = true;
  $('#detail-next').disabled = true;
}

// ---- サマリー ----------------------------------------------------------

// サマリー: 連日の売上を一覧と線グラフで見る画面。
// 「想定マネートラック報酬」は アフィリエイター報酬額 × 率（既定30%）で出す。
const LS_MT_RATE = 'afd.mtRate';

function mtRate() {
  const v = Number($('#mt-rate').value);
  return Number.isFinite(v) && v >= 0 ? v : 30;
}

async function renderSummary() {
  const f = state.filter;
  // サマリーはクリックもCVRも出さないので、クリックの集計を外す。
  // ここを true にすると、期間ぶんの clicks をまるごと集計することになる。
  const ts = await api.timeseries(f, 'day', {}, false);
  const rows = dailyRows(ts, f.from, f.to);
  state.summaryRows = rows;

  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  $('#summary-total').textContent =
    `期間合計 売上 ${yen(sum('sales'))} / 報酬額 ${yen(sum('reward'))} / 想定 ${yen(sum('mt'))}`;

  renderDailyMatrix($('#t-summary'), rows, $('#summary-matrix-wrap'));

  ch.line('c-summary-line', rows.map((r) => r.md), [
    { label: '売上', data: rows.map((r) => r.sales), fill: true },
  ], { money: true });

  renderDayRanks(f, rows);
}

// ---- 日ごとの順位 --------------------------------------------------------
//
// 日別明細と同じ「日付を横に並べる」作りだが、行は順位であって同じ相手ではない。
// 列ごとに並べ替えるので、1位の中身は日によって入れ替わる。
//
// 順位は dash_rank_daily が日ごとにつける（sql/017_rank_daily.sql）。
// 以前は期間全体の売上上位60件を取って日ごとに並べ替えていたが、
// それだと「その日は上位だが期間合計では61位以下」の相手が
// 一度も出てこなかった。
// 割合の分母は日別明細と同じ実際の日合計を使う。

const RANK_TOP = 10;

// 内訳で見る軸。アフィリエイターなら広告主、広告主ならアフィリエイター。
const OTHER_DIM = { affiliate: 'advertiser', advertiser: 'affiliate' };
const RANK_SUB = 5;

// 日別ランキングを何で並べるか。
//
// 既定は報酬額。売上（販売価格）は「商品のある案件」にしか入らないので、
// 固定報酬や申込系の広告主は売上0になり、売上順だと何件発生しても
// 永遠に順位に出てこない。
// 2026-12-01 の実測では、報酬額の上位10社のうち6社が売上0だった
// （tamane001 は47件・報酬47万で3位、売上では0のため不可視）。
// 報酬額はどちらの案件にも必ず付くので、全部を同じ土俵に乗せられる。
// こちらの取り分（想定マネートラック報酬＝報酬額×料率）にも直結している。
const DAYRANK_METRICS = [
  { key: 'reward', label: '報酬額', money: true },
  { key: 'sales', label: '売上', money: true },
  { key: 'conversions', label: '成果件数', money: false },
];
const LS_DAYRANK = 'afd.summary.rankmetric';

function dayRankMetric() {
  const key = (() => {
    try { return localStorage.getItem(LS_DAYRANK); } catch { return null; }
  })();
  return DAYRANK_METRICS.find((m) => m.key === key) || DAYRANK_METRICS[0];
}

function buildDayRankButtons() {
  const cur = dayRankMetric();
  for (const box of ['#rank-metric-aff', '#rank-metric-adv']) {
    const el2 = $(box);
    if (!el2) continue;
    el2.replaceChildren(...DAYRANK_METRICS.map((m) => el('button', {
      type: 'button',
      class: `chip${m.key === cur.key ? ' is-active' : ''}`,
      text: m.label,
      onclick: () => {
        try { localStorage.setItem(LS_DAYRANK, m.key); } catch { /* 保存できなくても動く */ }
        render();
      },
    })));
  }
}

// マスの矢印。開いたときに、その日・その相手だけを取りにいく。
async function toggleRankSub(btn, body, dim, day, name) {
  const opening = body.hidden;
  body.hidden = !opening;
  btn.textContent = opening ? '▾' : '▸';
  btn.setAttribute('aria-expanded', String(opening));
  if (!opening || body.dataset.loaded) return;

  body.dataset.loaded = '1';
  body.replaceChildren(el('div', { class: 'rank-sub-note', text: '…' }));
  try {
    const other = OTHER_DIM[dim];
    const metric = dayRankMetric();
    // 上の表と同じ指標で切り出す。絞り込みはフィルタに混ぜて渡す。
    const f = {
      ...state.filter,
      from: day,
      to: day,
      ...(dim === 'affiliate' ? { affiliates: [name] } : { advertisers: [name] }),
    };
    const rows = await api.rankDaily(f, other, RANK_SUB, metric.key);
    const list = (rows || [])
      .map((r) => ({ name: r.series, value: Number(r[metric.key]) || 0 }))
      .filter((x) => x.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, RANK_SUB);
    body.replaceChildren(...(list.length
      ? list.map((x) => el('div', { class: 'rank-sub-row' },
        el('span', { class: 'rank-sub-name' }, nameNode(other, x.name)),
        el('span', { class: 'rank-sub-val', text: metric.money ? yen(x.value) : num(x.value) })))
      : [el('div', { class: 'rank-sub-note', text: '内訳なし' })]));
  } catch (err) {
    body.dataset.loaded = '';   // next time try again
    body.replaceChildren(el('div', { class: 'rank-sub-note', text: '読み込めません' }));
  }
}

const RANK_VIEWS = [
  { dim: 'affiliate', table: 't-rank-aff', wrap: 'rank-aff-wrap', note: 'rank-aff-note' },
  { dim: 'advertiser', table: 't-rank-adv', wrap: 'rank-adv-wrap', note: 'rank-adv-note' },
];

// 2つの表（アフィリエイター / 広告主）は別々の問い合わせになる。
// 順番に待つと往復が2回ぶん重なるので、同時に投げて同時に待つ。
async function renderDayRanks(f, days) {
  buildDayRankButtons();
  const metric = dayRankMetric();
  await Promise.all(RANK_VIEWS.map((v) => renderDayRank(v, f, days, metric)));
  matchSummaryColumns();
  // 幅を変えたぶん、右端（最新日）に寄せ直す
  for (const v of RANK_VIEWS) {
    const w = $(`#${v.wrap}`);
    if (w) w.scrollLeft = w.scrollWidth;
  }
}

async function renderDayRank(v, f, days, metric) {
  const table = $(`#${v.table}`);
  if (!table) return;
  {
    try {
      const series = await api.rankDaily(f, v.dim, RANK_TOP, metric.key);
      const ranked = rankByDay(days, series, metric.key);
      state.dayRanks[v.dim] = { days, ranked, metric };
      renderRankMatrix(table, days, ranked, v.dim, $(`#${v.wrap}`), metric);
      const covered = days.length
        ? days.reduce((a, d) => a + (ranked.get(d.bucket)?.covered || 0), 0)
        / Math.max(1, days.reduce((a, d) => a + (d[metric.key] || 0), 0)) : 0;
      $(`#${v.note}`).textContent =
        `${metric.label}の上位${RANK_TOP}件で期間全体の ${pct(covered * 100)}`;
    } catch (err) {
      table.replaceChildren(el('tbody', {}, el('tr', {},
        el('td', { class: 'empty', text: `読み込めませんでした: ${err.message}` }))));
    }
  }
}

// 日付 → その日の上位（選んだ指標の多い順）
function rankByDay(days, series, key) {
  const byDay = new Map(days.map((d) => [d.bucket, []]));
  for (const r of series) {
    const b = String(r.bucket).slice(0, 10);
    const list = byDay.get(b);
    if (list) list.push({ name: r.series, value: Number(r[key]) || 0 });
  }
  const out = new Map();
  for (const d of days) {
    const list = (byDay.get(d.bucket) || [])
      .filter((x) => x.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, RANK_TOP);
    out.set(d.bucket, { list, covered: list.reduce((a, x) => a + x.value, 0) });
  }
  return out;
}

function renderRankMatrix(table, days, ranked, dim, wrap, metric) {
  if (!days.length) {
    table.replaceChildren(el('tbody', {}, el('tr', {},
      el('td', { class: 'empty', text: '期間を選んでください' }))));
    return;
  }

  const last = days.length - 1;
  const cls = (d, i) => [
    d.kind ? `is-${d.kind}` : '',
    i === last ? 'is-latest' : '',
  ].filter(Boolean).join(' ') || null;

  const cell = (d, i, rank) => {
    const hit = ranked.get(d.bucket)?.list[rank];
    if (!hit) return el('td', { class: cls(d, i) }, el('span', { class: 'muted', text: '—' }));
    // 割合の分母は、日別明細に出ているその日の合計そのもの。
    // 並べている指標と必ず揃える（報酬額で並べて分母が売上、だと意味を成さない）。
    const total = d[metric.key] || 0;
    const share = total > 0 ? (hit.value / total) * 100 : 0;
    // 内訳は押されたときに初めて取りにいく。全マスぶん先に取ると数百回になる。
    const sub = el('div', { class: 'rank-sub', hidden: true });
    const more = el('button', {
      type: 'button',
      class: 'rank-more',
      title: `その日の${ENT_LABEL[OTHER_DIM[dim]]}の内訳`,
      'aria-expanded': 'false',
      onclick: () => toggleRankSub(more, sub, dim, d.bucket, hit.name),
    }, '▸');
    return el('td', { class: cls(d, i) },
      el('div', { class: 'rank-name' }, nameNode(dim, hit.name), more),
      el('div', { class: 'rank-val' },
        metric.money ? yen(hit.value) : num(hit.value),
        el('span', { class: 'rank-share', text: pct(share) })),
      sub);
  };

  table.replaceChildren(
    el('thead', {}, el('tr', {},
      el('th', { class: 'rowhead', text: '順位' }),
      ...days.map((d, i) => el('th', {
        class: cls(d, i),
        title: d.holiday ? `${d.bucket} ${d.holiday}` : d.bucket,
      },
      d.md,
      el('span', { class: 'wd', text: d.holiday ? '祝' : d.wd }))))),
    el('tbody', {}, ...Array.from({ length: RANK_TOP }, (_, rank) => el('tr', {},
      el('th', { class: 'rowhead', text: `${rank + 1}位` }),
      ...days.map((d, i) => cell(d, i, rank))))),
  );

  if (wrap) wrap.scrollLeft = wrap.scrollWidth;
  syncSummaryScroll();
}

const WEEKDAY = ['日', '月', '火', '水', '木', '金', '土'];

// dash_timeseries の結果を、期間ぶんの「1日1行」に均す。
// 成果が無かった日も 0 として並べる（連日で見たいので歯抜けにしない）。
// 並びは古い → 新しい。つまり左から右へ行くほど今日に近づく。
function dailyRows(ts, from, to) {
  const rate = mtRate() / 100;
  const byDay = new Map(ts.map((r) => [String(r.bucket), r]));
  const rows = [];
  for (let d = new Date(from); ymd(d) <= to; d = addDays(d, 1)) {
    const key = ymd(d);
    const r = byDay.get(key);
    const reward = Number(r?.reward || 0);
    rows.push({
      bucket: key,
      md: key.slice(5).replace('-', '/'),
      wd: WEEKDAY[d.getDay()],
      kind: dayKind(key, d.getDay()),         // 'sat' | 'sun' | 'holiday' | null
      holiday: holidayName(key),
      conversions: Number(r?.conversions || 0),
      clicks: Number(r?.clicks || 0),
      sales: Number(r?.sales || 0),
      reward,
      mt: Math.round(reward * rate),
    });
  }
  return rows;
}

// 日付を「列」にした表を組む。指標名の列は CSS で左に固定してある。
function renderDailyMatrix(table, rows, wrap) {
  const last = rows.length - 1;

  if (!rows.length) {
    table.replaceChildren(el('tbody', {}, el('tr', {},
      el('td', { class: 'empty', text: '期間を選んでください' }))));
    return;
  }

  // 報酬額を先頭に置く。こちらの取り分に直結するのは報酬額のほうで、
  // 売上は商品のある案件にしか入らない（固定報酬の広告主は0になる）。
  const metrics = [
    { key: 'reward', label: 'アフィリエイター報酬額', fmt: yen },
    { key: 'mt', label: `想定マネートラック報酬（${mtRate()}%）`, fmt: yen },
    { key: 'sales', label: '売上', fmt: yen },
    { key: 'conversions', label: '成果件数', fmt: num },
  ];

  // 土日祝と最新日は class で見分ける（色は CSS 側）
  const cls = (r, i) => [
    r.kind ? `is-${r.kind}` : '',
    i === last ? 'is-latest' : '',
  ].filter(Boolean).join(' ') || null;

  table.replaceChildren(
    el('thead', {}, el('tr', {},
      el('th', { class: 'rowhead', text: '日付' }),
      ...rows.map((r, i) => el('th', {
        class: cls(r, i),
        title: r.holiday ? `${r.bucket} ${r.holiday}` : r.bucket,
      },
      r.md,
      el('span', { class: 'wd', text: r.holiday ? '祝' : r.wd }))))),
    el('tbody', {}, ...metrics.map((m) => el('tr', {},
      el('th', { class: 'rowhead', text: m.label }),
      ...rows.map((r, i) => el('td', { class: cls(r, i), text: m.fmt(r[m.key]) }))))),
  );

  // 直近の日付が見えている状態で開きたいので、右端まで寄せる
  if (wrap) wrap.scrollLeft = wrap.scrollWidth;
  syncSummaryScroll();
}

// 日別明細と2つの順位表は別々のスクロール領域なので、放っておくと横位置がずれる。
// 列幅は CSS で揃えてあるので、横位置も合わせれば同じ日付が縦に並ぶ。
// 列幅を日別明細に実測で合わせる。
// CSS で同じ min-width を指定しても、中身の違いで 0.7px ほどずれ、
// 65列ぶんで 37px の食い違いになって日付が縦に並ばなくなる。
// 実測して table-layout: fixed で固定するのが確実。
function matchSummaryColumns() {
  const src = $('#t-summary');
  const widths = [...(src?.querySelectorAll('thead th') || [])]
    .map((th) => th.getBoundingClientRect().width);
  if (widths.length < 2) return;
  const total = widths.reduce((a, b) => a + b, 0);
  for (const v of RANK_VIEWS) {
    const t = $(`#${v.table}`);
    const ths = t?.querySelectorAll('thead th');
    if (!ths || ths.length !== widths.length) continue;
    t.style.tableLayout = 'fixed';
    t.style.width = `${total}px`;
    t.style.minWidth = '0';
    ths.forEach((th, i) => { th.style.width = `${widths[i]}px`; });
  }
}

let summaryScrollWired = false;
function syncSummaryScroll() {
  if (summaryScrollWired) return;
  const wraps = ['summary-matrix-wrap', 'rank-aff-wrap', 'rank-adv-wrap']
    .map((id) => $(`#${id}`)).filter(Boolean);
  if (wraps.length < 2) return;
  for (const w of wraps) {
    w.addEventListener('scroll', () => {
      // 同じ値なら代入しない。代入は scroll を起こすので、無いと往復し続ける。
      for (const other of wraps) {
        if (other !== w && other.scrollLeft !== w.scrollLeft) other.scrollLeft = w.scrollLeft;
      }
    });
  }
  summaryScrollWired = true;
}

// ---- 相手を選んで時系列で見る2画面 --------------------------------------
//
// 「広告主/アフィリエイター」(cmp) … 選んだ相手の合計を、もう一方の軸で塗り分ける
// 「比較」(vs)                     … 選んだ相手を1本ずつの線にして直接くらべる
//
// 操作も取ってくるデータもほぼ同じなので、prefix で HTML を切り替えて共有する。

const CMP_METRIC = {
  conversions: { key: 'conversions', label: '成果件数', type: 'num', money: false },
  sales:       { key: 'sales',       label: '売上',     type: 'yen', money: true },
  reward:      { key: 'reward',      label: '報酬額',   type: 'yen', money: true },
  clicks:      { key: 'clicks',      label: 'クリック', type: 'num', money: false },
  cvr:         { key: 'cvr',         label: 'CVR',      type: 'pct', money: false },
};

// 積み上げる帯の本数。増やしすぎると色が見分けられなくなる。
const CMP_BANDS = 8;

// 検索欄で絞ったあとの候補
function visibleCandidates(st) {
  const q = (st.query || '').toLowerCase();
  return q ? st.candidates.filter((r) => String(r.label).toLowerCase().includes(q)) : st.candidates;
}

async function renderPickView(prefix, st) {
  const byAdvertiser = st.dim === 'advertiser';
  const dimLabel = byAdvertiser ? '広告主' : 'アフィリエイター';

  // 選択候補（売上順）
  st.candidates = await api.dimension(state.filter, st.dim, 300);

  // 初回だけ上位を自動で選ぶ。自分で空にした場合はそのまま空にしておく。
  if (st.picked[st.dim] === null) {
    st.picked[st.dim] = st.candidates.slice(0, byAdvertiser ? 3 : 5).map((r) => r.label);
  }
  renderPickList(prefix, st);

  const picked = st.picked[st.dim];
  const metric = CMP_METRIC[st.metric];

  // 内訳の画面では、塗り分けは常に“もう一方の軸”でやる。
  //   広告主を選んだ           → 誰（アフィリエイター）が作っているかで塗る
  //   アフィリエイターを選んだ → どこ（広告主）で稼いだかで塗る
  const bandLabel = byAdvertiser ? 'アフィリエイター' : '広告主';
  $(`#${prefix}-title`).textContent =
    `選んだ${dimLabel}の${metric.label} — ${bandLabel}別の内訳（凡例をクリックで出し入れ）`;

  const canvas = 'c-compare';
  if (!picked.length) {
    ch.line(canvas, [], []);
    st.rows = [];
    return;
  }

  const rows = byAdvertiser
    // 選んだ広告主に絞って、その中の上位アフィリエイターを系列にする
    ? await api.compare(state.filter, 'affiliate', null, st.grain, CMP_BANDS, { advertisers: picked })
    // 選んだアフィリエイターに絞って、その中の上位広告主を系列にする
    : await api.compare(state.filter, 'advertiser', null, st.grain, CMP_BANDS, { affiliates: picked });
  st.rows = rows;

  // series × bucket の行を、系列ごとの配列に組み替える
  const buckets = [...new Set(rows.map((r) => String(r.bucket)))].sort();
  const bySeries = new Map();
  for (const r of rows) {
    if (!bySeries.has(r.series)) bySeries.set(r.series, new Map());
    bySeries.get(r.series).set(String(r.bucket), r);
  }

  // 期間合計の大きい順に積む（下が大きい方）
  const order = [...bySeries.keys()].sort((a, b) => {
    const sum = (k) => [...bySeries.get(k).values()]
      .reduce((acc, r) => acc + Number(r[st.metric] || 0), 0);
    return sum(b) - sum(a);
  });

  const labels = buckets.map((b) => (st.grain === 'month' ? b.slice(0, 7) : b.slice(5)));
  const series = order.map((name, i) => ({
    label: name,
    color: ch.color(i),
    // 凡例で消したものは Chart.js に「隠し」として渡す（並び順と色は変えない）
    hidden: st.hiddenBands.has(name),
    data: buckets.map((b) => {
      const r = bySeries.get(name).get(b);
      if (!r) return st.metric === 'cvr' ? null : 0;
      return r[st.metric] === null ? null : Number(r[st.metric]);
    }),
  }));

  // 凡例のクリックで、その相手だけ出し入れする。
  // 描き直しても状態が消えないよう、隠した相手は st に覚えておく。
  const onLegend = (name, nowHidden) => {
    if (nowHidden) st.hiddenBands.add(name);
    else st.hiddenBands.delete(name);
  };

  // CVR は足し算にならないので積み上げない（線のまま重ねる）
  if (st.metric === 'cvr') {
    ch.line(canvas, labels, series, { onLegend });
  } else {
    ch.area(canvas, labels, series, { money: metric.money, filled: st.filled, onLegend });
  }
}

function renderPickList(prefix, st) {
  const box = $(`#${prefix}-list`);
  const current = st.picked[st.dim] ?? [];
  const picked = new Set(current);
  const list = visibleCandidates(st);

  box.replaceChildren();
  if (!list.length) {
    box.append(el('p', { class: 'muted small', text: '該当なし' }));
    return;
  }

  for (const r of list) {
    const cb = el('input', { type: 'checkbox', value: r.label });
    cb.checked = picked.has(r.label);
    cb.addEventListener('change', () => {
      const cur = new Set(st.picked[st.dim] ?? []);
      if (cb.checked) cur.add(r.label);
      else cur.delete(r.label);
      st.picked[st.dim] = st.candidates.map((x) => x.label).filter((l) => cur.has(l));
      render();
    });

    box.append(el('label', {}, cb, r.label,
      el('span', { class: 'cmp-sub', text: '¥' + compact(r.sales) })));
  }
}

// ---- 広告主タブ / アフィリエイタータブ ----------------------------------
//
// 選んだ相手ぶんの「かたまり」を縦に並べて、スクロールして見ていく画面。
// 1かたまりの中身（広告主なら）:
//   ・アフィリエイター別 売上の円グラフ
//   ・売上上位アフィリエイター / 上位商品
//   ・売上の推移（線）
//   ・日別の金額明細（日付を横に並べて横スクロール）
// アフィリエイターの側は「アフィリエイター↔広告主」を入れ替えたうえで
// 流入元の円グラフが1つ増える。
//
// 期間・ステータスは上のフィルタ帯に従う。相手の絞り込みも上のドロップダウンで、
// この2画面では自分に関係ある側だけを出す（広告主の画面に人の絞り込みは出さない）。

const LIST_LABEL = { advertiser: '広告主', affiliate: 'アフィリエイター' };

// 相手の軸。広告主の画面では中身をアフィリエイターで割る（その逆も同じ）。
const OTHER = { advertiser: 'affiliate', affiliate: 'advertiser' };

// 表示する部品。ボタンで一時的に隠せる。
const ENTITY_PARTS = {
  advertiser: [
    { key: 'pie',      label: 'アフィリエイター内訳' },
    { key: 'top',      label: '上位アフィリエイター' },
    { key: 'products', label: '上位商品' },
    { key: 'line',     label: '売上の推移' },
    { key: 'matrix',   label: '日別明細' },
  ],
  affiliate: [
    { key: 'pie',      label: '広告主内訳' },
    { key: 'top',      label: '上位広告主' },
    { key: 'products', label: '上位商品' },
    { key: 'referrer', label: '流入元' },
    // 幅いっぱいを使うものは最後にまとめる（間に挟むと横並びが途切れる）
    { key: 'line',     label: '売上の推移' },
    { key: 'matrix',   label: '日別明細' },
  ],
};

// 横に長く使う部品。日付や推移は横に伸ばしたほうが読める。
const WIDE_PARTS = new Set(['line', 'matrix']);

const ENTITY_BANDS = 8;  // 売上の推移を塗り分ける帯の本数
const PIE_SLICES = 10;   // 円グラフに出す数（残りは「その他」にまとめる）
const TOP_ROWS = 8;      // 「上位」に出す行数
const MAX_BLOCKS = 60;   // 一度に並べるかたまりの上限

const LS_PARTS = (kind) => `afd.parts.${kind}`;

function hiddenParts(kind) {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_PARTS(kind)) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function togglePart(kind, key) {
  const set = hiddenParts(kind);
  if (set.has(key)) set.delete(key);
  else set.add(key);
  localStorage.setItem(LS_PARTS(kind), JSON.stringify([...set]));
}

// 「まだ誰も選んでいない」ときの案内。
// 選ぶ場所（右上のドロップダウン）へ矢印を向ける。
function showPickPrompt(kind) {
  const label = LIST_LABEL[kind];
  $(`#${kind}-blocks`).replaceChildren(
    el('div', { class: 'pick-prompt' },
      el('div', { class: 'pp-arrow', 'aria-hidden': 'true', text: '↗' }),
      el('div', { class: 'pp-big', text: `${label}をクリックしてください` }),
      el('div', { class: 'pp-sub', text: `右上の「${label}: なし」から選ぶと、ここに出ます` }),
      el('button', {
        type: 'button', class: 'btn', text: `${label}を選ぶ`,
        onclick: (e) => {
          // これを止めないと、外側クリックの後始末で開いた直後に閉じてしまう
          e.stopPropagation();
          const dd = $(kind === 'advertiser' ? '#f-advertiser-dd' : '#f-affiliate-dd');
          for (const other of $$('details.dropdown')) other.open = false;
          dd.open = true;
          placeMenu(dd);
        },
      })),
  );
}

// 上のボタン（塗りつぶし・粒度）の見た目を、いまの状態に合わせる
function syncEntityChips(kind) {
  const st = state.list[kind];
  $(`#${kind}-fill`).checked = st.filled;
  $$(`#${kind}-grain .chip`).forEach((c) => c.classList.toggle('is-active', c.dataset.egrain === st.grain));
}

// 「表示するもの」のボタン列
function buildPartButtons(kind) {
  const box = $(`#${kind}-parts`);
  const off = hiddenParts(kind);
  box.replaceChildren(...ENTITY_PARTS[kind].map((p) => el('button', {
    type: 'button',
    class: `chip${off.has(p.key) ? '' : ' is-active'}`,
    text: p.label,
    title: off.has(p.key) ? 'クリックで表示する' : 'クリックで隠す',
    onclick: () => {
      togglePart(kind, p.key);
      buildPartButtons(kind);
      renderEntity(kind);          // 隠す/出すで作り直す（Chart.js が 0x0 で固まるため）
    },
  })));
}

// 読み込み済みの中身。タブを行き来しても取り直さない。
const entityCache = new Map();     // `${kind}|${id}|条件` → payload
const entityLoading = new Set();
let entityToken = 0;               // 条件が変わったら古い読み込みを捨てるための世代番号

// 日別の行を 日 / 月 / 年 にまとめ直す。
// SQL 側は日・週・月しか受けないので、年はここで足す。
// もとの日別は明細でも使うので、取り直さずに使い回す。
function rollup(daily, grain) {
  const withCvr = (r) => ({ ...r, cvr: r.clicks ? (r.conversions / r.clicks) * 100 : null });
  if (grain === 'day' || !grain) {
    return daily.map((r) => withCvr({
      label: r.md, sales: r.sales, reward: r.reward, conversions: r.conversions, clicks: r.clicks,
    }));
  }
  const keyOf = (r) => (grain === 'year' ? r.bucket.slice(0, 4) : r.bucket.slice(0, 7));
  const out = [];
  const index = new Map();
  for (const r of daily) {
    const k = keyOf(r);
    let row = index.get(k);
    if (!row) {
      row = { label: k, sales: 0, reward: 0, conversions: 0, clicks: 0 };
      index.set(k, row);
      out.push(row);
    }
    row.sales += r.sales;
    row.reward += r.reward;
    row.conversions += r.conversions;
    row.clicks += r.clicks;
  }
  // 比率は足せないので、まとめたあとの成果とクリックから出し直す
  return out.map(withCvr);
}

function entityCacheKey(kind, id) {
  const f = state.filter;
  return [kind, id, f.from, f.to, (f.statuses || []).join(','), mtRate()].join('|');
}

async function renderEntity(kind) {
  const f = state.filter;
  const st = state.list[kind];
  const token = ++entityToken;

  buildPartButtons(kind);
  syncEntityChips(kind);

  // まだ誰も選んでいないときは、問い合わせずに「選んでください」を出す
  const sel = f[START_EMPTY[kind]];
  if (Array.isArray(sel) && sel.length === 0) {
    st.rows = [];
    $(`#${kind}-count`).textContent = '';
    showPickPrompt(kind);
    return;
  }

  // 一覧（売上順）。上のドロップダウンで絞られていれば、その相手だけが返る。
  const all = await api.dimension(f, kind, 500);
  if (token !== entityToken) return;

  const q = st.search.trim().toLowerCase();
  // dash_dimension は成果件数の多い順。かたまりは売上の大きい順に並べたいので直す。
  const sorted = all.slice().sort((a, b) => Number(b.sales || 0) - Number(a.sales || 0));
  const rows = q ? sorted.filter((r) => String(r.label).toLowerCase().includes(q)) : sorted;
  st.rows = rows.map((r) => ({
    ...r,
    cvr: Number(r.clicks) > 0 ? (Number(r.conversions) / Number(r.clicks)) * 100 : null,
  }));

  const shown = rows.slice(0, MAX_BLOCKS);
  const totalSales = rows.reduce((a, r) => a + Number(r.sales || 0), 0);
  $(`#${kind}-count`).textContent = rows.length > shown.length
    ? `${num(rows.length)} 件中 上位 ${num(shown.length)} 件 / 売上 ${yen(totalSales)}`
    : `${num(rows.length)} 件 / 売上 ${yen(totalSales)}`;

  const box = $(`#${kind}-blocks`);
  box.replaceChildren();

  if (!shown.length) {
    box.append(el('p', { class: 'empty', text: '該当するデータがありません' }));
    return;
  }

  const off = hiddenParts(kind);
  const parts = ENTITY_PARTS[kind].filter((p) => !off.has(p.key));
  for (const row of shown) box.append(entityShell(kind, row, parts));

  fillVisibleBlocks(kind, box, parts, token);
}

// 見えているぶん（と、その少し先）だけ中身を取りに行く。
// かたまり1つにつき数本の問い合わせが要るので、まとめて投げない。
//
// IntersectionObserver は「描画されていない状態」だと発火しないことがあり、
// 画面が出ているのに永遠に「読み込み中」で止まることがある。
// 位置を自分で測るほうが確実なので、スクロールに合わせて都度判定する。
const BLOCK_LOOKAHEAD = 400;   // 画面外どれだけ先まで先読みするか（px）

function fillVisibleBlocks(kind, box, parts, token) {
  const run = () => {
    if (token !== entityToken || !box.isConnected) return;
    const br = box.getBoundingClientRect();
    let filled = 0;
    for (const node of box.children) {
      if (node.dataset.filled) continue;
      const r = node.getBoundingClientRect();
      const offscreen = r.bottom < br.top - BLOCK_LOOKAHEAD || r.top > br.bottom + BLOCK_LOOKAHEAD;
      // 高さが取れない（= まだ描画されていない）ときは、先頭だけでも出す
      if (offscreen && !(br.height === 0 && filled < 3)) continue;
      node.dataset.filled = '1';
      filled += 1;
      fillEntityBlock(kind, node, parts, token);
    }
  };
  box.onscroll = debounce(run, 80);
  run();
  // 折り返しやフォントの反映で高さが変わることがあるので、次のフレームでもう一度
  requestAnimationFrame(run);
}

// かたまりの外枠だけ先に作る（中身は見えたときに入れる）
function entityShell(kind, row, parts) {
  const cvr = Number(row.clicks) > 0
    ? (Number(row.conversions) / Number(row.clicks)) * 100 : null;

  return el('section', { class: 'eblock', 'data-id': row.label },
    el('header', { class: 'eb-head' },
      // 見出しの名前も押せる（複数選んでいるとき、その相手だけに絞れる）
      el('h3', {}, nameNode(kind, row.label)),
      el('span', { class: 'eb-stats' },
        `売上 ${yen(row.sales)}`,
        el('span', { class: 'sep', text: '/' }), `成果 ${num(row.conversions)}件`,
        el('span', { class: 'sep', text: '/' }), `報酬 ${yen(row.reward)}`,
        el('span', { class: 'sep', text: '/' }), `クリック ${num(row.clicks)}`,
        el('span', { class: 'sep', text: '/' }), `CVR ${cvr === null ? '—' : pct(cvr)}`)),
    el('div', { class: 'eb-grid' },
      ...parts.map((p) => el('div', {
        class: `eb-cell${WIDE_PARTS.has(p.key) ? ' wide' : ''}`,
        'data-part': p.key,
      },
        el('h4', { text: p.label }),
        el('div', { class: 'eb-body', text: '読み込み中…' })))),
  );
}

// 見えたかたまりの中身を作る
async function fillEntityBlock(kind, node, parts, token) {
  const id = node.dataset.id;
  const key = entityCacheKey(kind, id);
  if (entityLoading.has(key)) return;

  let data = entityCache.get(key);
  if (!data) {
    entityLoading.add(key);
    try {
      data = await loadEntity(kind, id);
      entityCache.set(key, data);
    } catch (e) {
      node.querySelectorAll('.eb-body').forEach((b) => {
        b.replaceChildren(el('p', { class: 'muted small', text: '読み込めませんでした: ' + e.message }));
      });
      return;
    } finally {
      entityLoading.delete(key);
    }
  }
  if (token !== entityToken || !node.isConnected) return;

  for (const p of parts) {
    const cell = node.querySelector(`.eb-cell[data-part="${p.key}"] .eb-body`);
    if (cell) drawEntityPart(kind, id, p.key, cell, data);
  }
}

async function loadEntity(kind, id) {
  const f = state.filter;
  const scope = kind === 'advertiser' ? { advertisers: [id] } : { affiliates: [id] };
  const other = OTHER[kind];

  // 相手ごとに数本ずつ問い合わせる。まとめて await して往復を減らす。
  const jobs = [
    // 「上位◯◯」「上位商品」は売上を出しているので、売上順に上位を取る。
    // ここを成果件数順で切ると、売上の大きいものが取りこぼれる。
    api.dimension(f, other, 60, null, scope, 'sales'),
    api.dimension(f, 'product', TOP_ROWS * 3, null, scope, 'sales'),
    api.timeseries(f, 'day', scope),
    // 売上の推移を「もう一方の軸」で塗り分けるための日別内訳
    api.compare(f, other, null, 'day', ENTITY_BANDS, scope),
  ];
  if (kind === 'affiliate') jobs.push(api.dimension(f, 'referrer', PIE_SLICES + 5, null, scope));

  const [others, products, ts, bands, referrers] = await Promise.all(jobs);
  return {
    others, products, ts, bands: bands || [],
    referrers: referrers || [],
    daily: dailyRows(ts, f.from, f.to),
  };
}

// 日別の内訳（系列 × 日）を、粒度に合わせてまとめ直してグラフ用にする
function bandSeries(rows, grain, hidden) {
  const keyOf = (b) => (grain === 'year' ? b.slice(0, 4) : grain === 'month' ? b.slice(0, 7) : b);
  const buckets = [...new Set(rows.map((r) => keyOf(String(r.bucket))))].sort();
  const by = new Map();
  for (const r of rows) {
    const k = keyOf(String(r.bucket));
    if (!by.has(r.series)) by.set(r.series, new Map());
    const m = by.get(r.series);
    m.set(k, (m.get(k) || 0) + Number(r.sales || 0));
  }
  const total = (name) => [...by.get(name).values()].reduce((a, v) => a + v, 0);
  const order = [...by.keys()].sort((a, b) => total(b) - total(a));

  return {
    labels: buckets.map((b) => (grain === 'day' ? b.slice(5).replace('-', '/') : b)),
    series: order.map((name, i) => ({
      label: name,
      color: ch.color(i),
      hidden: hidden.has(name),
      data: buckets.map((b) => by.get(name).get(b) || 0),
    })),
  };
}

// 上位 N 件＋「その他」にまとめた円グラフ用のデータ
function pieParts(rows, valueKey = 'sales', limit = PIE_SLICES) {
  const sorted = rows.slice().sort((a, b) => Number(b[valueKey] || 0) - Number(a[valueKey] || 0));
  const top = sorted.slice(0, limit);
  const restSum = sorted.slice(limit).reduce((a, r) => a + Number(r[valueKey] || 0), 0);
  const labels = top.map((r) => r.label);
  const values = top.map((r) => Number(r[valueKey] || 0));
  if (restSum > 0) { labels.push('その他'); values.push(restSum); }
  return { labels, values };
}

// グラフの凡例を HTML で作る。
// Chart.js が描く凡例は canvas の中の絵なので、名前を押せない。
// 色の四角＝出し入れ、名前＝その相手のページへ、と役割を分けてある。
function chartLegend(canvasId, series, kind, hiddenSet) {
  return el('ul', { class: 'chart-legend' }, ...series.map((s, i) => {
    const dot = el('button', {
      type: 'button',
      class: `lg-dot${hiddenSet.has(s.label) ? ' is-off' : ''}`,
      title: hiddenSet.has(s.label) ? 'クリックで表示' : 'クリックで非表示',
      'aria-label': `${s.label} の表示を切り替える`,
    });
    dot.style.background = s.color || ch.color(i);
    dot.addEventListener('click', () => {
      const off = !hiddenSet.has(s.label);
      if (off) hiddenSet.add(s.label);
      else hiddenSet.delete(s.label);
      dot.classList.toggle('is-off', off);
      dot.title = off ? 'クリックで表示' : 'クリックで非表示';
      ch.toggleSeries(canvasId, i, off);
    });
    return el('li', { class: hiddenSet.has(s.label) ? 'is-off' : null },
      dot, el('span', { class: 'nm trunc', title: s.label }, nameNode(kind, s.label)));
  }));
}

// kind を渡すと、名前がクリック/ホバーできるようになる（商品には渡さない）
function miniTable(head, rows, fmt, kind = null) {
  return el('table', { class: 'mini' },
    el('thead', {}, el('tr', {},
      el('th', { text: head }), el('th', { class: 'num', text: '売上' }))),
    el('tbody', {}, ...(rows.length
      ? rows.map((r) => el('tr', {},
        el('td', { class: 'trunc', title: r.label },
          kind ? nameNode(kind, r.label) : r.label),
        el('td', { class: 'num', text: fmt(r.sales) })))
      : [el('tr', {}, el('td', { class: 'empty', colspan: 2, text: 'データなし' }))])));
}

function drawEntityPart(kind, id, part, cell, data) {
  const other = OTHER[kind];
  const safeId = String(id).replace(/[^\w-]/g, '_');

  if (part === 'pie' || part === 'referrer') {
    const src = part === 'pie' ? data.others : data.referrers;
    const { labels, values } = pieParts(src);
    if (!values.length) {
      cell.replaceChildren(el('p', { class: 'muted small', text: 'データなし' }));
      return;
    }
    // 凡例は Chart.js に描かせず、自分で HTML にする。
    // そうしないと名前を押せない（canvas の中の絵になってしまう）。
    const cid = `c-${kind}-${part}-${safeId}`;
    const total = values.reduce((a, v) => a + v, 0);
    cell.replaceChildren(
      el('div', { class: 'chart-wrap' }, el('canvas', { id: cid })),
      el('ul', { class: 'ref-links' }, ...labels.map((label, i) => {
        const share = total ? ((values[i] / total) * 100).toFixed(1) : '0.0';
        const sw = el('i');
        sw.style.background = ch.color(i);
        return el('li', {}, sw,
          el('span', { class: 'nm trunc', title: label },
            label === 'その他' ? label
              : (part === 'referrer' ? hostLink(label) : nameNode(other, label))),
          el('span', { class: 'vl', text: `${share}%` }));
      })),
    );
    ch.pie(cid, labels, values, { legend: false });
    return;
  }

  // dash_dimension は成果件数の多い順に返してくる。
  // ここは売上を出しているので、売上の大きい順に並べ直す。
  const bySales = (rows) => rows.slice()
    .sort((a, b) => Number(b.sales || 0) - Number(a.sales || 0))
    .slice(0, TOP_ROWS);

  if (part === 'top') {
    cell.replaceChildren(miniTable(LIST_LABEL[other], bySales(data.others), yen, other));
    return;
  }

  if (part === 'products') {
    cell.replaceChildren(miniTable('商品', bySales(data.products), yen));
    return;
  }

  if (part === 'line') {
    const st = state.list[kind];
    const cid = `c-${kind}-line-${safeId}`;
    cell.replaceChildren(el('div', { class: 'chart-wrap' }, el('canvas', { id: cid })));

    // 内訳が取れていれば、もう一方の軸で塗り分ける。
    // 凡例をクリックすると出し入れでき、マウスを当てると円グラフで割合が出る。
    if (data.bands?.length) {
      const { labels, series } = bandSeries(data.bands, st.grain, st.hiddenBands);
      cell.replaceChildren(
        el('div', { class: 'chart-wrap' }, el('canvas', { id: cid })),
        chartLegend(cid, series, other, st.hiddenBands),
      );
      ch.area(cid, labels, series, { money: true, filled: st.filled, legend: false });
      return;
    }
    // 内訳が無い相手は、その人ぶんの合計だけを線で出す
    const pts = rollup(data.daily, st.grain);
    ch.line(cid, pts.map((r) => r.label), [
      { label: '売上', data: pts.map((r) => r.sales), fill: true },
    ], { money: true });
    return;
  }

  if (part === 'matrix') {
    const table = el('table', { class: 'matrix' });
    const wrap = el('div', { class: 'matrix-wrap' }, table);
    cell.replaceChildren(wrap);
    renderDailyMatrix(table, data.daily, wrap);
  }
}

// ---- 名前をクリック / マウスを置く ---------------------------------------
//
// 広告主名・アフィリエイター名は画面のあちこちに出てくる。どこに出ていても
//   クリック      … その相手のページへ移る（絞り込みもその相手に合わせる）
//   1秒ほど置く   … 直近3カ月をその場に小さく出す。外すと消える
// になるようにする。行の中に貼るので、button でひとつずつ包む。

const HOVER_DELAY = 900;     // これくらい置いたら出す（動かしただけでは出さない）

// その相手のページへ移る。絞り込みもその相手だけにする。
function gotoEntity(kind, name) {
  hideEntityCard();
  const f = filterFor(kind);
  f.advertisers = kind === 'advertiser' ? [name] : null;
  f.affiliates = kind === 'affiliate' ? [name] : null;
  state.list[kind].search = '';
  $(`#${kind}-search`).value = '';
  switchView(kind);
}

let entCard = null;
let entTimer = null;
let entHovered = null;
const entCache = new Map();

function hideEntityCard() {
  clearTimeout(entTimer);
  entCard?.remove();
  entCard = null;
  entHovered = null;
}

function wireEntityLinks() {
  document.addEventListener('click', (e) => {
    const a = e.target.closest('.ent-link');
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    gotoEntity(a.dataset.kind, a.dataset.name);
  });

  document.addEventListener('mouseover', (e) => {
    const a = e.target.closest('.ent-link');
    if (!a || a === entHovered) return;
    hideEntityCard();
    entHovered = a;
    entTimer = setTimeout(() => showEntityCard(a), HOVER_DELAY);
  });

  document.addEventListener('mouseout', (e) => {
    if (!e.target.closest('.ent-link')) return;
    hideEntityCard();
  });

  // スクロールやタブ切り替えで置き去りにならないように
  addEventListener('scroll', hideEntityCard, true);
  addEventListener('resize', hideEntityCard);
}

// 期間の終わりから3カ月ぶん（月初にそろえる）
function threeMonthRange(f) {
  const to = new Date(f.to);
  const from = new Date(to.getFullYear(), to.getMonth() - 2, 1);
  return { from: ymd(from), to: f.to };
}

async function showEntityCard(anchor) {
  const kind = anchor.dataset.kind;
  const name = anchor.dataset.name;
  const f = state.filter;
  const { from, to } = threeMonthRange(f);
  const ck = [kind, name, from, to, (f.statuses || ['*']).join(',')].join('|');

  const card = el('div', { class: 'ent-card' },
    el('div', { class: 'ec-head' },
      el('b', { text: name }),
      el('span', { class: 'muted small', text: ENT_LABEL[kind] })),
    el('p', { class: 'muted small', text: '読み込み中…' }));
  document.body.append(card);
  entCard = card;
  placeAt(card, anchor);

  let data = entCache.get(ck);
  if (!data) {
    try {
      const scope = kind === 'advertiser' ? { advertisers: [name] } : { affiliates: [name] };
      // 期間だけ差し替える。相手はここで指定するので、絞り込みは外しておく。
      const range = { ...f, from, to, advertisers: null, affiliates: null };
      const other = OTHER[kind];
      const [months, mix] = await Promise.all([
        api.timeseries(range, 'month', scope),
        // 内訳の円グラフ用（広告主なら誰が、アフィリエイターならどこで）
        api.dimension(range, other, 6, null, scope, 'sales'),
      ]);
      data = { months, mix };
      entCache.set(ck, data);
    } catch (err) {
      if (entCard === card) card.replaceChildren(card.firstChild,
        el('p', { class: 'muted small', text: '読み込めませんでした' }));
      return;
    }
  }
  if (entCard !== card || !card.isConnected) return;

  // 月ごとの3行だけ出す。想定より細かい粒度が返ってきても崩れないように、
  // 月でまとめ直してから後ろ3つを取る。
  const byMonth = new Map();
  for (const m of data.months || []) {
    const k = String(m.bucket).slice(0, 7);
    const cur = byMonth.get(k) || { bucket: k, sales: 0, conversions: 0, reward: 0, clicks: 0 };
    cur.sales += Number(m.sales || 0);
    cur.conversions += Number(m.conversions || 0);
    cur.reward += Number(m.reward || 0);
    cur.clicks += Number(m.clicks || 0);
    byMonth.set(k, cur);
  }
  const months = [...byMonth.values()]
    .sort((a, b) => a.bucket.localeCompare(b.bucket))
    .slice(-3);
  const sum = (k) => months.reduce((acc, m) => acc + Number(m[k] || 0), 0);
  const sales = sum('sales');
  const cv = sum('conversions');
  const clicks = sum('clicks');
  const cvr = clicks ? (cv / clicks) * 100 : null;

  // 内訳の円グラフ（上位5件＋その他）
  const otherLabel = LIST_LABEL[OTHER[kind]];
  const mix = (data.mix || []).slice(0, 5);
  const mixTotal = (data.mix || []).reduce((a, r) => a + Number(r.sales || 0), 0);
  const shown = mix.reduce((a, r) => a + Number(r.sales || 0), 0);
  const parts = mix.map((r, i) => ({ value: Number(r.sales || 0), color: ch.color(i) }));
  if (mixTotal - shown > 0) parts.push({ value: mixTotal - shown, color: ch.color(mix.length) });

  // 月別の縦棒。数字を並べるより、伸びているか落ちているかが一目で分かる。
  const barsBox = el('div', { class: 'ec-bars' });
  barsBox.innerHTML = ch.barsSvg(months.map((m) => ({ label: m.bucket.slice(5), value: m.sales })));

  const donutBox = el('div', { class: 'ec-donut' });
  donutBox.innerHTML = ch.donutSvg(parts, 76);

  card.replaceChildren(
    el('div', { class: 'ec-head' },
      el('b', { text: name }),
      el('span', { class: 'muted small', text: ENT_LABEL[kind] })),
    el('div', { class: 'ec-period muted small', text: `${from} 〜 ${to}（直近3カ月）` }),

    el('div', { class: 'ec-total' },
      el('b', { text: yen(sales) }),
      el('span', { class: 'muted small', text: `成果 ${num(cv)}件 / CVR ${cvr === null ? '—' : pct(cvr)}` })),

    months.length
      ? el('div', { class: 'ec-sec' },
        el('div', { class: 'ec-cap muted small', text: '月別の売上' }), barsBox)
      : el('p', { class: 'muted small', text: 'この期間の成果はありません' }),

    parts.length
      ? el('div', { class: 'ec-sec' },
        el('div', { class: 'ec-cap muted small', text: `${otherLabel}別の内訳` }),
        el('div', { class: 'ec-mix' }, donutBox,
          el('ul', {}, ...mix.map((r, i) => {
            const sw = el('i');
            sw.style.background = ch.color(i);
            const share = mixTotal ? ((Number(r.sales || 0) / mixTotal) * 100).toFixed(0) : '0';
            return el('li', {}, sw,
              el('span', { class: 'nm trunc', text: r.label, title: r.label }),
              el('span', { class: 'vl', text: `${share}%` }));
          }))))
      : null,

    el('div', { class: 'ec-foot muted small', text: 'クリックでこの相手のページへ' }),
  );
  placeAt(card, anchor);
}

// ---- ランキング ----------------------------------------------------------
//
// 期間まるごとの順位を、アフィリエイター / 広告主 / 商品 の3枚に分けて出す。
// 見せ方は3通り（上のボタンで切り替え）:
//   棒グラフ … ひと目で大小が分かる。ふだん使うのはこれ
//   表      … 数字を並べる。行の ▸ でその相手の内訳が開く
//   日別    … 日付を横に並べて、その日ごとの順位を追う。画面いっぱい使う
// 日別を下半分に置くと窮屈だったので、別の見せ方として分けた。

const RANK_PARTS = [
  { key: 'affiliate',  label: 'アフィリエイター' },
  { key: 'advertiser', label: '広告主' },
  { key: 'product',    label: '商品' },
];

const RANK_ROWS = 100;       // 表に出す順位の数
const RANK_BARS = 100;       // 棒グラフに出す本数（枠の中を縦にスクロールして見る）
const RANK_BAR_H = 18;       // 棒1本ぶんの高さ。本数ぶん背を伸ばして読めるようにする
const RANK_DAY_TOP = 10;     // 日別で1日あたりに出す順位の数（画面いっぱい使えるので多め）

const LS_RANK_PARTS = 'afd.parts.rank';

function rankHiddenParts() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_RANK_PARTS) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

function buildRankPartButtons() {
  const off = rankHiddenParts();
  $('#rank-parts').replaceChildren(...RANK_PARTS.map((p) => el('button', {
    type: 'button',
    class: `chip${off.has(p.key) ? '' : ' is-active'}`,
    text: p.label,
    title: off.has(p.key) ? 'クリックで表示する' : 'クリックで隠す',
    onclick: () => {
      const set = rankHiddenParts();
      if (set.has(p.key)) set.delete(p.key);
      else set.add(p.key);
      localStorage.setItem(LS_RANK_PARTS, JSON.stringify([...set]));
      render();
    },
  })));
}

async function renderRank() {
  const r = state.rank;
  const f = state.filter;
  const metric = CMP_METRIC[r.metric];
  const box = $('#rank-blocks');

  // 日別は画面をまるごと使う。上の「表示するもの」は関係ないので隠す。
  const daily = r.mode === 'daily';
  $('#rank-parts').hidden = daily;
  $('#rank-parts').previousElementSibling?.toggleAttribute('hidden', daily);

  if (daily) {
    // 候補の切り出しも、いま見ている指標でやる（売上順で切ってクリックで並べると噛み合わない）
    const dayRows = await api.rankDaily(f, r.dayDim, RANK_DAY_TOP, metric.key);
    box.style.gridTemplateColumns = 'minmax(0, 1fr)';
    box.replaceChildren(rankDayWidget(dayRows, metric));
    return;
  }

  buildRankPartButtons();
  const off = rankHiddenParts();
  const parts = RANK_PARTS.filter((p) => !off.has(p.key));

  if (!parts.length) {
    box.replaceChildren(el('p', { class: 'empty', text: '表示するものを選んでください' }));
    return;
  }

  // まとめて取りに行く（1枚ずつ待つと画面が段々に出て落ち着かない）
  // 上位の切り出しも、いま見ている指標順にする（売上順で切って成果件数で並べると噛み合わない）
  const results = await Promise.all(
    parts.map((p) => api.dimension(f, p.key, RANK_ROWS, null, {}, metric.key)));
  r.data = {};
  parts.forEach((p, i) => { r.data[p.key] = results[i]; });

  // 出している枚数ぶんだけ列を作る（auto-fit だと空き列ができてしまう）
  box.style.gridTemplateColumns = `repeat(${parts.length}, minmax(0, 1fr))`;

  // 棒グラフは canvas を DOM に入れてから描く
  // （非表示の器で初期化すると Chart.js が 0x0 のまま固まる）
  const draws = [];
  box.replaceChildren(...parts.map((p) => (r.mode === 'bars'
    ? rankBarWidget(p, r.data[p.key] || [], metric, draws)
    : rankWidget(p, r.data[p.key] || [], metric))));
  for (const d of draws) d();
}

// 棒グラフ1枚。大小をひと目で見るためのもの。
function rankBarWidget(part, rows, metric, draws) {
  const top = rows.slice()
    .sort((a, b) => Number(b[metric.key] || 0) - Number(a[metric.key] || 0))
    .slice(0, RANK_BARS);
  const cid = `c-rank-${part.key}`;

  // 100本を枠の高さに押し込むと潰れて読めないので、本数ぶん背を伸ばして
  // 枠の中を縦にスクロールさせる。
  const inner = el('div', { class: 'chart-wrap' }, el('canvas', { id: cid }));
  inner.style.height = `${Math.max(200, top.length * RANK_BAR_H)}px`;

  const body = top.length
    ? el('div', { class: 'rank-bars' }, inner)
    : el('p', { class: 'empty', text: 'データがありません' });

  if (top.length) {
    draws.push(() => ch.bar(cid, top.map((x) => x.label), [
      { label: metric.label, data: top.map((x) => Number(x[metric.key] || 0)) },
    ], { horizontal: true, money: metric.money }));
  }

  return el('section', { class: 'rank-card' },
    el('header', { class: 'eb-head' },
      el('h3', { text: `${part.label} ${metric.label}` }),
      el('span', { class: 'eb-stats', text: `上位${top.length}` })),
    body);
}

// 指標の列に続けて出す参考列。指標と同じものは出さない（同じ数字が2列並ぶので）。
function rankExtras(metric) {
  return [
    { key: 'conversions', label: '成果', fmt: num },
    { key: 'sales', label: '売上', fmt: yen },
  ].filter((c) => c.key !== metric.key);
}

// 期間まるごとの順位1枚
function rankWidget(part, rows, metric) {
  const sorted = rows.slice()
    .sort((a, b) => Number(b[metric.key] || 0) - Number(a[metric.key] || 0))
    .slice(0, RANK_ROWS);

  const body = el('tbody');
  sorted.forEach((row, i) => body.append(...rankRow(part.key, row, i + 1, metric)));

  if (!sorted.length) {
    body.append(el('tr', {}, el('td', {
      class: 'empty', colspan: 3 + rankExtras(metric).length, text: 'データがありません',
    })));
  }

  return el('section', { class: 'rank-card' },
    el('header', { class: 'eb-head' },
      el('h3', { text: `${part.label} ${metric.label}ランキング` }),
      el('span', { class: 'eb-stats', text: `${state.filter.from} 〜 ${state.filter.to}` })),
    el('div', { class: 'table-wrap' },
      el('table', { class: 'rank-table' },
        el('thead', {}, el('tr', {},
          el('th', { class: 'num', text: '順位' }),
          el('th', { text: part.label }),
          el('th', { class: 'num', text: metric.label }),
          ...rankExtras(metric).map((c) => el('th', { class: 'num', text: c.label })))),
        body)));
}

// 1行ぶん（＋開いたときの内訳行）
function rankRow(dimKey, row, rank, metric) {
  const value = Number(row[metric.key] || 0);
  const openKey = `${dimKey}|${row.label}`;
  const isOpen = state.rank.open.has(openKey);
  // 商品は「その中の誰か」を出す手立てがないので、開くボタンを付けない
  const expandable = dimKey === 'advertiser' || dimKey === 'affiliate';

  const name = el('td', { class: 'trunc', title: row.label });
  // 広告主・アフィリエイターはページを持っているので、名前を押せるようにする
  const linkable = dimKey === 'advertiser' || dimKey === 'affiliate';
  if (expandable) {
    name.append(el('button', {
      type: 'button',
      class: `disclose${isOpen ? ' is-open' : ''}`,
      title: isOpen ? '内訳を閉じる' : '内訳を開く',
      'aria-expanded': String(isOpen),
      text: '▸',
      onclick: () => {
        if (isOpen) state.rank.open.delete(openKey);
        else state.rank.open.add(openKey);
        render();
      },
    }));
  }
  name.append(linkable ? nameNode(dimKey, row.label) : el('span', { text: row.label }));

  const extras = rankExtras(metric);
  const tr = el('tr', { class: isOpen ? 'is-open' : null },
    el('td', { class: 'num rank-no', text: String(rank) }),
    name,
    el('td', { class: 'num strong', text: fmtMetric(value, metric) }),
    ...extras.map((c) => el('td', { class: 'num', text: c.fmt(row[c.key]) })));

  if (!isOpen) return [tr];

  const detail = el('tr', { class: 'rank-detail' },
    el('td', { colspan: 3 + extras.length },
      el('div', { class: 'rank-detail-body', text: '読み込み中…' })));
  loadRankBreakdown(dimKey, row.label, detail.querySelector('.rank-detail-body'), metric);
  return [tr, detail];
}

// 開いた内訳は覚えておく（別のところを触るたびに取り直さないように）
const rankBreakCache = new Map();

async function loadRankBreakdown(dimKey, id, host, metric) {
  const other = OTHER[dimKey];
  const scope = dimKey === 'advertiser' ? { advertisers: [id] } : { affiliates: [id] };
  const f = state.filter;
  const ck = [dimKey, id, f.from, f.to, (f.statuses || ['*']).join(',')].join('|');
  try {
    let rows = rankBreakCache.get(ck);
    if (!rows) {
      rows = await api.dimension(f, other, 12, null, scope, metric.key);
      rankBreakCache.set(ck, rows);
    }
    if (!host.isConnected) return;
    const sorted = rows.slice()
      .sort((a, b) => Number(b[metric.key] || 0) - Number(a[metric.key] || 0));
    if (!sorted.length) {
      host.replaceChildren(el('p', { class: 'muted small', text: '内訳がありません' }));
      return;
    }
    const total = sorted.reduce((a, x) => a + Number(x[metric.key] || 0), 0);
    host.replaceChildren(
      el('span', { class: 'muted small', text: `${LIST_LABEL[other]}別の内訳` }),
      el('ul', { class: 'rank-break' }, ...sorted.map((x, i) => {
        const v = Number(x[metric.key] || 0);
        const share = total ? ((v / total) * 100).toFixed(1) : '0.0';
        const bar = el('i');
        bar.style.width = `${total ? (v / total) * 100 : 0}%`;
        return el('li', {},
          el('span', { class: 'no', text: `${i + 1}` }),
          el('span', { class: 'nm trunc', title: x.label }, nameNode(other, x.label)),
          el('span', { class: 'bar' }, bar),
          el('span', { class: 'vl', text: `${metric.money ? yen(v) : num(v)}（${share}%）` }));
      })));
  } catch (e) {
    if (host.isConnected) {
      host.replaceChildren(el('p', { class: 'muted small', text: '読み込めませんでした: ' + e.message }));
    }
  }
}

// 前と比べてどう動いたかの目印。
// 伸び率で5段階に分ける。前が0で今が出ていれば「新規」扱い。
const TREND_UP2 = 2.0;     // 2倍以上 → 急上昇
const TREND_UP1 = 1.15;    // 15%以上 → 上昇
const TREND_DN1 = 0.85;    // 15%以上減 → 下降
const TREND_DN2 = 0.5;     // 半分以下 → 急降下

function trendOf(now, prev) {
  const v = Number(now || 0);
  const p = Number(prev || 0);
  if (p === 0 && v === 0) return { key: 'none', mark: '', label: '—', rate: null };
  if (p === 0) return { key: 'new', mark: '★', label: '新規', rate: null };
  if (v === 0) return { key: 'down2', mark: '⇊', label: '急降下', rate: -1 };
  const r = v / p;
  const rate = r - 1;
  if (r >= TREND_UP2) return { key: 'up2', mark: '⇈', label: '急上昇', rate };
  if (r >= TREND_UP1) return { key: 'up1', mark: '↑', label: '上昇', rate };
  if (r <= TREND_DN2) return { key: 'down2', mark: '⇊', label: '急降下', rate };
  if (r <= TREND_DN1) return { key: 'down1', mark: '↓', label: '下降', rate };
  return { key: 'flat', mark: '→', label: '横ばい', rate };
}

// 伸び率の表示（+120% / −45%）
function rateText(rate) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '';
  const pct100 = rate * 100;
  const sign = pct100 > 0 ? '+' : pct100 < 0 ? '−' : '±';
  const abs = Math.abs(pct100);
  return `${sign}${abs >= 1000 ? Math.round(abs) : abs.toFixed(abs < 10 ? 1 : 0)}%`;
}

function trendNode(t) {
  if (!t.mark) return null;
  return el('span', { class: `trend is-${t.key}`, title: t.label },
    el('span', { class: 'mk', text: t.mark }),
    t.rate === null ? null : el('span', { class: 'rt', text: rateText(t.rate) }));
}

// 日別ランキング。日付を横に並べて、その下にその日の順位を積む。
function rankDayWidget(rows, metric) {
  const buckets = [...new Set((rows || []).map((x) => String(x.bucket)))].sort();

  // 日 → その日の順位（上位だけ）。
  // 前日の数字は dash_rank_daily が prev として一緒に返してくれるので、
  // 入賞していない日の行を取り寄せる必要はない（sql/018_rank_daily_slim.sql）。
  const byDay = new Map(buckets.map((b) => [b, []]));
  for (const x of rows || []) {
    byDay.get(String(x.bucket))?.push({
      label: x.series,
      value: Number(x[metric.key] || 0),
      prev: Number(x.prev || 0),
    });
  }
  for (const list of byDay.values()) list.sort((a, b) => b.value - a.value);

  const dimSeg = el('div', { class: 'seg' },
    ...[['affiliate', 'アフィリエイター'], ['advertiser', '広告主']].map(([v, label]) =>
      el('button', {
        type: 'button',
        class: `chip${state.rank.dayDim === v ? ' is-active' : ''}`,
        text: label,
        onclick: () => { state.rank.dayDim = v; render(); },
      })));

  const head = el('tr', {}, el('th', { class: 'rowhead', text: '順位' }));
  const bodyRows = Array.from({ length: RANK_DAY_TOP }, (_, i) =>
    el('tr', {}, el('th', { class: 'rowhead', text: `${i + 1}位` })));

  buckets.forEach((b, bi) => {
    const d = new Date(b + 'T00:00:00');
    const kind = dayKind(b, d.getDay());
    const cls = kind ? `is-${kind}` : null;
    head.append(el('th', { class: cls, title: holidayName(b) ? `${b} ${holidayName(b)}` : b },
      b.slice(5).replace('-', '/'),
      el('span', { class: 'wd', text: holidayName(b) ? '祝' : WEEKDAY[d.getDay()] })));

    const prevDay = bi > 0 ? buckets[bi - 1] : null;
    const list = byDay.get(b) || [];
    for (let i = 0; i < RANK_DAY_TOP; i += 1) {
      const hit = list[i];
      if (!hit || hit.value <= 0) {
        bodyRows[i].append(el('td', { class: cls }, el('span', { class: 'muted', text: '—' })));
        continue;
      }
      // 前日の同じ相手とくらべる（順位ではなく、その相手の数字の動き）
      const t = prevDay ? trendOf(hit.value, hit.prev) : { key: 'none', mark: '', label: '', rate: null };
      bodyRows[i].append(el('td', { class: cls },
        el('span', { class: 'day-hit' },
          el('span', { class: 'nm trunc', title: hit.label }, nameNode(state.rank.dayDim, hit.label)),
          el('span', { class: 'vl' },
            metric.money ? compact(hit.value) : num(hit.value),
            trendNode(t)))));
    }
  });

  const table = el('table', { class: 'matrix rank-day' },
    el('thead', {}, head), el('tbody', {}, ...bodyRows));
  const wrap = el('div', { class: 'matrix-wrap' }, table);

  // 直近が見えている状態で開きたいので右端に寄せる
  requestAnimationFrame(() => { wrap.scrollLeft = wrap.scrollWidth; });

  return el('section', { class: 'rank-card is-daily' },
    el('header', { class: 'eb-head' },
      el('h3', { text: `日別 ${metric.label}ランキング` }),
      dimSeg,
      el('span', { class: 'eb-stats', text: `その日ごとの上位${RANK_DAY_TOP}件` })),
    buckets.length ? wrap : el('p', { class: 'empty', text: 'データがありません' }));
}

// ---- 比較 ----------------------------------------------------------------
//
// 2つの枠に別々の相手を入れて、同じ見方で並べる画面。
// 枠ごとに「軸（アフィリエイター/広告主）」と「相手」を選ぶ。
// 見方は 線グラフ / 円グラフ / ランキング、指標は売上ほか。

const VS_PIE = 10;
const VS_RANK_ROWS = 12;
const VS_MAX_PANES = 5;

// 枠の数を変える。いま入っている選択はそのまま残す。
function setVersusPanes(n) {
  const v = state.versus;
  const want = Math.max(2, Math.min(n, VS_MAX_PANES));
  while (v.panes.length < want) v.panes.push({ dim: 'affiliate', picked: [], data: null });
  v.panes.length = want;
}

async function renderVersus() {
  const v = state.versus;
  const metric = CMP_METRIC[v.metric];
  const panes = $('#vs-panes');
  const n = v.panes.length;

  // 左右なら横に n 枚、上下なら縦に n 枚。
  // 4枚以上を横一列にすると1枚が細すぎるので、その場合だけ2段に折る。
  if (v.layout === 'col') {
    panes.style.gridTemplateColumns = 'minmax(0, 1fr)';
    panes.style.gridTemplateRows = `repeat(${n}, minmax(0, 1fr))`;
  } else {
    const across = n >= 4 ? Math.ceil(n / 2) : n;
    panes.style.gridTemplateColumns = `repeat(${across}, minmax(0, 1fr))`;
    panes.style.gridTemplateRows = `repeat(${Math.ceil(n / across)}, minmax(0, 1fr))`;
  }

  // 枠ごとの候補（軸が同じなら1回で済ませる）
  const need = [...new Set(v.panes.map((p) => p.dim))];
  const lists = {};
  await Promise.all(need.map(async (d) => { lists[d] = await api.dimension(state.filter, d, 300); }));

  // 何も選んでいない枠は、売上の上位から1件だけ入れておく（空の画面だと何も分からない）
  v.panes.forEach((p, i) => {
    if (!p.picked.length && lists[p.dim]?.length) p.picked = [lists[p.dim][i]?.label || lists[p.dim][0].label];
  });

  // 枠の数だけ問い合わせが増えるので、まとめて投げずに順に取る
  // （小さいインスタンスだと一斉に投げた側から詰まる）
  const data = [];
  for (const p of v.panes) data.push(await loadVersusPane(p, v));
  v.panes.forEach((p, i) => { p.data = data[i]; });

  // グラフは canvas を DOM に入れてから描く
  // （非表示の器で初期化すると Chart.js が 0x0 のまま固まる）
  const draws = [];
  const built = v.panes.map((p, i) => versusPane(i, p, lists[p.dim] || [], v, metric, draws));
  panes.replaceChildren(...built);
  for (const d of draws) d();
}

async function loadVersusPane(pane, v) {
  if (!pane.picked.length) return null;
  const scope = pane.dim === 'advertiser'
    ? { advertisers: pane.picked } : { affiliates: pane.picked };
  const other = OTHER[pane.dim];
  const [ts, breakdown, bands] = await Promise.all([
    api.timeseries(state.filter, 'day', scope),
    api.dimension(state.filter, other, 60, null, scope, state.versus.metric),
    // 線グラフを内訳で塗り分けるための日別
    api.compare(state.filter, other, null, 'day', ENTITY_BANDS, scope),
  ]);
  return {
    ts, breakdown, bands: bands || [],
    daily: dailyRows(ts, state.filter.from, state.filter.to),
  };
}

function versusPane(index, pane, candidates, v, metric, draws) {
  const label = String.fromCharCode(65 + index);          // A / B
  const other = OTHER[pane.dim];
  const safe = `vs${index}`;

  // 見出し: 枠の名前 + 軸の切り替え + 相手を選ぶドロップダウン
  const dimSeg = el('div', { class: 'seg' },
    ...[['affiliate', 'アフィリエイター'], ['advertiser', '広告主']].map(([val, text]) =>
      el('button', {
        type: 'button',
        class: `chip${pane.dim === val ? ' is-active' : ''}`,
        text,
        onclick: () => { pane.dim = val; pane.picked = []; render(); },
      })));

  // 1件だけ選んでいるときは、その名前を押してその相手のページへ行けるようにする
  const title = pane.picked.length === 1
    ? nameNode(pane.dim, pane.picked[0])
    : pickedLabel(pane);
  const head = el('header', { class: 'eb-head' },
    el('h3', {}, el('span', { class: 'vs-tag', text: label }), title),
    dimSeg,
    versusPicker(pane, candidates));

  const body = el('div', { class: 'vs-body' });
  if (!pane.data) {
    body.append(el('p', { class: 'empty', text: '相手を選んでください' }));
    return el('section', { class: 'vs-pane' }, head, body);
  }

  const totals = paneTotals(pane.data, metric);
  head.append(el('span', { class: 'eb-stats', text: `${metric.label} ${fmtMetric(totals, metric)}` }));

  if (v.mode === 'line') {
    const cid = `c-${safe}-line`;
    body.append(el('div', { class: 'chart-wrap' }, el('canvas', { id: cid })));

    // 売上なら内訳で塗り分ける。ほかの指標や内訳が無い場合は、合計の線だけ。
    // （CVR は足し算にならないので塗り分けない）
    const canBand = metric.key === 'sales' && pane.data.bands?.length;
    if (canBand) {
      const { labels, series } = bandSeries(pane.data.bands, v.grain, v.hiddenBands);
      body.append(chartLegend(cid, series, other, v.hiddenBands));
      draws.push(() => ch.area(cid, labels, series, {
        money: true, filled: v.filled, legend: false,
      }));
    } else {
      const pts = rollup(pane.data.daily, v.grain);
      draws.push(() => ch.line(cid, pts.map((r) => r.label), [
        { label: `${label}: ${metric.label}`, data: pts.map((r) => metricOfRow(r, metric)), fill: v.filled },
      ], { money: metric.money }));
    }
  } else if (v.mode === 'pie') {
    const { labels, values } = pieParts(pane.data.breakdown, metric.key, VS_PIE);
    const cid = `c-${safe}-pie`;
    const total = values.reduce((a, x) => a + x, 0);
    body.append(el('div', { class: 'chart-wrap' }, el('canvas', { id: cid })),
      el('ul', { class: 'ref-links' }, ...labels.map((label, i) => {
        const share = total ? ((values[i] / total) * 100).toFixed(1) : '0.0';
        const sw = el('i');
        sw.style.background = ch.color(i);
        return el('li', {}, sw,
          el('span', { class: 'nm trunc', title: label },
            label === 'その他' ? label : nameNode(other, label)),
          el('span', { class: 'vl', text: `${share}%` }));
      })));
    draws.push(() => ch.pie(cid, labels, values, { legend: false }));
  } else {
    const rows = pane.data.breakdown.slice()
      .sort((a, b) => Number(b[metric.key] || 0) - Number(a[metric.key] || 0))
      .slice(0, VS_RANK_ROWS);
    body.append(el('div', { class: 'table-wrap' }, el('table', { class: 'rank-table' },
      el('thead', {}, el('tr', {},
        el('th', { class: 'num', text: '順位' }),
        el('th', { text: LIST_LABEL[other] }),
        el('th', { class: 'num', text: metric.label }))),
      el('tbody', {}, ...(rows.length
        ? rows.map((r, i) => el('tr', {},
          el('td', { class: 'num rank-no', text: String(i + 1) }),
          el('td', { class: 'trunc', title: r.label }, nameNode(other, r.label)),
          el('td', { class: 'num strong', text: fmtMetric(Number(r[metric.key] || 0), metric) })))
        : [el('tr', {}, el('td', { class: 'empty', colspan: 3, text: 'データがありません' }))])))));
  }

  return el('section', { class: 'vs-pane' }, head, body);
}

function pickedLabel(pane) {
  if (!pane.picked.length) return '未選択';
  return pane.picked.length === 1 ? pane.picked[0] : `${pane.picked.length}件`;
}

// 枠ごとの相手選び。フィルタ帯のドロップダウンと同じ作り。
function versusPicker(pane, candidates) {
  const dd = el('details', { class: 'dropdown vs-pick' });
  const summary = el('summary', { text: '相手を選ぶ' });
  const menu = el('div', { class: 'menu' });

  const search = el('input', { type: 'search', class: 'menu-search', placeholder: '検索' });
  const rowsHost = el('div', { class: 'vs-pick-list' });

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const list = q
      ? candidates.filter((r) => String(r.label).toLowerCase().includes(q))
      : candidates;
    rowsHost.replaceChildren(...list.slice(0, 300).map((r) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = pane.picked.includes(r.label);
      cb.addEventListener('change', () => {
        const set = new Set(pane.picked);
        if (cb.checked) set.add(r.label);
        else set.delete(r.label);
        pane.picked = candidates.map((x) => x.label).filter((l) => set.has(l));
        render();
      });
      return el('label', { class: 'pick' }, cb,
        el('span', { class: 'name', text: r.label }),
        el('span', { class: 'cmp-sub', text: '¥' + compact(r.sales) }));
    }));
  };
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  menu.append(el('div', { class: 'menu-tools' }, search,
    el('div', { class: 'seg' },
      el('button', {
        type: 'button', class: 'chip', text: 'すべて',
        onclick: () => { pane.picked = candidates.map((x) => x.label); render(); },
      }),
      el('button', {
        type: 'button', class: 'chip', text: '全員外す',
        onclick: () => { pane.picked = []; render(); },
      }))), rowsHost);
  draw();

  dd.append(summary, menu);
  dd.addEventListener('toggle', () => { if (dd.open) placeMenu(dd); });
  return dd;
}

// 枠の合計。CVR だけは足せないので、成果とクリックから出し直す。
function paneTotals(data, metric) {
  const sum = (k) => data.ts.reduce((a, r) => a + Number(r[k] || 0), 0);
  if (metric.key === 'cvr') {
    const clicks = sum('clicks');
    return clicks ? (sum('conversions') / clicks) * 100 : null;
  }
  return sum(metric.key);
}

function metricOfRow(row, metric) {
  if (metric.key === 'cvr') return null;   // 比率は日別にまとめ直せない
  return Number(row[metric.key] ?? row.sales ?? 0);
}

function fmtMetric(v, metric) {
  if (v === null || v === undefined) return '—';
  if (metric.key === 'cvr') return pct(v);
  return metric.money ? yen(v) : num(v);
}

// ---- 成果データ ----------------------------------------------------------

// 見出しから絞り込める列（値の一覧を出せるもの）。
// 発生日時や金額のように値が散らばる列は、一覧にしても選べないので入れない。
const DETAIL_DEFAULT_SORT = { key: 'occurred_at', dir: 'desc' };

const DETAIL_FILTERABLE = new Set([
  'status', 'advertiser_id', 'affiliate_id', 'product_name',
  'ad_name', 'campaign', 'reward_rate', 'pay_status', 'device', 'os',
]);

async function renderDetail() {
  const d = state.detail;
  const rows = await api.conversions(
    state.filter, d.search, d.size, d.page * d.size, d.colFilters, d.sort);

  // 何ページも送ったあとで期間や絞り込みを変えると、件数が減って
  // 「ページの先」を見に行ったままになり、表が丸ごと空になる。
  // その場合は黙って1ページ目に戻す。
  if (!rows.length && d.page > 0) {
    d.page = 0;
    return renderDetail();
  }

  d.rows = rows;
  d.total = rows.length ? Number(rows[0].total_count) : 0;

  // 0件のときは、条件のどこが効いているのかまで出す。
  // （クリックしか無い月を選んでいる、が一番よくある）
  if (!rows.length) {
    showDetailEmpty(d.search
      ? `「${d.search}」に当てはまる成果がありません`
      : 'この条件に当てはまる成果がありません');
    return;
  }

  // 既定から動いているものがあるときだけ「元に戻す」を出す
  const nFilters = activeColFilters().length;
  const sorted = d.sort.key !== DETAIL_DEFAULT_SORT.key || d.sort.dir !== DETAIL_DEFAULT_SORT.dir;
  const changed = [];
  if (nFilters) changed.push(`絞り込み${nFilters}列`);
  if (sorted) changed.push('並べ替え');
  if (d.search) changed.push('検索');
  const reset = $('#detail-reset');
  reset.hidden = changed.length === 0;
  reset.textContent = `表示を元に戻す（${changed.join('・')}）`;
  $('#detail-count').textContent = `${num(d.total)} 件中 ${d.total ? d.page * d.size + 1 : 0}〜${d.page * d.size + rows.length} 件を表示`;
  const pages = Math.max(Math.ceil(d.total / d.size), 1);
  $('#detail-page').textContent = `${d.page + 1} / ${pages} ページ`;
  $('#detail-prev').disabled = d.page === 0;
  $('#detail-next').disabled = d.page + 1 >= pages;

  // 既定は主要8列だけ。残りは「全列」で出す。
  const core = [
    { key: 'occurred_at', label: '発生日時', render: (r) => fmtDateTime(r.occurred_at), cellClass: 'num' },
    { key: 'status', label: 'ステータス', render: (r) => statusBadge(r.status), cellClass: null },
    { key: 'advertiser_id', label: '広告主', type: 'text', cellClass: 'trunc',
      render: (r) => nameNode('advertiser', r.advertiser_id) },
    { key: 'affiliate_id', label: 'アフィリエイター', type: 'text', cellClass: 'trunc',
      render: (r) => nameNode('affiliate', r.affiliate_id) },
    { key: 'product_name', label: '商品名', type: 'text' },
    { key: 'qty', label: '数量', type: 'num' },
    { key: 'sale_price', label: '販売価格', type: 'yen' },
    { key: 'reward', label: '報酬額', type: 'yen' },
  ];
  const extra = [
    { key: 'ad_name', label: '広告名', type: 'text' },
    { key: 'campaign', label: 'キャンペーン', type: 'text' },
    { key: 'reward_rate', label: '報酬率', type: 'text', cellClass: 'num' },
    { key: 'pay_status', label: '支払い', type: 'text' },
    { key: 'device', label: 'デバイス', type: 'text' },
    { key: 'os', label: 'OS', type: 'text' },
    { key: 'first_referrer', label: '初回リファラ', type: 'text', cellClass: 'trunc',
      render: (r) => hostLink(r.first_referrer) },
    // 報酬率がクッキーの古さで下がるので、初回クリックからの日数が要る。
    // ステータス変更日は、古い成果がまとめて登録された日を見つけるのに使う。
    { key: 'first_click_at', label: '初回クリック', cellClass: 'num',
      render: (r) => fmtDateTime(r.first_click_at) },
    { key: 'click_age', label: '初回からの日数', cellClass: 'num', sortKey: 'first_click_at',
      render: (r) => daysBetween(r.first_click_at, r.occurred_at) },
    { key: 'last_click_at', label: '最終クリック', cellClass: 'num',
      render: (r) => fmtDateTime(r.last_click_at) },
    { key: 'status_changed_at', label: 'ステータス変更', cellClass: 'num',
      render: (r) => fmtDateTime(r.status_changed_at) },
    { key: 'order_id', label: '注文ID', type: 'text' },
  ];
  const cols = $('#detail-allcols').checked ? [...core, ...extra] : core;

  renderTable($('#t-detail'), cols, rows, {
    empty: '該当する成果がありません',
    externalSort: d.sort,                       // 並べ替えはサーバ側
    onSort: (col) => {
      // 計算して出している列（初回からの日数）は、元になる列で並べ替える
      const sk = col.sortKey || col.key;
      d.sort = d.sort.key === sk
        ? { key: sk, dir: d.sort.dir === 'asc' ? 'desc' : 'asc' }
        : { key: sk, dir: col.type === 'text' ? 'asc' : 'desc' };
      d.page = 0;
      renderDetail();
    },
    headerAddon: (col) => (DETAIL_FILTERABLE.has(col.key) ? filterButton(col) : null),
  });
}

// ---- 表計算ソフト風の列フィルタ ------------------------------------------
// 見出しの漏斗を押すと、その列に入っている値の一覧が出る。
// チェックした値だけに絞る。絞り込みも並べ替えもサーバ側でやるので、
// 画面に出ていない行にもちゃんと効く。

function activeColFilters() {
  return Object.keys(state.detail.colFilters || {});
}

function filterButton(col) {
  const on = Boolean(state.detail.colFilters?.[col.key]);
  const btn = el('button', {
    type: 'button',
    class: `th-tool${on ? ' is-on' : ''}`,
    title: on ? 'この列で絞り込み中' : '値で絞り込む',
    'aria-label': `${col.label} で絞り込む`,
  });
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openColumnMenu(col, btn);
  });
  return btn;
}

let colMenu = null;

function closeColumnMenu() {
  colMenu?.remove();
  colMenu = null;
}

document.addEventListener('click', (e) => {
  if (colMenu && !e.target.closest('.col-menu') && !e.target.closest('.th-tool')) closeColumnMenu();
});
addEventListener('resize', closeColumnMenu);

async function openColumnMenu(col, anchor) {
  const open = colMenu?.dataset.col === col.key;
  closeColumnMenu();
  if (open) return;                    // 同じ列をもう一度押したら閉じるだけ

  const d = state.detail;
  const menu = el('div', { class: 'col-menu', 'data-col': col.key });
  menu.dataset.col = col.key;
  menu.append(el('p', { class: 'muted small', text: '読み込み中…' }));
  document.body.append(menu);
  colMenu = menu;
  placeAt(menu, anchor);

  let values;
  try {
    values = await api.conversionValues(state.filter, col.key, d.search, d.colFilters);
  } catch (err) {
    menu.replaceChildren(el('p', { class: 'muted small', text: '読み込めませんでした: ' + err.message }));
    return;
  }
  if (colMenu !== menu) return;        // 待っている間に閉じられた

  // いま選んでいる値。未設定なら「全部入り」として見せる。
  const picked = d.colFilters[col.key] ?? null;
  const isOn = (v) => picked === null || picked.includes(v);

  const apply = (list) => {
    // 全部選んだ状態は「絞っていない」と同じ扱いにする
    if (list === null || list.length === values.length) delete d.colFilters[col.key];
    else d.colFilters[col.key] = list;
    d.page = 0;
    closeColumnMenu();
    renderDetail();
  };

  const sortBtn = (dir, text) => el('button', {
    type: 'button',
    class: `chip${d.sort.key === col.key && d.sort.dir === dir ? ' is-active' : ''}`,
    text,
    onclick: () => {
      d.sort = { key: col.key, dir };
      d.page = 0;
      closeColumnMenu();
      renderDetail();
    },
  });

  const search = el('input', { type: 'search', class: 'menu-search', placeholder: '値を検索' });
  const list = el('div', { class: 'col-menu-list' });

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = q ? values.filter((v) => String(v.value).toLowerCase().includes(q)) : values;
    list.replaceChildren(...(shown.length
      ? shown.map((v) => {
        const cb = el('input', { type: 'checkbox', value: v.value });
        cb.checked = isOn(v.value);
        cb.addEventListener('change', () => {
          const cur = new Set(picked === null ? values.map((x) => x.value) : picked);
          if (cb.checked) cur.add(v.value);
          else cur.delete(v.value);
          apply(values.map((x) => x.value).filter((x) => cur.has(x)));
        });
        return el('label', { class: 'pick' }, cb,
          el('span', { class: 'name', text: v.value }),
          el('span', { class: 'cmp-sub', text: num(v.n) }));
      })
      : [el('p', { class: 'muted small', text: '該当なし' })]));
  };
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  const visibleValues = () => {
    const q = search.value.trim().toLowerCase();
    return (q ? values.filter((v) => String(v.value).toLowerCase().includes(q)) : values)
      .map((v) => v.value);
  };

  menu.replaceChildren(
    el('div', { class: 'col-menu-head' },
      el('div', { class: 'seg' }, sortBtn('asc', '昇順'), sortBtn('desc', '降順')),
      search,
      el('div', { class: 'seg' },
        el('button', { type: 'button', class: 'chip', text: 'すべて', onclick: () => apply(null) }),
        el('button', {
          type: 'button', class: 'chip', text: '表示中を選ぶ',
          title: '検索で絞った値だけを選ぶ',
          onclick: () => apply(visibleValues()),
        }),
        el('button', { type: 'button', class: 'chip', text: '全部外す', onclick: () => apply([]) }))),
    list,
  );
  draw();
  placeAt(menu, anchor);
}

// ポップアップを、押したボタンの真下（画面からはみ出すなら内側に寄せて）置く
function placeAt(node, anchor) {
  const a = anchor.getBoundingClientRect();
  node.style.top = `${a.bottom + 4}px`;
  node.style.left = '0px';
  const w = node.offsetWidth;
  node.style.left = `${Math.min(Math.max(8, a.left - 10), Math.max(8, innerWidth - w - 8))}px`;
  node.style.maxHeight = `${Math.max(200, innerHeight - a.bottom - 20)}px`;
}

// ---- CSV 出力 ----------------------------------------------------------

// 成果データは画面に出ている100件だけでなく、条件に合う全件を出す。
// 1回で取ると重いので、ページ送りしながら集める。
// 小さいインスタンスなので、まとめて投げると後続が詰まってタイムアウトする。
// 1回あたりを軽くして、間にひと呼吸置く。
const CSV_PAGE = 500;
const CSV_GAP = 120;

async function fetchAllConversions() {
  const d = state.detail;
  const out = [];
  let total = Infinity;

  while (out.length < total) {
    const rows = await api.conversions(
      state.filter, d.search, CSV_PAGE, out.length, d.colFilters, d.sort);
    if (!rows.length) break;
    total = Number(rows[0].total_count) || rows.length;
    out.push(...rows);
    if (rows.length < CSV_PAGE || out.length >= total) break;
    toast(`CSVを作成中… ${num(out.length)} / ${num(total)} 件`);
    await new Promise((r) => setTimeout(r, CSV_GAP));
  }
  return out;
}

async function exportCsv(kind) {
  const stamp = `${state.filter.from}_${state.filter.to}`;
  if (kind === 'summary') {
    downloadCsv(`日別売上_${stamp}.csv`,
      ['日付', '売上', 'アフィリエイター報酬額', `想定マネートラック報酬(${mtRate()}%)`, '成果件数'],
      (state.summaryRows || []).map((r) => [r.bucket, r.sales, r.reward, r.mt, r.conversions]));
  } else if (kind === 'rank-affiliate' || kind === 'rank-advertiser') {
    const dim = kind === 'rank-affiliate' ? 'affiliate' : 'advertiser';
    const r = state.dayRanks?.[dim];
    if (!r) { toast('まだ読み込めていません'); return; }
    const label = ENT_LABEL[dim];
    const metric = r.metric || DAYRANK_METRICS[0];
    const rows = [];
    for (const d of r.days) {
      const hit = r.ranked.get(d.bucket);
      const total = d[metric.key] || 0;
      (hit?.list || []).forEach((x, i) => rows.push([
        d.bucket, i + 1, x.name, x.value,
        total > 0 ? ((x.value / total) * 100).toFixed(1) : '', total,
      ]));
    }
    downloadCsv(`日別${label}ランキング_${metric.label}_${stamp}.csv`,
      ['日付', '順位', label, metric.label, '占有率(%)', `その日の${metric.label}合計`], rows);
  } else if (kind === 'compare') {
    // グラフに出ている内訳をそのまま（系列 × 期間）出す
    downloadCsv(`内訳_${stamp}.csv`,
      ['系列', '期間', 'クリック', '成果', 'CVR(%)', '売上', '報酬額'],
      (state.compare.rows || []).map((r) =>
        [r.series, r.bucket, r.clicks, r.conversions, r.cvr, r.sales, r.reward]));
  } else if (kind === 'versus') {
    // 2つの枠を、枠ごとの内訳として並べて出す
    const v = state.versus;
    const rows = [];
    v.panes.forEach((p, i) => {
      const tag = String.fromCharCode(65 + i);
      for (const b of p.data?.breakdown || []) {
        rows.push([tag, p.picked.join(' / '), b.label, b.conversions, b.sales, b.reward, b.clicks]);
      }
    });
    downloadCsv(`比較_${stamp}.csv`,
      ['枠', '選んだ相手', '内訳', '成果件数', '売上', '報酬額', 'クリック'], rows);
  } else if (kind === 'advertiser' || kind === 'affiliate') {
    downloadCsv(`${LIST_LABEL[kind]}別_${stamp}.csv`,
      [LIST_LABEL[kind], '成果件数', '売上', '報酬額', 'クリック', 'CVR(%)'],
      (state.list[kind].rows || []).map((r) =>
        [r.label, r.conversions, r.sales, r.reward, r.clicks, r.cvr]));
  } else if (kind === 'rank') {
    // 出ているランキングを、種類ごとに1つのファイルへまとめる
    const r = state.rank;
    const metric = CMP_METRIC[r.metric];
    const rows = [];
    for (const p of RANK_PARTS) {
      const src = r.data?.[p.key];
      if (!src) continue;
      src.slice()
        .sort((a, b) => Number(b[metric.key] || 0) - Number(a[metric.key] || 0))
        .forEach((x, i) => rows.push([p.label, i + 1, x.label, x.conversions, x.sales, x.reward, x.clicks]));
    }
    downloadCsv(`ランキング_${metric.label}_${stamp}.csv`,
      ['種類', '順位', '名前', '成果件数', '売上', '報酬額', 'クリック'], rows);
  } else if (kind === 'conversions') {
    // 画面は100件ずつだが、CSV は条件に合う全件を出す
    busy(true);
    try {
      const all = await fetchAllConversions();
      if (!all.length) { toast('出力する成果がありません'); return; }
      downloadCsv(`成果データ_${stamp}.csv`,
        ['発生日時', 'ステータス', '広告主', 'アフィリエイター', '商品名', '広告名', 'キャンペーン',
          '数量', '販売価格', '報酬額', '報酬率', '支払い状況', 'デバイス', 'OS', '初回リファラ',
          '初回クリック', '初回からの日数', '最終クリック', 'ステータス変更', '注文ID'],
        all.map((r) => [
          r.occurred_at, r.status, r.advertiser_id, r.affiliate_id, r.product_name, r.ad_name, r.campaign,
          r.qty, r.sale_price, r.reward, r.reward_rate, r.pay_status, r.device, r.os, r.first_referrer,
          r.first_click_at, daysBetween(r.first_click_at, r.occurred_at), r.last_click_at, r.status_changed_at,
          r.order_id]));
      toast(`${num(all.length)} 件を出力しました`);
    } catch (e) {
      toast('CSVを作れませんでした: ' + e.message);
    } finally {
      busy(false);
    }
  }
}

// ---- 小物 --------------------------------------------------------------

let busyCount = 0;
function busy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  $('#busy').hidden = busyCount === 0;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

// テーマが切り替わったらチャートを描き直す
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  ch.destroyAll();
  render();
});
