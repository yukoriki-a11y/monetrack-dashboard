// GitHub Actions の Secret を書き換える。
//
// マネートラックの remember_user_token は、使うたびに新しいものへ差し替わる。
// 保存してある Cookie は1回使った時点で古くなり、次の実行で弾かれる。
// （2026-10-22 に入れ直して、翌日にはもう失敗していた）
//
// そこで実行の最後に、そのとき手元にある最新の Cookie を Secret へ書き戻す。
// 次の実行はその新しい Cookie で始まるので、鎖がつながっているかぎり切れない。
//
// Secret は公開鍵で封をしてから送る決まりなので libsodium を使う。
// 必要な権限は「Secrets: Read and write」だけ。

import sodium from 'libsodium-wrappers';

const API = 'https://api.github.com';

function headers(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'monetrack-daily-sync',
  };
}

// 書き込み先のリポジトリは Actions が教えてくれる（owner/repo の形）
function repoSlug() {
  const r = process.env.GITHUB_REPOSITORY;
  if (!r || !r.includes('/')) throw new Error('GITHUB_REPOSITORY が読めません');
  return r;
}

export async function updateSecret(name, value, token) {
  const repo = repoSlug();

  const keyRes = await fetch(`${API}/repos/${repo}/actions/secrets/public-key`, { headers: headers(token) });
  if (!keyRes.ok) {
    const t = await keyRes.text();
    throw new Error(`公開鍵を取れません (${keyRes.status}): ${t.slice(0, 160)}`);
  }
  const { key, key_id: keyId } = await keyRes.json();

  await sodium.ready;
  const sealed = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(key, sodium.base64_variants.ORIGINAL),
  );
  const encrypted = sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);

  const putRes = await fetch(`${API}/repos/${repo}/actions/secrets/${name}`, {
    method: 'PUT',
    headers: { ...headers(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ encrypted_value: encrypted, key_id: keyId }),
  });
  if (!putRes.ok) {
    const t = await putRes.text();
    throw new Error(`Secret を更新できません (${putRes.status}): ${t.slice(0, 160)}`);
  }
  return putRes.status;   // 201 = 新規, 204 = 上書き
}

// 書き戻してよい Cookie かどうか。
// ログインに関わるものが欠けていたら、壊れた値で上書きしないよう見送る。
export function looksUsable(cookieHeader) {
  const names = String(cookieHeader || '').split(';')
    .map((p) => p.split('=')[0].trim()).filter(Boolean);
  return names.some((n) => /_session/i.test(n));
}

const cookieMap = (s) => {
  const m = new Map();
  for (const part of String(s || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return m;
};

// いま手元にある Cookie を MT_COOKIE へ書き戻す。
// 取り込み（sync.mjs）と、セッションを温めるだけの処理（keepalive.mjs）の
// 両方から呼ぶので、ここに置いてある。
export async function saveCookie(snapshot, log = console.log) {
  const token = process.env.GH_PAT;
  if (!token) { log('（GH_PAT が無いので Cookie の保存は行いません）'); return; }

  const orig = cookieMap(process.env.MT_COOKIE);
  const next = cookieMap(snapshot);

  // 復帰用のトークンだけは、消えていたら元の値を残す。
  // いまは発行されていないので通らないが、復活したときのために残してある。
  if (!next.has('remember_user_token') && orig.has('remember_user_token')) {
    next.set('remember_user_token', orig.get('remember_user_token'));
    log('remember_user_token が消えていたので元の値を引き継ぎました');
  }

  const value = [...next].map(([k, v]) => `${k}=${v}`).join('; ');
  // 値は出さない。名前だけ出して、次に壊れたとき何が欠けたか分かるようにする
  log(`保存する Cookie: ${[...next.keys()].join(', ') || '(空)'}`);

  if (value === process.env.MT_COOKIE) { log('Cookie に変化なし'); return; }
  if (!looksUsable(value)) { log('⚠ Cookie にセッションが見当たらないため保存を見送りました'); return; }

  try {
    const code = await updateSecret('MT_COOKIE', value, token);
    log(`Cookie を更新しました（${code === 201 ? '新規' : '上書き'}）`);
  } catch (err) {
    // ここで落としても取り込み自体は成功しているので、警告だけにする
    console.error('⚠ Cookie を保存できませんでした: ' + err.message);
  }
}
