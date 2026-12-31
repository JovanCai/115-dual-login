'use strict';

const PREFIX = '115S1.';
const ITERATIONS = 600000;
const REQUIRED = ['UID', 'CID', 'SEID'];
const LOGIN = [...REQUIRED, 'KID'];
const KEEP_SECONDS = 30 * 86400;
// 这些是防火墙和统计用的，跟着设备走，不用带过去
const DEVICE_ONLY = /^(acw_|ssxmod_|cdn_sec_tc|aliyungf_tc|hm_|hmaccount)/i;

const $ = (id) => document.getElementById(id);

const toBase64 = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encrypt(data, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, await deriveKey(pass, salt),
    new TextEncoder().encode(JSON.stringify(data))));
  return PREFIX + toBase64(new Uint8Array([...salt, ...iv, ...cipher]));
}

async function decrypt(code, pass) {
  // 微信之类的可能会塞换行进来
  const text = code.replace(/\s+/g, '');
  if (!text.startsWith(PREFIX)) throw new Error('这不是有效的同步码。');
  try {
    const raw = fromBase64(text.slice(PREFIX.length));
    const key = await deriveKey(pass, raw.slice(0, 16));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.slice(16, 28) }, key, raw.slice(28));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error('解密失败：密码不对，或同步码没有复制完整。');
  }
}

const is115 = (domain) => /^\.?([a-z0-9-]+\.)*115\.com$/i.test(domain);
const cookieUrl = (c) =>
  `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;

async function readLogin() {
  const all = await chrome.cookies.getAll({ domain: '115.com' });
  return all.filter((c) => !DEVICE_ONLY.test(c.name));
}

const missing = (cookies) =>
  REQUIRED.filter((name) => !cookies.some((c) => c.name === name && c.value));

function checkImported(cookies) {
  const now = Date.now() / 1000;
  if (!Array.isArray(cookies) || missing(cookies).length) {
    throw new Error('同步码里没有完整的登录信息。');
  }
  if (!cookies.every((c) => is115(c.domain))) {
    throw new Error('同步码包含非 115.com 的内容，已拒绝。');
  }
  if (cookies.some((c) => REQUIRED.includes(c.name) && c.expirationDate <= now)) {
    throw new Error('这份登录已过期，请重新登录并导出。');
  }
}

// 会话 cookie 一退出 Chrome 就没了，给登录用的那几个补上 30 天期限。
const keep = (c) => (LOGIN.includes(c.name) && !c.expirationDate
  ? { ...c, expirationDate: Math.floor(Date.now() / 1000) + KEEP_SECONDS }
  : c);

async function saveCookies(cookies) {
  const failed = [];
  for (const c of cookies) {
    const item = {
      url: cookieUrl(c), name: c.name, value: c.value, path: c.path,
      secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
    };
    if (!c.hostOnly) item.domain = c.domain;
    if (c.expirationDate) item.expirationDate = c.expirationDate;
    const saved = await chrome.cookies.set(item).catch(() => null);
    if (!saved) failed.push(c.name);
  }
  if (failed.some((name) => LOGIN.includes(name))) {
    throw new Error(`浏览器没能写入登录信息：${failed.join('、')}`);
  }
}

async function writeLogin(cookies) {
  for (const c of await readLogin()) {
    await chrome.cookies.remove({ url: cookieUrl(c), name: c.name });
  }
  await saveCookies(cookies.map(keep));
}

async function showLog() {
  const { log = [] } = await chrome.storage.local.get('log');
  $('log').textContent = log.slice().reverse().map((e) =>
    `${new Date(e.time).toLocaleString('zh-CN')}  ${e.names.join('/')} ${e.reason}`,
  ).join('\n') || '还没有记录';
}

async function showLogin() {
  const ok = missing(await readLogin()).length === 0;
  $('login').textContent = ok
    ? '本机有 115 登录信息（是否仍有效以网页为准）'
    : '本机没有 115 登录信息';
}

function passphrase() {
  const pass = $('pass').value;
  if (pass.length < 10) throw new Error('同步密码至少 10 位。');
  return pass;
}

async function exportLogin() {
  const pass = passphrase();
  const cookies = (await readLogin()).map(keep);
  if (missing(cookies).length) throw new Error('请先在本机登录 115.com 再导出。');
  // 本机也要留住，否则这边重启后重新登录，会把另一台踢掉。
  await saveCookies(cookies.filter((c) => LOGIN.includes(c.name)));
  $('code').value = await encrypt(cookies, pass);
  $('code').select();
  const copied = await navigator.clipboard.writeText($('code').value)
    .then(() => true, () => false);
  return copied ? '已复制同步码，发到另一台电脑导入。' : '已生成，请手动复制上面的同步码。';
}

async function importLogin() {
  const cookies = await decrypt($('code').value, passphrase());
  checkImported(cookies);
  await writeLogin(cookies);
  $('code').value = '';
  return '导入完成。打开或刷新 115.com 即可。';
}

function bind(id, action) {
  $(id).addEventListener('click', async () => {
    $('export').disabled = $('import').disabled = true;
    $('status').textContent = '处理中…';
    try {
      $('status').textContent = await action();
    } catch (e) {
      $('status').textContent = e.message;
    }
    await showLogin();
    $('export').disabled = $('import').disabled = false;
  });
}

bind('export', exportLogin);
bind('import', importLogin);
showLogin();
showLog();
chrome.storage.onChanged.addListener(showLog);
