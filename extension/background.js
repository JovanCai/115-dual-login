'use strict';

// 只记时间、cookie 名和原因，不记内容。
const LOGIN = ['UID', 'CID', 'SEID', 'KID'];
const REASON = {
  expired: '到期了',
  expired_overwrite: '被 115 网页清掉了',
  explicit: '在本机被删除（导入、清浏览数据或其他扩展）',
  evicted: '被浏览器淘汰了',
};
const replaced = new Map();
let queue = Promise.resolve();

const hasLogin = async () => {
  const all = await chrome.cookies.getAll({ domain: '115.com' });
  return ['UID', 'CID', 'SEID'].every((n) => all.some((c) => c.name === n && c.value));
};

function record(name, reason) {
  const time = Date.now();
  queue = queue.then(async () => {
    const { log = [] } = await chrome.storage.local.get('log');
    const last = log.at(-1);
    if (last && last.reason === reason && time - last.time < 5000) {
      if (name && !last.names.includes(name)) last.names.push(name);
    } else {
      log.push({ time, reason, names: name ? [name] : [] });
    }
    await chrome.storage.local.set({ log: log.slice(-50), present: await hasLogin() });
  }).catch(console.error);
}

chrome.cookies.onChanged.addListener(({ removed, cause, cookie }) => {
  if (!LOGIN.includes(cookie.name) || !/(^|\.)115\.com$/.test(cookie.domain)) return;
  const key = `${cookie.storeId}|${cookie.domain}|${cookie.path}|${cookie.name}`;
  if (removed && cause === 'overwrite') {
    replaced.set(key, cookie.value);
  } else if (removed) {
    record(cookie.name, REASON[cause] || cause);
  } else {
    const old = replaced.get(key);
    replaced.delete(key);
    if (old === undefined) record(cookie.name, '写入了登录');
    else if (old !== cookie.value) record(cookie.name, '换成了新的值');
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const { present } = await chrome.storage.local.get('present');
  if (present && !(await hasLogin())) record(null, 'Chrome 重启后登录不见了');
});
