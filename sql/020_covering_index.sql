-- =====================================================================
--  集計に使う列だけを持った索引を足す（カバリングインデックス）
--
--  2026-12-01、サマリーが出るまで12秒かかる件の調査結果:
--
--    Index Scan using conversions_occurred_at_idx on conversions
--      rows=14749  actual time=2.603..897.312
--      Buffers: shared hit=13169
--
--  2か月ぶんの14,749行を取り出すのに13,169ページ（約100MB）読んでいた。
--  1行につき1ページ。conversions は列が40個近くあって1行が太いので、
--  索引で行の場所が分かっても、値を取りに毎回別のページへ飛んでいる。
--
--  集計に要るのは occurred_at / advertiser_id / affiliate_id /
--  status / sale_price / reward の6つだけ。この6つを索引に持たせれば、
--  テーブル本体を読まずに索引だけで答えが出る（Index Only Scan）。
--  読むページ数が1桁減る。
--
--  上の計測はキャッシュに乗った状態での0.9秒。しばらく開いていないと
--  ディスクから読むので何倍にもなる。読む量を減らすのは、冷えている
--  ときほど効く。
--
--  Supabase の SQL Editor に全文貼って Run。
--  データは書き換えません。索引を1つ足すだけです。
--  数十秒かかることがあります。その間この表への書き込みは待たされますが、
--  書き込みは夜の取り込みのときだけなので昼間なら問題ありません。
--
--  ⚠ このあと VACUUM を別に流してください（下に書いてあります）。
--     流さないと Index Only Scan になりません。
-- =====================================================================

create index if not exists conversions_agg_idx
  on public.conversions (occurred_at)
  include (advertiser_id, affiliate_id, status, sale_price, reward);

-- clicks も同じ形にしておく。いまは集計から外しているが、
-- クリックで並べたときにだけ読むので、そのときのために。
create index if not exists clicks_agg_idx
  on public.clicks (clicked_at)
  include (advertiser_id, affiliate_id);

analyze public.conversions;
analyze public.clicks;

-- ---------------------------------------------------------------------
-- このあと、**別の実行**でこれを流すこと（まとめて流すと失敗します）:
--
--   vacuum (analyze) public.conversions;
--
-- Index Only Scan は「このページの行は全部見えている」という印
-- （可視性マップ）が立っていないと使われない。印を立てるのが VACUUM。
-- 流さないと索引を足しても速くならないので、必ず実行すること。
-- ---------------------------------------------------------------------
