// マネートラックのセッションを温めるだけの処理。取り込みはしない。
//
//   node sync/keepalive.mjs
//
// なぜ要るか:
//   このアカウントには remember_user_token が発行されない。復帰用の手立てが
//   無いので、頼れるのはセッション（_mt_session_id）だけになる。
//   ところが実測ではセッションは**約1日**で切れる。取り込みは1日1回なので、
//   走るころにはもう切れていて、毎日人が貼り直すことになっていた。
//   （11/26入れ直し→11/27切れ、11/27入れ直し→11/28切れ）
//
//   Devise の timeout は「最後に触ってからの経過時間」で測る。つまり
//   切れる前に触りさえすれば、そこから数え直しになる。
//   そこで数時間おきにページを1枚読むだけの処理を回し、そのたびに
//   新しくなった Cookie を MT_COOKIE へ書き戻す。鎖がつながっているかぎり
//   セッションは切れず、人の貼り直しは要らなくなる。
//
// やらないこと:
//   広告主への成り代わりはしない。監査ログ（/activities_log）に
//   「log in as」を1日に何件も残さないため。読むのは /merchants の1枚だけ。
//
// 落ち方:
//   セッションが切れていても **終了コードは 0** にしてある。
//   数時間おきに失敗通知が飛ぶと、本当に見たい取り込みの失敗が埋もれるため。
//   切れたことは1日1回の取り込み（daily-sync）の失敗で分かる。

import { Session, readAdminContext } from './mt.mjs';
import { saveCookie } from './ghsecret.mjs';

const log = (...a) => console.log(...a);

const s = new Session(process.env.MT_COOKIE);

try {
  await readAdminContext(s);
  log('セッションは有効です');
  await saveCookie(s.header(), log);
} catch (err) {
  // ここで落とさない（上の「落ち方」参照）
  log('⚠ セッションを温められませんでした: ' + (err && err.message ? err.message : err));
  log('  取り込み（毎日の取り込み）が失敗したら MT_COOKIE を入れ直してください。');
  log('  入れ直し方は docs/daily-sync.md に書いてあります。');
}
