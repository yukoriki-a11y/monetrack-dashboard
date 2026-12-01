-- =====================================================================
--  使わないクリックを集計しないようにする
--
--  サマリーを開くと、問い合わせが3本飛ぶ:
--    dash_timeseries（日別明細と推移グラフ）
--    dash_rank_daily × 2（アフィリエイター／広告主のランキング）
--  このすべてが、期間ぶんの clicks をまるごと集計していた。CVR 列を
--  返す作りになっているため。
--
--  ところがサマリーはクリックもCVRも画面に出していない。
--  ランキングも報酬額・売上・件数で並べているときはクリックを見ない。
--  clicks は成果より桁違いに多いので、使わない数字のために毎回
--  いちばん大きいテーブルを舐めていたことになる。
--  （2026-12-01、画面が出るまで20〜30秒という指摘から調査）
--
--  そこで読むかどうかを条件にする。
--    dash_timeseries … p_clicks（既定 true。いままでと同じ）
--    dash_rank_daily … p_order = 'clicks' のときだけ
--
--  where の条件が false に決まると、Postgres はそのテーブルを
--  まったく読まない（One-Time Filter）。
--
--  既定を true にしてあるのは、クリックを出している画面（比較・
--  広告主/アフィリエイターの詳細）を壊さないため。
--  サマリーだけが false を渡す。
--
--  Supabase の SQL Editor に全文貼って Run。
--  テーブルとデータには触りません。関数の作り直しだけです。
--  ⚠ 引数が増えるので先に古い定義を drop します（destructive の警告が出ます）。
-- =====================================================================

drop function if exists public.dash_timeseries(date, date, text[], text[], text, text[]);

create or replace function public.dash_timeseries(
  p_from date,
  p_to date,
  p_statuses text[] default null,
  p_advertisers text[] default null,
  p_grain text default 'day',
  p_affiliates text[] default null,
  p_clicks boolean default true
) returns table(
  bucket date, conversions bigint, sales numeric,
  reward numeric, clicks bigint, cvr numeric
) language sql security invoker stable as $$
  with g as (
    select case when p_grain in ('day','week','month') then p_grain else 'day' end as unit
  ), cv as (
    select date_trunc((select unit from g), c.occurred_at at time zone 'Asia/Tokyo')::date as b,
           count(*) as n,
           coalesce(sum(c.sale_price), 0) as s,
           coalesce(sum(c.reward), 0) as r
    from public.conversions c
    where c.occurred_at >= public.jst_start(p_from)
      and c.occurred_at <  public.jst_start(p_to + 1)
      and (p_statuses is null or array_length(p_statuses, 1) is null or c.status = any(p_statuses))
      and (p_advertisers is null or array_length(p_advertisers, 1) is null or c.advertiser_id = any(p_advertisers))
      and (p_affiliates is null or array_length(p_affiliates, 1) is null or c.affiliate_id = any(p_affiliates))
    group by 1
  ), ck as (
    select date_trunc((select unit from g), k.clicked_at at time zone 'Asia/Tokyo')::date as b,
           count(*) as n
    from public.clicks k
    where p_clicks                       -- ← false なら clicks を一切読まない
      and k.clicked_at >= public.jst_start(p_from)
      and k.clicked_at <  public.jst_start(p_to + 1)
      and (p_advertisers is null or array_length(p_advertisers, 1) is null or k.advertiser_id = any(p_advertisers))
      and (p_affiliates is null or array_length(p_affiliates, 1) is null or k.affiliate_id = any(p_affiliates))
    group by 1
  )
  select
    coalesce(cv.b, ck.b), coalesce(cv.n, 0), coalesce(cv.s, 0),
    coalesce(cv.r, 0), coalesce(ck.n, 0),
    case when coalesce(ck.n, 0) = 0 then null
         else round(coalesce(cv.n, 0)::numeric * 100 / ck.n, 3) end
  from cv full outer join ck on cv.b = ck.b
  order by 1
$$;

-- ---------------------------------------------------------------------
-- 日別ランキング。018（行数を絞る・prev を返す）の内容もここに入れてある。
-- **018 を流していなくても、これ1本で足りる。**
--
-- 017 からは返す列が1つ増える（prev）ので、先に古い定義を drop する。
-- 引数は同じなので create or replace では差し替えられない
-- （42P13: cannot change return type of existing function）。
-- ---------------------------------------------------------------------

drop function if exists public.dash_rank_daily(date, date, text[], text, integer, text, text[], text[]);

create or replace function public.dash_rank_daily(
  p_from date,
  p_to date,
  p_statuses text[] default null,
  p_dim text default 'advertiser',
  p_top integer default 10,
  p_order text default 'sales',
  p_advertisers text[] default null,
  p_affiliates text[] default null
) returns table(
  series text, bucket date, conversions bigint,
  sales numeric, reward numeric, clicks bigint, cvr numeric, prev numeric
) language sql security invoker stable as $$
  with cv as (
    select case p_dim when 'advertiser' then c.advertiser_id else c.affiliate_id end as k,
           (c.occurred_at at time zone 'Asia/Tokyo')::date as b,
           count(*) as n,
           coalesce(sum(c.sale_price), 0) as s,
           coalesce(sum(c.reward), 0) as rw
    from public.conversions c
    where c.occurred_at >= public.jst_start(p_from)
      and c.occurred_at <  public.jst_start(p_to + 1)
      and (p_statuses is null or array_length(p_statuses, 1) is null or c.status = any(p_statuses))
      and (p_advertisers is null or array_length(p_advertisers, 1) is null or c.advertiser_id = any(p_advertisers))
      and (p_affiliates is null or array_length(p_affiliates, 1) is null or c.affiliate_id = any(p_affiliates))
      and (case p_dim when 'advertiser' then c.advertiser_id else c.affiliate_id end) is not null
    group by 1, 2
  ), ck as (
    select case p_dim when 'advertiser' then k2.advertiser_id else k2.affiliate_id end as k,
           (k2.clicked_at at time zone 'Asia/Tokyo')::date as b,
           count(*) as n
    from public.clicks k2
    where p_order = 'clicks'             -- ← クリックで並べるときだけ読む
      and k2.clicked_at >= public.jst_start(p_from)
      and k2.clicked_at <  public.jst_start(p_to + 1)
      and (p_advertisers is null or array_length(p_advertisers, 1) is null or k2.advertiser_id = any(p_advertisers))
      and (p_affiliates is null or array_length(p_affiliates, 1) is null or k2.affiliate_id = any(p_affiliates))
      and (case p_dim when 'advertiser' then k2.advertiser_id else k2.affiliate_id end) is not null
    group by 1, 2
  ), ov as (
    select coalesce(cv.k, ck.k) as k,
           coalesce(cv.b, ck.b) as b,
           coalesce(cv.n, 0)    as n,
           coalesce(cv.s, 0)    as s,
           coalesce(cv.rw, 0)   as rw,
           coalesce(ck.n, 0)    as c,
           case p_order
             when 'conversions' then coalesce(cv.n, 0)::numeric
             when 'reward'      then coalesce(cv.rw, 0)
             when 'clicks'      then coalesce(ck.n, 0)::numeric
             else coalesce(cv.s, 0)
           end as v
    from cv full outer join ck on cv.k = ck.k and cv.b = ck.b
  ), ranked as (
    select ov.*, row_number() over (partition by ov.b order by ov.v desc, ov.k) as rk
    from ov
    where ov.v > 0
  )
  select r.k, r.b, r.n, r.s, r.rw, r.c,
         case when r.c = 0 then null
              else round(r.n::numeric * 100 / r.c, 2) end,
         coalesce(p.v, 0)
  from ranked r
  left join ov p on p.k = r.k and p.b = r.b - 1
  where r.rk <= greatest(p_top, 1)
  order by 1, 2
$$;

-- 新しく作った関数には既定で PUBLIC 実行権が付くので、未ログインから剥がし直す
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and (p.proname like 'dash\_%' or p.proname like 'import\_%')
  loop
    execute format('revoke all on function %s from public', fn.sig);
    execute format('revoke all on function %s from anon', fn.sig);
    execute format('grant execute on function %s to authenticated', fn.sig);
  end loop;
end $$;
