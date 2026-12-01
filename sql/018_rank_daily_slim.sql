-- =====================================================================
--  日別ランキングの返す行数を、その日の上位だけに絞る
--
--  017 では「期間中に一度でも上位に入った相手の、全日ぶん」を返していた。
--  前日とくらべる矢印（⇈ ↑ → ↓ ⇊）のために、入賞していない日の数字も
--  手元に要るからだった。
--
--  ところがこれだと行数が跳ね上がる。アフィリエイター軸で3か月だと、
--  一度でも上位10位に入る人が数百人になり、その全員の全活動日ぶんが返る。
--  画面が出るまで待たされる原因になっていた。
--
--  そこで前日の数字を prev 列として一緒に返し、返す行は
--  「その日の上位 p_top 件」だけにする。
--  行数は 日数 × p_top で頭打ちになる（90日なら900行）。
--  矢印も、入賞していない日の数字を prev が持っているので正しく出せる。
--
--  prev は「カレンダー上の前日」。表示していない日が前日でも正しく拾う。
--
--  返す列が増えるので、いったん drop してから作り直す。
--  消えるのは関数の定義だけで、データには触らない。
--
--  Supabase の SQL Editor に全文貼って Run。
-- =====================================================================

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
    where k2.clicked_at >= public.jst_start(p_from)
      and k2.clicked_at <  public.jst_start(p_to + 1)
      and (p_advertisers is null or array_length(p_advertisers, 1) is null or k2.advertiser_id = any(p_advertisers))
      and (p_affiliates is null or array_length(p_affiliates, 1) is null or k2.affiliate_id = any(p_affiliates))
      and (case p_dim when 'advertiser' then k2.advertiser_id else k2.affiliate_id end) is not null
    group by 1, 2
  ), ov as (
    -- 成果しか無い日・クリックしか無い日のどちらも落とさない。
    -- v は「並べるのに使う値」。p_order で中身が変わる。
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
    -- 0 の相手は順位に入れない。静かな日に 0 で枠が埋まるのを防ぐ。
    -- 同じ値のときは名前順にして、日によって入れ替わらないようにする。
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
