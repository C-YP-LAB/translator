const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, clipboard,
  globalShortcut, Menu, dialog, nativeImage
} = require('electron');
const { createWorker } = require('tesseract.js');

let enabled = false;
let ballWin = null;
let panelWin = null;
let captureWin = null;
let overlayWin = null;
let clipboardTimer = null;
let lastClip = '';
let ocrWorkerP = null;
let regionInfo = null;
let ocrSeq = 0;
let settings = { defaultTo: 'zh-CN', ballStyle: 'default', ballImage: '' };

// 实时翻译模式（屏幕变化自动翻译，点击穿透不影响操作）
let liveActive = false;      // 实时模式是否开启
let livePending = false;     // 等待用户框选监控区域
let liveTimer = null;        // 轮询定时器
let liveBusy = false;        // 防止重入
let liveRegion = null;       // { display, x, y, w, h, scale } 逻辑坐标
let livePrevBitmap = null;   // 上一帧位图（用于变化检测）
let liveLastText = '';       // 上一次 OCR 文本（避免重复翻译）
let liveWin = null;          // 实时结果层窗口（点击穿透）

// 可选目标语言（必应/Google/MyMemory 通用代码）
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

// 本地离线语言包路径（npm 包 @tesseract.js-data）
const LANG_DATA = {
  eng: path.join(__dirname, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0', 'eng.traineddata.gz'),
  chi_sim: path.join(__dirname, 'node_modules', '@tesseract.js-data', 'chi_sim', '4.0.0', 'chi_sim.traineddata.gz')
};

// 语言包预置进 tesseract 缓存目录（worker 加载时优先读缓存，完全离线）。
// 文件名固定为 `${lang}.traineddata`（保留 gzip 字节，worker 自动识别魔数并解压）。
// 不能传 langPath：tesseract.js 在 Electron 主进程被识别为 electron 环境，
// 会把本地目录当 URL 交给 node-fetch，从而报 "Only absolute URLs are supported"。
function ensureLangCache() {
  const dir = path.join(app.getPath('userData'), 'tesseract-cache');
  fs.mkdirSync(dir, { recursive: true });
  for (const [lang, src] of Object.entries(LANG_DATA)) {
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, lang + '.traineddata');
    if (!fs.existsSync(dst)) fs.copyFileSync(src, dst);
  }
  return dir;
}

// ---------- 用户设置（默认翻译语言等） ----------
function settingsFile() { return path.join(app.getPath('userData'), 'settings.json'); }
const BALL_STYLES = [
  { code: 'default', name: '经典灰' },
  { code: 'leaf', name: '青翠绿' },
  { code: 'ocean', name: '海洋蓝' },
  { code: 'sunset', name: '落日橙' },
  { code: 'candy', name: '蜜桃粉' },
  { code: 'ghost', name: '暗夜紫' },
];
function loadSettings() {
  try { settings = Object.assign({ defaultTo: 'zh-CN', ballStyle: 'default', ballImage: '' }, JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))); }
  catch (e) { settings = { defaultTo: 'zh-CN', ballStyle: 'default', ballImage: '' }; }
}
function setBallStyle(code) {
  settings.ballStyle = code;
  saveSettings();
  if (ballWin) ballWin.webContents.send('ball:style', code);
}
// 图片等比缩放到「高宽均不超过 3.5cm」：1 DIP ≈ 1/96 英寸，故 3.5cm ≈ 132 DIP
function fitBallSize(w, h) {
  const MAX = 132; // 3.5cm ≈ 132 DIP（96DPI 基准）
  const MIN = 40;
  let s = Math.min(MAX / w, MAX / h);
  let tw = Math.max(MIN, Math.round(w * s));
  let th = Math.max(MIN, Math.round(h * s));
  if (tw > MAX || th > MAX) {
    s = Math.min(MAX / tw, MAX / th);
    tw = Math.round(tw * s);
    th = Math.round(th * s);
  }
  return { w: tw, h: th };
}
// 计算图片非透明内容的包围盒（用于裁掉四周透明留白，窗口更贴合人物）
function imageAlphaBounds(img) {
  try {
    const { width, height } = img.getSize();
    const bitmap = img.toBitmap(); // BGRA，每像素 4 字节，第 4 字节为 alpha
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (bitmap[(row + x) * 4 + 3] >= 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  } catch (e) { return null; }
}
// 读取自定义图片并计算展示信息；无图返回 null
function ballImageInfo() {
  const p = settings.ballImage;
  if (!p || !fs.existsSync(p)) return null;
  try {
    let img = nativeImage.createFromBuffer(fs.readFileSync(p));
    const s = img.getSize();
    if (!s.width || !s.height) return null;
    let url = pathToFileURL(p).href + '?t=' + fs.statSync(p).mtimeMs;
    // 裁掉四周透明留白，让窗口紧贴人物轮廓，避免出现多余矩形空白
    const box = imageAlphaBounds(img);
    if (box && box.width > 0 && box.height > 0 && (box.width < s.width || box.height < s.height)) {
      img = img.crop(box);
      const cropped = path.join(app.getPath('userData'), 'ball-image-cropped.png');
      try { fs.writeFileSync(cropped, img.toPNG()); } catch (e) {}
      url = pathToFileURL(cropped).href + '?t=' + fs.statSync(cropped).mtimeMs;
    }
    const cs = img.getSize();
    const f = fitBallSize(cs.width, cs.height);
    return { url, w: f.w, h: f.h };
  } catch (e) { return null; }
}
// 按图片实际尺寸调整悬浮球窗口（右下角锚定，留边距）
function applyBallWindowSize() {
  if (!ballWin) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const info = ballImageInfo();
  if (info) {
    ballWin.setBounds({ x: wa.x + wa.width - info.w - 20, y: wa.y + wa.height - info.h - 20, width: info.w, height: info.h });
  } else {
    ballWin.setBounds({ x: wa.x + wa.width - 66, y: wa.y + wa.height - 66, width: 46, height: 46 });
  }
}
function sendBallImage() {
  if (!ballWin) return;
  ballWin.webContents.send('ball:image', ballImageInfo());
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (e) { console.error('[settings]', e); }
}

const preload = path.join(__dirname, 'preload.js');
const renderer = (name) => path.join(__dirname, 'renderer', name);
const WEB = {
  preload, contextIsolation: true, nodeIntegration: false, sandbox: false
};

// ---------- 小球窗口 ----------
function createBall() {
  ballWin = new BrowserWindow({
    width: 46, height: 46, frame: false, transparent: true, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: WEB
  });
  ballWin.setAlwaysOnTop(true, 'screen-saver');
  // 截屏时排除悬浮球，避免它出现在实时翻译的识别画面里
  ballWin.setContentProtection(true);
  ballWin.loadFile(renderer('float.html'));
  ballWin.setMenu(null);
  ballWin.on('close', () => { ballWin = null; });
  ballWin.once('ready-to-show', () => {
    applyBallWindowSize();
    ballWin.showInactive();
    ballWin.webContents.send('ball:enabled', enabled);
    ballWin.webContents.send('ball:style', settings.ballStyle);
    sendBallImage();
  });
}

// ---------- 划词结果面板 ----------
function createPanel() {
  panelWin = new BrowserWindow({
    width: 340, height: 250, frame: false, transparent: true, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, hasShadow: true,
    webPreferences: WEB
  });
  panelWin.setAlwaysOnTop(true, 'screen-saver');
  panelWin.loadFile(renderer('panel.html'));
  panelWin.setMenu(null);
  panelWin.on('close', () => { panelWin = null; });
}

function showPanelFor(text) {
  text = (text || '').trim();
  if (!text) return;
  if (!panelWin) createPanel();
  panelWin.webContents.send('panel:show', { text });
  panelWin.show();
  panelWin.focus();
  const pt = screen.getCursorScreenPoint();
  const d = screen.getDisplayNearestPoint(pt);
  let px = pt.x + 20, py = pt.y + 20;
  if (px + 340 > d.workArea.x + d.workArea.width) px = pt.x - 360;
  if (py + 250 > d.workArea.y + d.workArea.height) py = pt.y - 270;
  panelWin.setPosition(Math.round(px), Math.round(py));
}

// ---------- OCR（主进程，离线中英文模型） ----------
async function getOcrWorker() {
  if (!ocrWorkerP) {
    const cacheDir = ensureLangCache();
    ocrWorkerP = createWorker(['eng', 'chi_sim'], 1, {
      cachePath: cacheDir,
      cacheMethod: 'write'
    }, {
      load_system_dawg: '0', load_freq_dawg: '0'
    }).then((w) => w.setParameters({
      preserve_interword_spaces: '1'
    }).then(() => w)).catch((e) => { ocrWorkerP = null; throw e; });
  }
  return ocrWorkerP;
}

async function ocrFile(file) {
  try {
    const w = await getOcrWorker();
    const { data } = await w.recognize(file);
    const lines = [];
    for (const b of data.blocks || data.paragraphs || []) {
      const paras = b.paragraphs || [b];
      for (const p of paras) {
        for (const l of p.lines || []) {
          const t = (l.text || '').trim();
          if (t && (l.confidence == null || l.confidence >= 25)) {
            lines.push({ text: t, x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1, conf: l.confidence || 0 });
          }
        }
      }
    }
    if (!lines.length && (data.text || '').trim()) {
      lines.push({ text: data.text.trim(), x0: 0, y0: 0, x1: data.width || 0, y1: data.height || 0, conf: 0 });
    }
    return lines;
  } catch (e) {
    console.error('[ocr]', e);
    return [];
  }
}

// ---------- 屏幕截图 ----------
async function captureDisplay(display) {
  if (ballWin) ballWin.hide();
  if (captureWin) captureWin.hide();
  await new Promise((r) => setTimeout(r, 150));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height }
  });
  const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0] || sources[0];
  const img = src.thumbnail;
  const file = path.join(os.tmpdir(), 'trx_' + Date.now() + '.png');
  fs.writeFileSync(file, img.toPNG());
  const size = img.getSize();
  if (ballWin && !ballWin.isDestroyed()) ballWin.showInactive();
  return { img, file, dataUrl: img.toDataURL(), size, displayId: display.id };
}

// ---------- 全屏翻译 ----------
async function fullTranslate() {
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const cap = await captureDisplay(display);
    const seq = ++ocrSeq;
    // 先打开结果层（显示"识别中"），OCR 后台执行，期间可随时关闭
    openOverlay(display.bounds, cap.dataUrl, cap.size.width, cap.size.height);
    const lines = await ocrFile(cap.file);
    if (seq === ocrSeq && overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send('overlay:ocr-done', { lines });
    }
  } catch (e) {
    console.error('[full]', e);
    dialog.showMessageBox({ type: 'error', title: '全屏翻译失败', message: String(e && e.message || e) });
  }
}

// ---------- 选区翻译 ----------
function startRegionCapture() {
  (async () => {
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const cap = await captureDisplay(display);
      regionInfo = { display, cap, scale: null };
      cap.scale = cap.size.width / display.size.width; // 物理/逻辑
      if (!captureWin) createCapture();
      captureWin.setBounds(display.bounds);
      captureWin.showInactive();
      captureWin.focus();
      captureWin.webContents.send('cap:init', {
        dataUrl: cap.dataUrl,
        winW: display.bounds.width,
        winH: display.bounds.height
      });
    } catch (e) {
      console.error('[region]', e);
    }
  })();
}

function createCapture() {
  const dis = screen.getPrimaryDisplay();
  captureWin = new BrowserWindow({
    x: dis.bounds.x, y: dis.bounds.y, width: dis.bounds.width, height: dis.bounds.height,
    frame: false, transparent: false, show: false, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, fullscreenable: false,
    backgroundColor: '#000000', webPreferences: WEB
  });
  captureWin.setAlwaysOnTop(true, 'screen-saver');
  captureWin.loadFile(renderer('capture.html'));
  captureWin.setMenu(null);
  captureWin.on('close', () => { captureWin = null; });
}

async function onRegionRect(x, y, w, h) {
  if (!regionInfo) return;
  const { display, cap } = regionInfo;
  if (captureWin) captureWin.hide();
  // 实时翻译模式：框选完成后进入持续监控循环（不单次翻译）
  if (livePending) {
    livePending = false;
    startLiveLoop({ display, x, y, w, h, scale: cap.scale });
    regionInfo = null;
    return;
  }
  try {
    const rect = {
      x: Math.round(x * cap.scale), y: Math.round(y * cap.scale),
      width: Math.round(w * cap.scale), height: Math.round(h * cap.scale)
    };
    const cropped = cap.img.crop(rect);
    const file = path.join(os.tmpdir(), 'trc_' + Date.now() + '.png');
    fs.writeFileSync(file, cropped.toPNG());
    const size = cropped.getSize();
    const seq = ++ocrSeq;
    // 选区翻译：结果窗只在选区位置、按选区大小显示，不放大到全屏
    openOverlay({
      x: display.bounds.x + Math.round(x),
      y: display.bounds.y + Math.round(y),
      width: Math.round(w),
      height: Math.round(h)
    }, cropped.toDataURL(), size.width, size.height);
    const lines = await ocrFile(file);
    if (seq === ocrSeq && overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send('overlay:ocr-done', { lines });
    }
  } catch (e) {
    console.error('[region-rect]', e);
  }
  regionInfo = null;
}

function createOverlay() {
  const dis = screen.getPrimaryDisplay();
  overlayWin = new BrowserWindow({
    x: dis.bounds.x, y: dis.bounds.y, width: dis.bounds.width, height: dis.bounds.height,
    frame: false, alwaysOnTop: true, show: false, resizable: false,
    fullscreenable: false, skipTaskbar: false,
    minWidth: 80, minHeight: 40,
    backgroundColor: '#0d0f14', webPreferences: WEB
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.loadFile(renderer('overlay.html'));
  overlayWin.setMenu(null);
  overlayWin.on('close', () => { overlayWin = null; });
}

// bounds: { x, y, width, height } 逻辑坐标；选区翻译用选区范围，全屏翻译用整块屏幕
function openOverlay(bounds, dataUrl, imgW, imgH, lines) {
  if (!overlayWin) createOverlay();
  overlayWin.setBounds(bounds);
  const payload = {
    dataUrl, imgW, imgH, lines: lines || [],
    winW: bounds.width, winH: bounds.height
  };
  const send = () => { if (overlayWin && !overlayWin.isDestroyed()) overlayWin.webContents.send('overlay:show', payload); };
  if (overlayWin.webContents.isLoading()) overlayWin.webContents.once('did-finish-load', send);
  else send();
  overlayWin.show();
  overlayWin.focus();
}

// ---------- 实时翻译模式（点击穿透、屏幕变化自动翻译） ----------
function createLiveWin() {
  liveWin = new BrowserWindow({
    width: 300, height: 200, frame: false, alwaysOnTop: true, show: false,
    resizable: false, skipTaskbar: true, transparent: true,
    backgroundColor: '#00000000', webPreferences: WEB
  });
  liveWin.setAlwaysOnTop(true, 'screen-saver');
  // 让结果层不被截屏捕获，避免实时翻译把自己的译文再 OCR 一遍形成叠加循环
  liveWin.setContentProtection(true);
  liveWin.loadFile(renderer('overlay.html'));
  liveWin.setMenu(null);
  liveWin.on('close', () => { liveWin = null; });
}

// 直接截屏（不隐藏悬浮球，避免实时模式下悬浮球闪烁）
async function captureScreenRaw(display) {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height }
  });
  const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  return src.thumbnail;
}

// 抽样比较两帧位图，超过阈值（约 2%）视为画面有变化
function bitmapsDiffer(a, b) {
  if (!a || !b || a.length !== b.length) return true;
  let diff = 0, samples = 0;
  const step = 16 * 4; // 每 16 像素采样一次（BGRA 4 字节）
  for (let i = 0; i + 3 < a.length; i += step) {
    samples++;
    if (Math.abs(a[i] - b[i]) > 24 || Math.abs(a[i + 1] - b[i + 1]) > 24 || Math.abs(a[i + 2] - b[i + 2]) > 24) diff++;
  }
  return samples > 0 && diff / samples > 0.02;
}

function startLive() {
  if (liveActive) return;
  livePending = true;
  startRegionCapture(); // 复用框选，框选完进入实时循环
}

function stopLive() {
  liveActive = false;
  livePending = false;
  try { globalShortcut.unregister('Escape'); } catch (e) {}
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
  if (liveWin && !liveWin.isDestroyed()) liveWin.hide();
  liveRegion = null;
  livePrevBitmap = null;
  liveLastText = '';
}

function startLiveLoop(region) {
  liveActive = true;
  liveRegion = region;
  livePrevBitmap = null;
  liveLastText = '';
  if (!liveWin) createLiveWin();
  liveWin.setBounds({
    x: region.display.bounds.x + Math.round(region.x),
    y: region.display.bounds.y + Math.round(region.y),
    width: Math.round(region.w),
    height: Math.round(region.h)
  });
  liveWin.showInactive();
  // 关键：点击穿透，鼠标操作全部落到桌面，不打断用户
  liveWin.setIgnoreMouseEvents(true, { forward: true });
  // 实时模式期间注册全局 Esc，按一下即可退出（结果层穿透无法聚焦，需全局热键兜底）
  try { globalShortcut.register('Escape', stopLive); } catch (e) {}
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = setInterval(liveTick, 1500);
  liveTick(); // 立即执行一次
}

async function liveTick() {
  if (liveBusy || !liveRegion) return;
  liveBusy = true;
  try {
    const { display, x, y, w, h, scale } = liveRegion;
    const img = await captureScreenRaw(display);
    const rect = {
      x: Math.round(x * scale), y: Math.round(y * scale),
      width: Math.round(w * scale), height: Math.round(h * scale)
    };
    const cropped = img.crop(rect);
    const bmp = cropped.toBitmap();
    if (livePrevBitmap && !bitmapsDiffer(livePrevBitmap, bmp)) return; // 画面没变
    livePrevBitmap = bmp;
    const file = path.join(os.tmpdir(), 'live_' + Date.now() + '.png');
    fs.writeFileSync(file, cropped.toPNG());
    const lines = await ocrFile(file);
    const joined = lines.map((l) => l.text).join('\n').trim();
    if (!joined || joined === liveLastText) return; // 没识别到新文字，不重复翻译
    liveLastText = joined;
    const size = cropped.getSize();
    if (liveWin && !liveWin.isDestroyed()) {
      liveWin.webContents.send('overlay:show', {
        dataUrl: cropped.toDataURL(), imgW: size.width, imgH: size.height,
        lines, winW: Math.round(w), winH: Math.round(h), live: true
      });
    }
  } catch (e) {
    console.error('[live]', e);
  } finally {
    liveBusy = false;
  }
}

// ---------- 启用开关 / 划词 ----------
function toggleEnabled() {
  enabled = !enabled;
  if (ballWin) ballWin.webContents.send('ball:enabled', enabled);
  if (enabled) startClipWatcher(); else stopClipWatcher();
}

function isPlainClipboard(text) {
  return text.split(/\s+/).length <= 120 && text.length <= 2000;
}

function startClipWatcher() {
  stopClipWatcher();
  lastClip = clipboard.readText() || '';
  clipboardTimer = setInterval(() => {
    if (!enabled) return;
    const t = clipboard.readText() || '';
    if (t && t !== lastClip && t.length <= 2000 && isPlainClipboard(t)) {
      lastClip = t;
      showPanelFor(t);
    }
  }, 200);
}

function stopClipWatcher() {
  if (clipboardTimer) { clearInterval(clipboardTimer); clipboardTimer = null; }
}

// ---------- 右键菜单 ----------
function showBallMenu() {
  const m = Menu.buildFromTemplate([
    { label: enabled ? '● 已启用（点击小球可切换）' : '○ 已停用', enabled: false },
    { type: 'separator' },
    { label: '全屏翻译 (Ctrl+Shift+F)', click: fullTranslate },
    { label: '选区翻译 (Ctrl+Shift+R)', click: startRegionCapture },
    { label: '实时翻译 (Ctrl+Shift+L)', type: 'checkbox', checked: liveActive,
      click: (mi) => { if (liveActive) stopLive(); else startLive(); } },
    { label: '划词翻译 (选中后 Ctrl+C 或 Ctrl+Shift+S)', type: 'checkbox', checked: enabled,
      click: (mi) => { if (mi.checked !== enabled) toggleEnabled(); } },
    { type: 'separator' },
    { label: '默认翻译语言', submenu: TARGET_LANGS.map((l) => ({
        label: (settings.defaultTo === l.code ? '● ' : '○ ') + l.name,
        type: 'radio', checked: settings.defaultTo === l.code,
        click: () => { settings.defaultTo = l.code; saveSettings(); }
      })) },
    { label: '悬浮球样式', submenu: BALL_STYLES.map((s) => ({
        label: (settings.ballStyle === s.code ? '● ' : '○ ') + s.name,
        type: 'radio', checked: settings.ballStyle === s.code,
        click: () => setBallStyle(s.code)
      })) },
    { label: '导入图片/动漫头像…', click: () => pickBallImage() },
    { label: '恢复默认头像', enabled: !!settings.ballImage,
      click: () => { settings.ballImage = ''; saveSettings(); applyBallWindowSize(); sendBallImage(); } },
    { type: 'separator' },
    { label: '关闭当前面板', click: () => {
        if (panelWin) panelWin.hide();
        if (overlayWin) overlayWin.hide();
        if (captureWin) captureWin.hide();
      } },
    { label: '退出', click: () => app.quit() }
  ]);
  m.popup({ window: ballWin });
}

// ---------- 必应翻译（免密钥，国内直连） ----------
// 微软已下线旧免费令牌接口（edge.microsoft.com/translate/auth，固定 404），
// 新免费路径：GET bing.com/translator 页面提取防滥用令牌(IG/IID/key/token)，
// 再 POST ttranslatev3。全程免 key、国内可直连。
const BING_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
let bingCfg = null;
let bingCfgP = null;

async function ensureBingCfg() {
  if (bingCfg && Date.now() - bingCfg.ts < bingCfg.expiry) return bingCfg;
  if (bingCfgP) return bingCfgP;
  bingCfgP = (async () => {
    const sub = bingCfg && bingCfg.subdomain;
    const r = await fetch('https://' + (sub ? sub + '.' : '') + 'bing.com/translator', {
      headers: { 'user-agent': BING_UA }
    });
    const html = await r.text();
    const m = r.url.match(/^https?:\/\/(\w+)\.bing\.com/);
    const host = (m ? m[1] : sub || 'cn');
    const IG = (html.match(/IG:"([^"]+)"/) || [])[1];
    const IID = (html.match(/data-iid="([^"]+)"/) || [])[1];
    const ap = (html.match(/params_AbusePreventionHelper\s?=\s?(\[[^\]]+\])/) || [])[1];
    if (!IG || !IID || !ap) throw new Error('bing cfg lost');
    const [key, token, expiry] = JSON.parse(ap);
    bingCfg = { IG, IID, subdomain: host, key, token, ts: Date.now(), expiry: expiry || 600000, n: 0 };
    return bingCfg;
  })();
  try { return await bingCfgP; }
  finally { bingCfgP = null; }
}

async function bingPost(cfg, body) {
  const url = 'https://' + cfg.subdomain + '.bing.com/ttranslatev3?isVertical=1&&IG=' + encodeURIComponent(cfg.IG)
    + '&IID=' + encodeURIComponent(cfg.IID) + '&SFX=' + (++cfg.n) + '&ref=TThis&edgepdftranslator=1';
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'user-agent': BING_UA,
      referer: 'https://' + cfg.subdomain + '.bing.com/translator',
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: body.toString()
  });
  return r;
}

async function bingTranslateOne(text, to) {
  let cfg = await ensureBingCfg();
  const mkBody = () => {
    const b = new URLSearchParams();
    b.set('fromLang', 'auto-detect');
    b.set('text', text);
    b.set('token', cfg.token);
    b.set('key', '' + cfg.key);
    b.set('to', to);
    b.set('tryFetchingGenderDebiasedTranslations', 'true');
    return b;
  };
  let body = mkBody();
  let r = await bingPost(cfg, body);
  // token 过期(401)则刷新配置重试一次
  if (r.status === 401) { bingCfg = null; cfg = await ensureBingCfg(); body = mkBody(); r = await bingPost(cfg, body); }
  if (r.status !== 200) throw new Error('bing ' + r.status);
  const ctype = (r.headers.get('content-type') || '').toLowerCase();
  const txt = await r.text();
  if (ctype.includes('application/json')) {
    const j = JSON.parse(txt);
    return j && j[0] && j[0].translations && j[0].translations[0] ? j[0].translations[0].text : '';
  }
  if (r.headers.get('isgenderdebiasedtranslation')) {
    body.set('isGenderDebiasViewPresent', 'true');
    const r2 = await bingPost(cfg, body);
    const j2 = await r2.json();
    return j2.masculineTranslation || j2.feminineTranslation || '';
  }
  return '';
}

// 批量翻译（并行）。任一非空文本翻译失败则抛错，让上层降级到 Google/MyMemory
async function bingTranslateBatch(texts, to) {
  const arr = await Promise.all(texts.map(async (t) => {
    if (!(t || '').trim()) return '';
    try { return String(await bingTranslateOne(t, to) || '').trim(); }
    catch (e) { return null; }
  }));
  if (texts.some((t, i) => (t || '').trim() && !arr[i])) throw new Error('bing translate failed');
  return arr;
}

// ---------- IPC ----------
ipcMain.handle('tr:bing', (e, data) => bingTranslateBatch(data && data.texts || [], data && data.to));
ipcMain.on('ball:drag', (e, { dx, dy }) => {
  if (!ballWin) return;
  const [x, y] = ballWin.getPosition();
  ballWin.setPosition(x + dx, y + dy);
});
ipcMain.on('ball:click', () => toggleEnabled());
ipcMain.on('ball:menu', () => showBallMenu());
ipcMain.on('ball:pickImage', () => pickBallImage());
ipcMain.on('ball:clearImage', () => {
  settings.ballImage = '';
  saveSettings();
  applyBallWindowSize();
  sendBallImage();
});

// 选择本地图片作为悬浮球头像（复制到 userData，避免原图被移动后失效）
async function pickBallImage() {
  const r = await dialog.showOpenDialog(ballWin || undefined, {
    title: '选择悬浮球图片（动漫人物等）',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
  });
  if (r.canceled || !r.filePaths.length) return;
  const src = r.filePaths[0];
  const ext = path.extname(src).toLowerCase() || '.png';
  const dst = path.join(app.getPath('userData'), 'ball-image' + ext);
  try {
    fs.copyFileSync(src, dst);
    settings.ballImage = dst;
    saveSettings();
    applyBallWindowSize();
    sendBallImage();
  } catch (e) { console.error('[ball:image]', e); }
}
ipcMain.on('panel:hide', () => { if (panelWin) panelWin.hide(); });
ipcMain.on('clipboard:write', (e, text) => { clipboard.writeText(String(text || '')); });
ipcMain.on('overlay:close', () => { ocrSeq++; if (overlayWin) overlayWin.hide(); });
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (e, s) => { settings = Object.assign({}, settings, s); saveSettings(); return settings; });
ipcMain.on('cap:cancel', () => { if (captureWin) captureWin.hide(); regionInfo = null; });
ipcMain.on('cap:rect', (e, rect) => onRegionRect(rect.x, rect.y, rect.width, rect.height));

// ---------- 全局热键 ----------
function registerShortcuts() {
  globalShortcut.register('CommandOrControl+Shift+F', fullTranslate);
  globalShortcut.register('CommandOrControl+Shift+R', startRegionCapture);
  globalShortcut.register('CommandOrControl+Shift+S', () => showPanelFor(clipboard.readText()));
  globalShortcut.register('CommandOrControl+Shift+L', () => { if (liveActive) stopLive(); else startLive(); });
}

// ---------- 启动 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (ballWin) { ballWin.show(); ballWin.focus(); } });
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.whenReady().then(() => {
    loadSettings();
    createBall();
    registerShortcuts();
    // 启动即预热：OCR worker（解压语言包约 10s）+ 必应 token，避免用户首次翻译时等待
    setTimeout(() => {
      getOcrWorker().catch((e) => console.error('[warmup-ocr]', e));
      ensureBingCfg().catch((e) => console.error('[warmup-bing]', e));
    }, 1500);
  });
  // 退出前清理：释放全局热键、停掉剪贴板轮询、终止 OCR worker，避免残留僵尸进程
  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    globalShortcut.unregisterAll();
    if (clipboardTimer) { clearInterval(clipboardTimer); clipboardTimer = null; }
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    if (liveWin && !liveWin.isDestroyed()) liveWin.close();
    (async () => {
      try { const w = await ocrWorkerP; if (w) await w.terminate(); } catch (err) {}
      app.exit(0);
    })();
  });
  app.on('window-all-closed', () => { /* 保持后台常驻 */ });
}