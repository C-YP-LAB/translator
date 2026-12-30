// 多通道翻译服务：必应(国内直连) → Google → MyMemory，失败自动降级
// 语言：按调用方传入的 zh-CN / en 目标语言；source 自动检测

const TIMEOUT_MS = 7000; // 单个通道单批次超时

// fetch 带超时：超时即抛错，触发通道降级
async function fetchT(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function normTo(to) { return to === 'zh-CN' ? 'zh-Hans' : (to || 'zh-CN'); }

// 必应：走主进程实现（免 key、ttranslatev3 无 CORS 头，只能由主进程代发）
async function viaBing(lines, to) {
  if (!window.api || !window.api.translateBing) throw new Error('bing ipc missing');
  const arr = await window.api.translateBing(lines, to);
  if (!Array.isArray(arr) || arr.length !== lines.length) throw new Error('bing reply malformed');
  return arr;
}

async function viaGoogle(lines, to) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + to + '&dt=t&'
    + lines.map((q) => 'q=' + encodeURIComponent(q)).join('&');
  const r = await fetchT(url);
  if (!r.ok) throw new Error('google ' + r.status);
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error('google reply malformed');
  return j.map((x) => (x && x[0] && typeof x[0][0] === 'string' ? x[0][0] : ''));
}

async function viaMyMemory(lines, to) {
  const out = await Promise.all(lines.map(async (t) => {
    try {
      const q = t.slice(0, 450);
      const r = await fetchT('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q)
        + '&langpair=auto|' + (to === 'zh-Hans' ? 'zh-CN' : to));
      if (!r.ok) return '';
      const j = await r.json();
      return (j.responseData && j.responseData.translatedText) || '';
    } catch (e) { return ''; }
  }));
  return out;
}

const SERVICES = [viaBing, viaGoogle, viaMyMemory];

// 返回与 lines 等长数组，翻译失败的位置为 null（便于上层提示）
async function translateLines(lines, batch = 16, to = 'zh-CN') {
  const tl = normTo(to);
  const chunks = [];
  let i = 0;
  while (i < lines.length) {
    let n = Math.min(lines.length - i, batch);
    let chars = 0;
    for (let k = i; k < i + n; k++) chars += (lines[k] || '').length;
    while (chars > 1500 && n > 1) { chars -= (lines[i + n - 1] || '').length; n--; }
    chunks.push(lines.slice(i, i + n));
    i += n;
  }
  const out = new Array(lines.length);
  await Promise.all(chunks.map(async (chunk, ci) => {
    let mapped = null;
    for (const svc of SERVICES) {
      try {
        const arr = await svc(chunk, tl);
        if (Array.isArray(arr) && arr.length === chunk.length) { mapped = arr; break; }
      } catch (e) { /* 尝试下一个通道 */ }
    }
    const off = chunks.slice(0, ci).reduce((a, c) => a + c.length, 0);
    for (let k = 0; k < chunk.length; k++) {
      const v = mapped && mapped[k];
      out[off + k] = (typeof v === 'string' && v.trim()) ? v.trim() : null;
    }
  }));
  return out;
}

async function translateText(text, to = 'zh-CN') {
  const [r] = await translateLines([String(text || '')], 1, to);
  return r;
}

function hanRatio(t) {
  const h = (t.match(/[\u4e00-\u9fff]/g) || []).length;
  return t.length ? h / t.length : 0;
}

const TARGET_LANGS = [
  { code: 'zh-CN', name: '中文（简体）' },
  { code: 'en', name: '英语' },
  { code: 'ja', name: '日语' },
  { code: 'ko', name: '韩语' },
  { code: 'fr', name: '法语' },
  { code: 'de', name: '德语' },
  { code: 'es', name: '西班牙语' },
  { code: 'ru', name: '俄语' }
];

async function getDefaultTo() {
  try { const s = await window.api.getSettings(); return (s && s.defaultTo) || 'zh-CN'; }
  catch (e) { return 'zh-CN'; }
}

window.translateLines = translateLines;
window.translateText = translateText;
window.hanRatio = hanRatio;
window.TARGET_LANGS = TARGET_LANGS;
window.getDefaultTo = getDefaultTo;