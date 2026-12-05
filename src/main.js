// ============================================================
// Desktop Pet 动画逻辑 + 番茄钟 + 喝水提醒 + 名字 + 休息拉伸
// ============================================================

// ---- 打字帧 ----
const FRAME_W = 128;
const FRAME_H = 128;
const SCALE = 1;
let WATER_REMINDER_INTERVAL = 45 * 60 * 1000;
const WATER_REMINDER_VISIBLE_MS = 8000;
const TYPING_VISIBLE_MS = 360;
// ---- 喝水提醒（轻量优化：智能调度 + 点击打卡 + 进度水色 + 目标庆祝）----
let WATER_ACTIVE_START_HOUR = 8;     // 活跃提醒时段 08:00 开始
let WATER_ACTIVE_END_HOUR = 23;      // 23:00 结束（避免深夜打扰）
const WATER_COOLDOWN_MS = 20 * 60 * 1000; // 刚喝过 20 分钟内不自动打扰
let WATER_DRINK_ML = 200;            // 每次点击猫 = 喝 200ml（右键菜单可设置）
let WATER_DAILY_GOAL_ML = 2000;      // 每日目标 2000ml
const WATER_URGENT_MS = 90 * 60 * 1000; // 超过 90 分钟未喝 → 加强提醒
const WATER_STATE_KEY = 'pixelcat.water';
// 当日饮水状态（内存缓存 + localStorage 持久化）。声明必须放在文件顶部：
// drawIdleFrame() 在文件中部顶层调用 → applyHeatEffects() → getWaterTint() 会读取
// waterState；若声明在后面的喝水区块，此时它处于 TDZ 会抛 ReferenceError，
// 中断整个脚本导致 init()（拖动/右键/点击/眨眼）全部失效、只剩一只静态猫。
let waterState = { date: '', drunkML: 0, lastDrinkAt: 0, celebrated: false, log: [] };
let waterReminderTimer = null;
let waterReminderRestoreTimer = null;
const SLEEP_AFTER_IDLE_MS = 30 * 1000;
let STRETCH_INTERVAL = 60 * 60 * 1000; // 每小时提醒一次休息拉伸（右键菜单可设置）

// Pengaturan dari panel (Rust menyimpannya di ~/.config/comnyang/settings.json).
// Nilai default ini dipakai sampai get_settings selesai dimuat.
let appSettings = {
  scale: 1,
  notificationSec: 8,
  urgentSec: 12,
  waterIntervalMin: 45,
  waterAmountMl: 200,
  waterGoalMl: 2000,
  waterStartHour: 8,
  waterEndHour: 23,
  stretchIntervalMin: 60,
  alwaysOnTop: true,
  soundEnabled: true,
  lyricsEnabled: true,
  notificationsEnabled: true,
  quotesEnabled: true,
  autostart: false,
  angerDelaySec: 1.5,
  catName: '',
  catBreed: 'black-cat',
  notificationSound: 'meow',
  systemLevelEnabled: true,
};

// ---- Statistik harian untuk dashboard panel pengaturan ----
// Disimpan di localStorage (dibaca webview settings yang terpisah).
const STATS_KEY = 'pixelcat.stats';
let dailyStats = loadDailyStats();
let statsDirty = false;

function loadDailyStats() {
  const today = todayStr();
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (raw) {
      const s = JSON.parse(raw);
      if (s && s.date === today) {
        return {
          date: today,
          keys: Math.max(0, Number(s.keys) || 0),
          activeMinutes: Math.max(0, Number(s.activeMinutes) || 0),
          lastKeyMinute: Number.isFinite(s.lastKeyMinute) ? s.lastKeyMinute : -1,
          focusMinutes: Math.max(0, Number(s.focusMinutes) || 0),
          focusSessions: Math.max(0, Number(s.focusSessions) || 0),
        };
      }
    }
  } catch { /* localStorage 不可用 → mulai dari nol */ }
  return {
    date: today,
    keys: 0,
    activeMinutes: 0,
    lastKeyMinute: -1,
    focusMinutes: 0,
    focusSessions: 0,
  };
}

function saveDailyStats() {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(dailyStats));
  } catch { /* 仅内存生效 */ }
}

function recordTypingStat() {
  const today = todayStr();
  if (dailyStats.date !== today) dailyStats = loadDailyStats();
  dailyStats.keys += 1;
  const minute = Math.floor(Date.now() / 60000);
  if (dailyStats.lastKeyMinute !== minute) {
    dailyStats.activeMinutes += 1;
    dailyStats.lastKeyMinute = minute;
  }
  statsDirty = true;
}

function recordFocusStat(minutes) {
  const today = todayStr();
  if (dailyStats.date !== today) dailyStats = loadDailyStats();
  dailyStats.focusMinutes += Math.max(0, Math.round(minutes));
  dailyStats.focusSessions += 1;
  saveDailyStats();
}

// ---- 方向感知拖拽系统（手动拖动窗口 + rAF 实时形变）----
// 不用原生 startDragging（它会冻结 WebView 的 rAF，方向感知形变做不出来）。
// 改为：pointerdown/move 期间手动 setPosition 移动窗口（WebView 全程存活，
// rAF 60fps 正常运行），同时用鼠标速度驱动猫的实时形变（底部锚定）：
//   鼠标上移 → 身体从底部向上拉长（scaleY > 1，transform-origin 底部）
//   鼠标左/右移 → 身体朝该方向倾斜 + 横向滞后（rotate + translateX）
//   组合（左上/右上）→ 同时倾斜和拉长；静止 → 回正。
// 空闲与拖拽共用同一套物理模型，只是幅度不同（拖拽更大）。
const STRETCH_MAX_DRAG = 0.3;  // 拖拽时最大向上拉长 30%
const STRETCH_MAX_IDLE = 0.03; // 空闲时鼠标移动最大拉长 3%（极轻微，一丝伸长感）
const STRETCH_SPEED_SCALE = 2400; // 速度 px/s ÷ 系数 = 拉长量（2000px/s → 拖拽 ~0.3）
const STRETCH_SMOOTH = 0.2;    // 拉长量弹簧平滑
const STRETCH_DAMP = 0.82;     // 拉长量衰减
const TILT_MAX_DRAG = 16;      // 拖拽最大倾斜角（deg）
const TILT_MAX_IDLE = 2;       // 空闲最大倾斜角（deg，极轻微）
const TILT_SMOOTH = 0.35;      // 倾斜低通
const BODY_LAG_SMOOTH = 0.12;  // 身体横向滞后平滑（仅拖拽用）
const BODY_LAG_DAMP = 0.82;    // 身体滞后速度衰减
const petWrapper = document.getElementById('pet-wrapper');
const petCanvas = document.getElementById('pet');
// ---- 音效系统（Web Audio API，Howler.js/Phaser 专业方案）----
// HTMLAudioElement 的问题：play() 异步 + 同声道竞争，WKWebView 快速连点时会
// 静默吞掉部分播放 →「有时没声音」。Web Audio 方案：音频解码一次为 AudioBuffer
// 常驻内存，每次播放新建 BufferSource.start() —— 同步、零延迟、连点多少次响
// 多少次、永不丢失，且 stop() 可即时掐断（拖动静音）。
const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
const soundCtx = AudioContextCtor ? new AudioContextCtor() : null;
const soundBuffers = {};         // 名称 → AudioBuffer（解码后常驻内存）
// Pilihan suara notifikasi. 'custom' memakai data URL dari panel pengaturan
// (localStorage), sisanya memakai file bawaan yang sudah di-decode.
const NOTIFICATION_SOUNDS = ['meow', 'meow-alert', 'purring', 'slap', 'none', 'custom'];
const CUSTOM_SOUND_KEY = 'pixelcat.sound.custom';
const CUSTOM_SOUND_NAME_KEY = 'pixelcat.sound.customName';
let customSoundData = '';
let customSoundDecoding = '';
let lastNotificationSoundAt = 0;
const activeSlapSources = [];    // 播放中的 slap source（拖动时掐断用）
let audioWarmedUp = false;       // 音频是否已预热/解码（只做一次）
let dragging = false;          // 是否正在拖拽窗口
let dragWin = null;            // 当前 WebviewWindow
let dragStartPointerX = 0;     // 按下时鼠标屏幕坐标（CSS 像素）
let dragStartPointerY = 0;
let dragStartWinX = 0;         // 按下时窗口 outerPosition（CSS 像素）
let dragStartWinY = 0;
let dragStartCatCX = 0;        // 按下时 pusat kucing di layar (CSS 像素)
let dragStartCatCY = 0;
let petOffsetX = 0;            // pergeseran kucing di dalam jendela (CSS px)
let petOffsetY = 0;
let dragSeq = 0;               // urutan invoke drag agar hasil lama diabaikan
let dragInFlight = false;      // hanya satu invoke drag berjalan pada satu waktu
let dragQueued = null;         // target terbaru yang menunggu giliran
let lastPointerX = 0;          // 上次 pointermove 鼠标坐标
let lastPointerY = 0;
let dragVelX = 0;              // 平滑后的鼠标速度（px/s）
let dragVelY = 0;
let headTilt = 0;              // 身体倾斜角（deg，鼠标左右移动驱动）
let bodyOffsetX = 0;           // 身体横向滞后偏移（px）
let bodyOffsetXV = 0;          // 身体滞后速度
let stretchUp = 0;             // 向上拉长量（0~MAX，鼠标上移驱动）
let stretchUpV = 0;            // 向上拉长弹簧速度
let lastDragTime = Date.now();
let dragMoved = false;         // 本次按下后是否发生拖动移动（区分点击 vs 拖动，控制音效）
// 按需渲染：拖拽/形变/光标移动时才跑 rAF；完全静止后停掉，省 CPU。
let dragLoopRunning = false;
let lastDragFrameAt = 0;
let lastCursorMoveAt = 0;
let lastEyeDrawX = null;
let lastEyeDrawY = null;
let hitboxDirty = true;        // canvas 重绘后置 true，hitbox 只在需要时重算
let cachedCatBBox = null;      // 缓存 canvas 包围盒，避免反复 getImageData

// ---- 打字红温系统（Heat System）----
// 只有打字速率超过阈值（每秒 >6 次敲击）才触发红温：
// 慢速正常打字无论打多久都不红，连续高速输入才红，
// 且红色强度随速率提升平滑加深。
const HEAT_RATE_THRESHOLD = 5;    // 每秒 5 次敲击开始升温（ketik cepat）
const HEAT_RATE_WINDOW_MS = 1000; // 统计最近 1 秒内的敲击次数
const HEAT_RATE_MAX = 9;          // 达到每秒 9 键时红色最浓（满红温）
const HEAT_MAX = 100;             // 红温强度上限（满=完全红温）
// Ambang ekspresi marah: keringat mulai muncul lebih awal, alis + tanda
// kemarahan + rona merah muncul saat ketikan benar-benar cepat/berat.
const HEAT_ANGER_START = 42;
const HEAT_ANGER_FULL = 78;
// Jeda sebelum kucing benar-benar marah (bisa diatur di panel pengaturan).
// Selama jeda ini kucing hanya berkeringat; alis/rona merah/tanda marah
// muncul setelah mengetik cepat secara terus-menerus selama ANGER_DELAY_MS.
let ANGER_DELAY_MS = 1500;
let fastTypingSince = 0;
// 满热度时红色叠加的最大不透明度（source-atop 只作用于猫身像素，透明区不受影响）
const HEAT_MAX_ALPHA = 0.55;
// 红温平滑渐变：petHeat 每帧向 targetHeat 缓慢逼近（lerp），
// 让「冒汗」慢慢出现、慢慢消退，避免速率突变导致的突兀跳变。
const HEAT_SMOOTH_UP = 0.12;      // 升温逼近系数（约 0.8s 到顶，响应更快）
const HEAT_SMOOTH_DOWN = 0.045;   // 降温逼近系数（比升温更慢，消退更柔和）
// 冒汗效果：打字速率快时在小猫头顶出现汗滴（替代原红温染色）。
// petHeat 0~100 → 汗滴数量 1~3 滴，透明度与大小随热度增大。
const SWEAT_MAX_DROPS = 3;        // 最多 3 滴汗
const SWEAT_BASE_X = 52;          // 汗滴中心相对 canvas 的 x 基线（头顶中央）
const SWEAT_X_GAP = 13;           // 相邻汗滴水平间距
const SWEAT_Y_TOP = 4;            // 汗滴顶部 y（头顶上方）
const SWEAT_AMP = 2;              // 汗滴漂浮振幅（px）
const SWEAT_WAVE = 900;           // 汗滴浮动周期（ms）
let petHeat = 0;                  // 当前热度 0~100（平滑渐变后的显示值）
let targetHeat = 0;               // 目标热度（由敲击速率映射，petHeat 向其逼近）
let keyTimes = [];                // 最近敲击时间戳（滑动窗口统计速率）
let sweatT = 0;                   // 汗滴动画相位（随 heatLoop 推进，驱动上下浮动）

// 眼睛保护区（canvas 128×128 坐标）：红色滤镜不染眼白与瞳孔，外围黑毛要吃到红。
// 打字帧(press-left/right.svg，viewBox -2~48，缩放 128/50=2.56，偏移 +2×2.56=+5.12)：
//   左眼 svg x11~16 → 画布 x33~46；右眼 svg x20~25 → 画布 x56~69；y14~19 → 画布 y41~54。
const HEAT_EYE_RECTS_TYPING = [
  { x: 33, y: 41, w: 13, h: 13 },
  { x: 56, y: 41, w: 13, h: 13 },
];
// 待机帧(IDLE_SPRITE)：左眼 4 白块+瞳占画布 x40~55,y37~52；右眼 x67~82,y37~52。
// 矩形精确贴合，外围黑色毛不被保护，可正常染红。
const HEAT_EYE_RECTS_IDLE = [
  { x: 40, y: 37, w: 16, h: 16 },
  { x: 67, y: 37, w: 16, h: 16 },
];
// 离屏缓存：用于把眼睛区域的原猫像素贴回（避免滤镜染色眼睛）。
let heatScratchCanvas = null;
let heatScratchCtx = null;
// 当前品种的眼睛屏幕矩形（drawIdleFrame 每帧更新，applyHeatEffects 用保护）。
let idleEyeRects = null;

// 瞳孔跟随椭圆约束：瞳孔 9×9 在 16×16 眼白框内，边距 3.5px，
// 椭圆半径 X=3 / Y=2.5 保证上下眼白不被遮挡，鼠标绕窗时瞳孔沿椭圆轨道环绕。
const EYE_RADIUS_X = 3;
const EYE_RADIUS_Y = 2.5;
// 瞳孔用「运动速度」驱动：鼠标每次事件之间的位移（≈速度向量）直接驱动瞳孔方向与幅度，
// 快速甩动瞳孔立刻看过去、鼠标静止瞳孔优雅回中。这比「位置差」灵动得多。
// 光标事件现在是 ~16ms 一帧，位移已折算为 px/s →
// EYE_VEL_SCALE=90 等价于原先 100ms 帧率下的 9（9×1000/100=90）。
const EYE_VEL_SCALE = 90;      // 速度 px/s ÷ 90 = 瞳孔偏移（1000px/s → 偏移 ~11px，clamp 到 3）
const EYE_FOLLOW_SMOOTH = 0.42; // 跟随速度（越大响应越快）
const EYE_RETURN_SMOOTH = 0.05; // 回中速度（更慢：驻留后极缓归位，凝视感更强）
const EYE_VEL_SMOOTH = 0.25;   // 瞳孔速度低通：16ms 帧单帧位移很小、噪声大，平滑后不抖
let eyeVelSmoothedX = 0;       // 平滑后的瞳孔速度（相对 EYE_VEL_SCALE 单位）
let eyeVelSmoothedY = 0;
// 鼠标静止多久后瞳孔才开始回中（ms）——驻留 2 秒再慢慢转回
const EYE_IDLE_RETURN_MS = 2000;
let lastCursorRawX = null;
let lastCursorRawY = null;
let lastCursorRawT = 0;
let lastCursorMoveTime = 0;

const canvas = document.getElementById('pet');
canvas.width = FRAME_W * SCALE;
canvas.height = FRAME_H * SCALE;
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false;
const fadeCanvas = document.getElementById('pet-fade');
const fadeCtx = fadeCanvas ? fadeCanvas.getContext('2d') : null;
if (fadeCtx) fadeCtx.imageSmoothingEnabled = false;
let fadeClearTimer = null;

let frameIndex = 0;
let petState = 'idle';
let lastActivityAt = Date.now();
let lastCursorX = null;
let lastCursorY = null;
let eyeOffsetX = 0;
let eyeOffsetY = 0;
let typingStateTimer = null;
let blinkTimer = null;
// 品种动画资源：打字=press-left/right 两张 PNG；喝水/拉伸=9列×4行 sprite sheet。
const SPRITE_DIR = './cat-sprite-sheets/';
let frames = [];
let drinkSpriteSheet = new Image();
let stretchSpriteSheet = new Image();
let drinkFrameW = 0, drinkFrameH = 0;
let stretchFrameW = 0, stretchFrameH = 0;

function loadBreedAnimations() {
  frames = ['press-left', 'press-right'].map((name) => {
    const image = new Image();
    image.src = SPRITE_DIR + currentBreed + '-' + name + '.png';
    return image;
  });
  drinkSpriteSheet = new Image();
  drinkSpriteSheet.src = SPRITE_DIR + currentBreed + '-drink-sprite.png';
  drinkSpriteSheet.onload = () => {
    if (drinkSpriteSheet.naturalWidth > 0) {
      drinkFrameW = Math.floor(drinkSpriteSheet.naturalWidth / 9);
      drinkFrameH = Math.floor(drinkSpriteSheet.naturalHeight / 4);
    }
  };
  stretchSpriteSheet = new Image();
  stretchSpriteSheet.src = SPRITE_DIR + currentBreed + '-stretch-sprite.png';
  stretchSpriteSheet.onload = () => {
    if (stretchSpriteSheet.naturalWidth > 0) {
      stretchFrameW = Math.floor(stretchSpriteSheet.naturalWidth / 9);
      stretchFrameH = Math.floor(stretchSpriteSheet.naturalHeight / 4);
    }
  };
}
// 用户可选的 7 种猫咪品种：数据来自 cat-pixel-matrix/（静态 idle 像素矩阵）。
// 每个品种 = rows（34 行 × 34 列字符矩阵）+ palette（配色表，字符 1-9 → palette[0-8]）。
// 字符 '0' = 透明；字符 n → palette[n-1] 颜色。由 src/cat-breeds.js 提供 window.CAT_BREEDS。
const BREED_KEY = 'pixelcat.breed';
const CAT_BREEDS = window.CAT_BREEDS || {};
const CAT_BREED_IDS = Object.keys(CAT_BREEDS);
const CAT_BREED_DEFAULT = CAT_BREED_IDS[0] || 'black-cat';

// ---- 耳机叠加（戴耳机状态）----
// 打开音乐播放器 → 猫戴上耳机；退出/关闭 → 恢复 idle 无耳机。
// 耳机矩阵 17 行 × 36 列（相对 base 矩阵叠加），固定调色板（不随品种变化）。
// 双调色板：耳机像素用 EARPHONE.palette，猫身像素用品种 palette，二者互不影响。
const EARPHONE = window.EARPHONE || { rows: [], palette: [] };
let musicActive = false;


// 当前品种 id（localStorage 持久化，默认第一个品种）。
let currentBreed = CAT_BREED_DEFAULT;
try {
  const saved = localStorage.getItem(BREED_KEY);
  if (saved && CAT_BREEDS[saved]) currentBreed = saved;
} catch { /* localStorage 不可用则用默认 */ }

// currentBreed 就绪后才加载品种动画资源（避免 TDZ ReferenceError）。
loadBreedAnimations();

function getBreedRows() {
  const b = CAT_BREEDS[currentBreed];
  return (b && b.rows) ? b.rows : [];
}
function getBreedPalette() {
  const b = CAT_BREEDS[currentBreed];
  return (b && b.palette) ? b.palette : ['#FFFFFF', '#1C1C1C'];
}
function getBreedName() {
  const b = CAT_BREEDS[currentBreed];
  return (b && b.name) || currentBreed;
}
function setBreed(id, persist = true) {
  if (!CAT_BREEDS[id]) return;
  currentBreed = id;
  appSettings.catBreed = id;
  try { localStorage.setItem(BREED_KEY, id); } catch { /* 仅内存生效 */ }
  loadBreedAnimations(); // 切换品种立刻换全部动画资源
  if (petState !== 'typing') drawIdleFrame();
  // Panel pengaturan menyimpan breed di settings.json; localStorage tetap
  // dipakai supaya dialog lama dan panel air langsung ikut berubah.
  if (persist) {
    invoke('save_settings', { settings: { ...appSettings, catBreed: id } }).catch(() => {});
  }
}

// 从品种矩阵提取「全身毛色」：统计整个矩阵所有非透明像素使用的调色板颜色，
// 出现次数最多的那个必然是大面积毛（黑猫→黑、白猫→白、俄罗斯蓝→灰蓝、
// 奶牛/橘猫→棕黄、三花→白/橙）。用它覆盖眼睛区域即"眼眶融入毛色"。
function getBreedFurColor() {
  const rows = getBreedRows();
  const pal = getBreedPalette();
  if (rows.length === 0) return null;
  const counts = new Map();
  for (const row of rows) {
    if (!row) continue;
    for (let c = 0; c < row.length; c++) {
      const code = row.charCodeAt(c) - 48;
      if (code === 0) continue;
      const color = pal[code - 1];
      if (!color) continue;
      counts.set(color, (counts.get(color) || 0) + 1);
    }
  }
  let best = null;
  let bestN = 0;
  for (const [color, n] of counts) {
    if (n > bestN) { best = color; bestN = n; }
  }
  return best;
}

// 从品种矩阵提取瞳孔真实颜色：取两眼中心 3×3 块（0-indexed 行 9-11，
// 左眼列 8-10、右眼列 17-19）出现最多的字符对应的 palette 色。
// 各品种瞳孔色编码在矩阵里（俄罗斯蓝 '4'→#2E009E、三花 '4'→#DFECE1、
// 暹罗/虎斑 '9'→黑），不用 palette[1] 的近似灰。
function getBreedPupilColor() {
  const rows = getBreedRows();
  const pal = getBreedPalette();
  if (rows.length < 14) return null;
  const counts = new Map();
  const sampleCols = [8, 9, 10, 17, 18, 19];
  for (let r = 9; r <= 11; r++) {
    const row = rows[r];
    for (const c of sampleCols) {
      if (!row) continue;
      const code = row.charCodeAt(c) - 48;
      if (code === 0) continue;
      const color = pal[code - 1];
      if (!color) continue;
      counts.set(color, (counts.get(color) || 0) + 1);
    }
  }
  let best = null;
  let bestN = 0;
  for (const [color, n] of counts) {
    if (n > bestN) { best = color; bestN = n; }
  }
  return best;
}

// ============================================================
// Pose tidur meringkuk (prosedural, bukan badan dipenyet)
// ============================================================
// Matriks 42×42 sel (126×126 px, cell 3) dibentuk dari beberapa elips:
// badan meringkuk, kepala di kiri bawah, dua telinga, kaki depan, dan ekor
// melingkar ke depan. Siluet di-outline 1 sel seperti sprite idle.
const SLEEP_GRID = 42;
const SLEEP_CELL = 3;
const SLEEP_ORIGIN_X = 1;
const SLEEP_ORIGIN_Y = -5;
const SLEEP_BOTTOM_Y = SLEEP_ORIGIN_Y + SLEEP_GRID * SLEEP_CELL; // 121
const SLEEP_BUBBLE_FACTOR = 0.66;
const SLEEP_HEAD_TAIL_X = -24;
let sleepShape = null;

function sleepEllipse(mask, cx, cy, rx, ry) {
  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(SLEEP_GRID - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(SLEEP_GRID - 1, Math.ceil(cy + ry));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      if (nx * nx + ny * ny <= 1) mask[y][x] = 1;
    }
  }
}

function sleepTriangle(mask, ax, ay, bx, by, cx, cy) {
  const sign = (px, py, x1, y1, x2, y2) =>
    (px - x2) * (y1 - y2) - (x1 - x2) * (py - y2);
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
  const x1 = Math.min(SLEEP_GRID - 1, Math.ceil(Math.max(ax, bx, cx)));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
  const y1 = Math.min(SLEEP_GRID - 1, Math.ceil(Math.max(ay, by, cy)));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const d1 = sign(px, py, ax, ay, bx, by);
      const d2 = sign(px, py, bx, by, cx, cy);
      const d3 = sign(px, py, cx, cy, ax, ay);
      const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
      const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
      if (!(hasNeg && hasPos)) mask[y][x] = 1;
    }
  }
}

function buildSleepShape() {
  const empty = () => Array.from({ length: SLEEP_GRID }, () => new Uint8Array(SLEEP_GRID));
  const mask = empty();
  const tail = empty();

  // Ekor: busur dari punggung kanan, melingkar ke bawah lalu ke depan.
  // Seluruh busur diwarnai lebih gelap supaya jelas terbaca sebagai ekor
  // yang memeluk badan, bukan sekadar bayangan.
  for (let i = 0; i <= 40; i++) {
    const a = -0.35 + (i / 40) * 3.35;
    const x = 26 + Math.cos(a) * 14.5;
    const y = 35 + Math.sin(a) * 7.2;
    sleepEllipse(mask, x, y, 1.7, 1.7);
    sleepEllipse(tail, x, y, 1.7, 1.7);
  }
  // Badan meringkuk + kepala rendah + telinga + kaki depan menempel dagu.
  sleepEllipse(mask, 24, 34, 14, 7.5);
  sleepEllipse(mask, 13, 30, 8, 8);
  sleepTriangle(mask, 5.5, 25.5, 10, 18, 13.5, 24.5);
  sleepTriangle(mask, 14, 24, 19.5, 18.5, 21, 26);
  sleepEllipse(mask, 10, 38.5, 3.2, 2.0);
  sleepEllipse(mask, 16.5, 38.7, 3.2, 2.0);

  // Outline 1 sel mengelilingi gabungan siluet.
  const outline = empty();
  for (let y = 0; y < SLEEP_GRID; y++) {
    for (let x = 0; x < SLEEP_GRID; x++) {
      if (mask[y][x]) continue;
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && nx < SLEEP_GRID && ny >= 0 && ny < SLEEP_GRID && mask[ny][nx]) {
            near = true;
            break;
          }
        }
      }
      if (near) outline[y][x] = 1;
    }
  }

  const thigh = empty();
  const backLight = empty();
  const muzzle = empty();
  const earLeft = empty();
  const earRight = empty();
  const paws = empty();
  sleepEllipse(thigh, 31.5, 34, 5.2, 4.6);
  sleepEllipse(backLight, 24, 29.2, 10, 3.2);
  sleepEllipse(muzzle, 12.5, 34, 4.2, 2.4);
  // Bagian dalam telinga dibuat lebih kecil dari segitiga luarnya.
  sleepTriangle(earLeft, 8, 23.5, 10, 20.8, 11.5, 23.5);
  sleepTriangle(earRight, 16, 23.8, 18.8, 21.2, 19.5, 24.5);
  sleepEllipse(paws, 10, 38.5, 2.6, 1.4);
  sleepEllipse(paws, 16.5, 38.7, 2.6, 1.4);

  const clip = (layer) => {
    for (let y = 0; y < SLEEP_GRID; y++) {
      for (let x = 0; x < SLEEP_GRID; x++) {
        if (!mask[y][x]) layer[y][x] = 0;
      }
    }
    return layer;
  };
  return {
    mask,
    outline,
    tail: clip(tail),
    thigh: clip(thigh),
    backLight: clip(backLight),
    muzzle: clip(muzzle),
    earLeft: clip(earLeft),
    earRight: clip(earRight),
    paws: clip(paws),
  };
}

function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length !== 6) return null;
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

function mixHex(a, b, t) {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  if (!ca || !cb) return a || b;
  const mix = (x, y) => Math.round(x + (y - x) * t);
  const toHex = (n) => n.toString(16).padStart(2, '0');
  return `#${toHex(mix(ca.r, cb.r))}${toHex(mix(ca.g, cb.g))}${toHex(mix(ca.b, cb.b))}`;
}

function colorLuminance(hex) {
  const c = hexToRgb(hex);
  if (!c) return 0;
  return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
}

function pickPink(palette) {
  let best = '';
  let bestScore = -1;
  for (const color of palette) {
    const c = hexToRgb(color);
    if (!c) continue;
    const score = c.r - c.g * 0.6 - c.b * 0.2;
    if (c.r > 180 && c.g < 200 && score > bestScore) {
      best = color;
      bestScore = score;
    }
  }
  return best || '#E8A0B4';
}

function drawSleepingCat() {
  const shape = sleepShape || (sleepShape = buildSleepShape());
  const palette = getBreedPalette();
  const fur = getBreedFurColor() || palette[1] || '#1C1C1C';
  const dark = getBreedPupilColor() || palette[1] || '#111111';
  const lum = colorLuminance(fur);
  // Kucing putih tetap punya outline abu tipis agar siluet meringkuk terbaca.
  const outlineColor = lum > 0.82 ? mixHex(fur, dark, 0.34) : (palette[0] || '#FFFFFF');
  const pink = pickPink(palette);
  const shade = mixHex(fur, '#000000', 0.16);
  const light = mixHex(fur, palette[0] || '#FFFFFF', 0.42);
  const highlight = mixHex(fur, palette[0] || '#FFFFFF', 0.22);

  // Napas: badan mengembang-mengempis sangat halus, berporos di lantai.
  const phase = (performance.now() % 3200) / 3200;
  const breath = 1 + Math.sin(phase * Math.PI * 2) * 0.014;
  ctx.save();
  ctx.translate(0, SLEEP_BOTTOM_Y);
  ctx.scale(1, breath);
  ctx.translate(0, -SLEEP_BOTTOM_Y);

  const ox = SLEEP_ORIGIN_X;
  const oy = SLEEP_ORIGIN_Y;
  const cell = SLEEP_CELL;
  const paint = (layer, color) => {
    ctx.fillStyle = color;
    for (let y = 0; y < SLEEP_GRID; y++) {
      for (let x = 0; x < SLEEP_GRID; x++) {
        if (layer[y][x]) ctx.fillRect(ox + x * cell, oy + y * cell, cell, cell);
      }
    }
  };

  paint(shape.outline, outlineColor);
  paint(shape.mask, fur);
  paint(shape.backLight, highlight);
  paint(shape.thigh, shade);
  paint(shape.tail, mixHex(fur, dark, 0.11));
  paint(shape.muzzle, light);
  paint(shape.earLeft, pink);
  paint(shape.earRight, pink);
  paint(shape.paws, light);

  // Mata terpejam: dua garis pendek, bukan titik.
  ctx.fillStyle = dark;
  ctx.fillRect(ox + 8 * cell, oy + 30 * cell, cell * 2, cell);
  ctx.fillRect(ox + 16 * cell, oy + 30 * cell, cell * 2, cell);

  // Hidung + mulut kecil (garis tipis, bukan dua kotak yang terlihat gigi).
  ctx.fillStyle = pink;
  ctx.fillRect(ox + 13 * cell, oy + 33 * cell, cell, cell);
  ctx.fillStyle = dark;
  ctx.fillRect(ox + 12 * cell, oy + 35 * cell, cell * 3, 2);

  // Kumis tipis 1 px.
  ctx.strokeStyle = lum > 0.82 ? 'rgba(70, 70, 70, 0.5)' : 'rgba(255, 255, 255, 0.5)';
  ctx.lineWidth = 1;
  const wy = oy + 34 * cell;
  ctx.beginPath();
  ctx.moveTo(ox + 10 * cell, wy);
  ctx.lineTo(ox + 3 * cell, wy - 3);
  ctx.moveTo(ox + 10 * cell, wy + 2);
  ctx.lineTo(ox + 3 * cell, wy + 5);
  ctx.moveTo(ox + 17 * cell, wy);
  ctx.lineTo(ox + 24 * cell, wy - 3);
  ctx.moveTo(ox + 17 * cell, wy + 2);
  ctx.lineTo(ox + 24 * cell, wy + 5);
  ctx.stroke();

  ctx.restore();

  // Posisi hidung ikut napas supaya air liur tetap menempel.
  const noseX = ox + 13.5 * cell;
  const noseY = SLEEP_BOTTOM_Y + ((oy + 33.5 * cell) - SLEEP_BOTTOM_Y) * breath;
  return { x: noseX, y: noseY };
}

function drawIdleFrame() {
  const rows = getBreedRows();
  if (rows.length === 0) return;
  const palette = getBreedPalette();
  const cell = 3;
  const width = rows[0].length * cell;
  const height = rows.length * cell;
  // 新矩阵 34×34，画布 128×128 → 猫主体 102×102，垂直居中对齐
  const originX = Math.round((canvas.width - width) / 2);
  let originY = Math.round((canvas.height - height) / 2);
  // 戴耳机时：顶部让出 5 行（15px）给耳机头梁（耳机相对 base 在猫头顶上方 5 行），
  // 猫身/眼睛整体下移；idle 高 108 → originY=15 时底部 123<128 仍在画布内。
  // originX 保持不变（猫身与眼睛定位依赖它），耳机左右耳罩以 originX-2cell 为起点
  // 仍能完整落在画布内（耳机宽 36 列，最左 x=originX-6≥0，最右 x≤112<128）。
  if (musicActive) originY = 15;

  const sleeping = petState === 'sleep';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  hitboxDirty = true;

  // Pose tidur meringkuk: badan, kepala, telinga, kaki, dan ekor dibentuk
  // prosedural lalu air liur menetes dari hidung. Tidak ada lagi badan
  // dipenyet vertikal seperti pose loaf lama.
  if (sleeping) {
    const nose = drawSleepingCat();
    if (nose) drawSleepDrool(nose.x, nose.y + 1);
    return;
  }

  // 逐像素上色：字符 '0' 透明，字符 n → palette[n-1]。
  // 新矩阵的白色描边/眼睛/花纹都已在像素里，直接按调色板着色。
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    for (let x = 0; x < row.length; x++) {
      const code = row.charCodeAt(x) - 48; // '0'=0, '1'=1 ...
      if (code === 0) continue;
      const color = palette[code - 1];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(originX + x * cell, originY + y * cell, cell, cell);
    }
  }

  // ---- 灵动眼睛：盖掉矩阵里的静态眼睛块 ----
  // 眼睛在 34×36 矩阵中为 3×3 像素（1-indexed：行 11-13，左眼列 9-11，右眼列 18-20）。
  // 原版观感：白眼球底 + 黑瞳孔，瞳孔随鼠标转动；眨眼=闭眼横线；瞌睡=细眯眼。
  // LE/RE 严格保持 3×3 cell（= 原矩阵中白色眼睛区），待机/眨眼/闭眼共用——
  // **待机睁眼状态绝不改动**。睡觉时单独按 3×4 区域（眼白含上下 2 行边界）处理。
  const LE = { x: originX + 8 * cell, y: originY + 10 * cell, w: 3 * cell, h: 3 * cell };
  const RE = { x: originX + 17 * cell, y: originY + 10 * cell, w: 3 * cell, h: 3 * cell };
  idleEyeRects = [LE, RE]; // 供红温保护使用（眼睛不染红）
  const eyeWhite = palette[0] || '#FFFFFF';
  // 瞳孔真实颜色：从品种矩阵的眼睛中心块提取（俄罗斯蓝=深靛蓝#2E009E、
  // 三花=淡绿白#DFECE1、暹罗/虎斑=黑…每个品种都编码在矩阵里），
  // palette[1] 只是「深灰」近似，对特定品种会偏色。
  const eyeDark = getBreedPupilColor() || palette[1] || '#1C1C1C';
  const blinking = petState === 'blink';
  // 瞳孔 3×3 cell（9×9px = 眼白大小），跟随鼠标偏移 ±1px → 转动时两侧露出眼白边。
  const ex = Math.max(-1, Math.min(1, Math.round(eyeOffsetX * 0.35)));
  const ey = Math.max(-1, Math.min(1, Math.round(eyeOffsetY * 0.35)));
  const pupilW = cell * 3;
  const pupilH = cell * 3;
  // 闭眼时眼睛区域填充的「毛色」：取整个矩阵出现最多的颜色（全身毛色，
  // 黑猫→黑、白猫→白、俄罗斯蓝→灰蓝、奶牛/橘猫→棕黄…），
  // 提取失败才退化到 palette[1]（身体色）。
  const furColor = getBreedFurColor() || palette[1] || eyeDark;
  // 眨眼时眼睛区域先用毛色填平（盖掉矩阵里的白眼球），再画一条深色闭合横线。
  // closedLineY1/Y2、lineW 依赖 eye，必须在循环内计算。
  for (const eye of [LE, RE]) {
    const lineW = Math.max(1, Math.round(cell * 0.66));
    if (blinking) {
      // 眨眼：同样先盖掉眼白与白色描边，再画一条深色横线。
      ctx.fillStyle = furColor;
      ctx.fillRect(eye.x - cell, eye.y - cell, eye.w + cell * 2, eye.h + cell * 2);
      ctx.fillStyle = eyeDark;
      ctx.fillRect(eye.x + Math.round(cell * 0.5), eye.y + Math.round(eye.h * 0.45), eye.w - cell, lineW);
    } else {
      // 睁眼：白眼球底 + 瞳孔 2×2 cell 居中，随鼠标转动（±1px 抖动感）
      ctx.fillStyle = eyeWhite;
      ctx.fillRect(eye.x, eye.y, eye.w, eye.h);
      ctx.fillStyle = eyeDark;
      ctx.fillRect(
        eye.x + Math.round((eye.w - pupilW) / 2) + ex,
        eye.y + Math.round((eye.h - pupilH) / 2) + ey,
        pupilW,
        pupilH
      );
    }
  }

  // ---- 戴耳机：耳机层（双调色板覆盖层，固定 EARPHONE.palette）----
  // 耳机矩阵相对 base（= idle 前加 5 行0 + 每行前加 2 个0）叠加在前 17 行；
  // 因此耳机 overlay (i,j) 在画布上的位置 = base(i,j) = idle(i-5, j-2)。
  // 仅覆盖耳机像素（非'0'），猫身像素仍用品种 palette（互不影响）。
  if (musicActive && EARPHONE.rows.length > 0) {
    for (let i = 0; i < EARPHONE.rows.length; i++) {
      const erow = EARPHONE.rows[i];
      for (let j = 0; j < erow.length; j++) {
        const code = erow.charCodeAt(j) - 48; // '0'=0 ...
        if (code === 0) continue;
        const color = EARPHONE.palette[code - 1];
        if (!color) continue;
        ctx.fillStyle = color;
        ctx.fillRect(originX + (j - 2) * cell, originY + (i - 5) * cell, cell, cell);
      }
    }
  }

  // 打字红温后处理层（眼睛区域保护，不染红）。
  applyHeatEffects();
}

// Air liur saat tidur: tetesan dari hidung yang memanjang-memendek
// (animasi "menggedut") dengan kilau putih. Digambar di atas badan kucing.
function drawSleepDrool(nx, ny) {
  const phase = (performance.now() % 1800) / 1800;
  const pulse = 0.5 + 0.5 * Math.sin(phase * Math.PI * 2); // 0..1
  const len = 4 + 8 * pulse;
  const r = 2 + 1.4 * pulse;
  const bx = nx + Math.sin(phase * Math.PI * 4) * 0.8;
  const by = ny + len;

  // Outline kebiruan gelap supaya terlihat di bulu putih.
  ctx.fillStyle = 'rgba(35, 95, 140, 0.55)';
  ctx.fillRect(nx - 1, ny, 2, len + 2);
  ctx.beginPath();
  ctx.arc(bx, by, r + 1, 0, Math.PI * 2);
  ctx.fill();

  // Tetesan air liur.
  ctx.fillStyle = '#7ED6FF';
  ctx.fillRect(nx - 0.5, ny, 1, len);
  ctx.beginPath();
  ctx.arc(bx, by, r, 0, Math.PI * 2);
  ctx.fill();

  // Kilau.
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.fillRect(nx - 0.5, ny + 1, 1, Math.max(2, len * 0.45));
  ctx.fillRect(bx - r * 0.35, by - r * 0.35, 1, 1);
}

// 像素猫眼睛：4 个白色矩形（上、下、左、右）围框 + 中央黑色瞳孔。
// 原版 drawPixelEyes 仅打字帧眼睛参考（待机眼睛已由 drawIdleFrame 灵动眼睛替代）。
// 数据来自 IDLE_SPRITE 30×34 矩阵（cell=3, origin=(19,13)）：
//   左眼：上白(43,37,9,3) 下白(43,49,9,3) 左竖(40,40,3,9) 右竖(52,40,3,9)，瞳孔(43,40,9,9)
//   右眼：上白(70,37,9,3) 下白(70,49,9,3) 左竖(67,40,3,9) 右竖(79,40,3,9)，瞳孔(70,40,9,9)
function drawPixelEyes() {
  const ex = Math.round(eyeOffsetX);
  const ey = Math.round(eyeOffsetY);
  ctx.fillStyle = '#f5f5f5';
  // 左眼 4 块白色
  ctx.fillRect(43, 37, 9, 3);
  ctx.fillRect(43, 49, 9, 3);
  ctx.fillRect(40, 40, 3, 9);
  ctx.fillRect(52, 40, 3, 9);
  // 右眼 4 块白色
  ctx.fillRect(70, 37, 9, 3);
  ctx.fillRect(70, 49, 9, 3);
  ctx.fillRect(67, 40, 3, 9);
  ctx.fillRect(79, 40, 3, 9);
  // 瞳孔：整块黑色 9×9，整体随 eyeOffset 移动（不再散开错位）
  ctx.fillStyle = '#111';
  ctx.fillRect(43 + ex, 40 + ey, 9, 9);
  ctx.fillRect(70 + ex, 40 + ey, 9, 9);
}

function drawFrame(idx) {
  const frame = frames[idx % frames.length];
  if (!frame.complete || frame.naturalWidth === 0) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  hitboxDirty = true;
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
  // 打字红温后处理层。
  applyHeatEffects();
}

function advanceOneFrame() {
  frameIndex = (frameIndex + 1) % frames.length;
  drawFrame(frameIndex);
}

// ---- Crossfade antar pose ----
// Frame lama dibekukan di #pet-fade lalu memudar di atas pose baru.
// Hanya dipakai untuk transisi jaga <-> tidur; transisi lain cukup instan
// supaya ketikan tetap responsif.
function capturePoseCrossfade() {
  if (!fadeCanvas || !fadeCtx) return;
  clearTimeout(fadeClearTimer);
  fadeCtx.clearRect(0, 0, fadeCanvas.width, fadeCanvas.height);
  fadeCtx.drawImage(canvas, 0, 0);
  fadeCanvas.style.transition = 'none';
  fadeCanvas.style.opacity = '1';
}

function playPoseCrossfade() {
  if (!fadeCanvas) return;
  void fadeCanvas.offsetWidth; // paksa style "opacity:1" diterapkan dulu
  fadeCanvas.style.transition = 'opacity 0.34s ease';
  fadeCanvas.style.opacity = '0';
  clearTimeout(fadeClearTimer);
  fadeClearTimer = setTimeout(() => {
    if (fadeCtx) fadeCtx.clearRect(0, 0, fadeCanvas.width, fadeCanvas.height);
    fadeCanvas.style.transition = 'none';
    fadeCanvas.style.opacity = '0';
  }, 380);
}

function clearPoseCrossfade() {
  if (!fadeCanvas) return;
  clearTimeout(fadeClearTimer);
  fadeCanvas.style.transition = 'none';
  fadeCanvas.style.opacity = '0';
  if (fadeCtx) fadeCtx.clearRect(0, 0, fadeCanvas.width, fadeCanvas.height);
}

// Bubble mengikuti kucing yang digeser ke tepi layar, tetapi tetap dijepit
// di dalam jendela supaya teks notifikasi tidak terpotong. Ujung ekor selalu
// diarahkan ke kepala kucing (kiri bawah saat meringkuk).
function updateBubblePlacement() {
  const el = getQuoteEl();
  if (!el) return;
  const winW = window.innerWidth || 260;
  const bw = el.offsetWidth || 0;
  const baseLeft = (winW - bw) / 2;
  const minLeft = 2;
  const maxLeft = Math.max(minLeft, winW - bw - 2);
  const left = Math.max(minLeft, Math.min(maxLeft, baseLeft + petOffsetX));
  const shift = left - baseLeft;
  el.style.setProperty('--bubble-shift-x', shift.toFixed(1) + 'px');

  // Kucing di area atas layar: bubble dipindah ke bawah agar tidak
  // terpotong oleh tepi work area. Ambang 60px membuat perpindahan terjadi
  // setelah kucing benar-benar mendekati tepi atas.
  const below = petOffsetY > 60;
  document.body.classList.toggle('bubble-below', below);
  // Di sisi kanan layar, notifikasi memanjang ke atas sebagai kolom sempit.
  const column = !below && petOffsetX > 24 && el.classList.contains('bubble-notification');
  document.body.classList.toggle('bubble-column', column);

  const scale = Math.max(0.5, Math.min(1.5, Number(appSettings.scale) || 1));
  const headRel = below ? 0 : (petState === 'sleep' ? SLEEP_HEAD_TAIL_X : -7.5) * scale;
  let tailX = petOffsetX + headRel - shift;
  if (bw > 30) {
    const margin = 14;
    tailX = Math.max(-bw / 2 + margin, Math.min(bw / 2 - margin, tailX));
  }
  document.documentElement.style.setProperty('--pet-tail-x', tailX.toFixed(1) + 'px');
}

// Terapkan offset dari Rust (drag / koreksi skala) ke CSS.
function applyPetOffset(x, y) {
  petOffsetX = Number(x) || 0;
  petOffsetY = Number(y) || 0;
  document.documentElement.style.setProperty('--pet-offset-x', petOffsetX.toFixed(1) + 'px');
  document.documentElement.style.setProperty('--pet-offset-y', petOffsetY.toFixed(1) + 'px');
  updateBubblePlacement();
}

function setPetState(nextState, opts) {
  if (nextState === petState) return;
  const prev = petState;
  const sleepTransition = (prev === 'sleep') !== (nextState === 'sleep');
  if (sleepTransition && !isOverlayActive()) {
    if (!opts || !opts.poseCaptured) capturePoseCrossfade();
  }
  // Jangan panggil clearPoseCrossfade() untuk transisi non-tidur: transisi
  // typing→idle sering terjadi saat fade tidur masih berjalan (360 ms vs
  // 340 ms), dan menghapus overlay di tengah fade membuat pose lama hilang
  // sekejap. Biarkan fade selesai sendiri; overlay animation yang benar-benar
  // butuh kanvas bersih memanggil clearPoseCrossfade() saat mulai.

  petState = nextState;
  document.body.classList.toggle('pet-idle', nextState === 'idle');
  document.body.classList.toggle('pet-blink', nextState === 'blink');
  document.body.classList.toggle('pet-sleep', nextState === 'sleep');
  document.body.classList.toggle('pet-typing', nextState === 'typing');
  // 睡觉时循环呼噜声，醒来停止
  if (nextState === 'sleep') startPurr();
  else stopPurr();
  updateBubblePlacement();
  // Kutipan tidak boleh muncul di atas kucing yang sedang tidur.
  if (nextState === 'sleep' && bubbleOwner === 'quote') hideBubble();
  // 喝水/拉伸动画期间：状态照常切换（记录 petState），但不重绘，保持覆盖帧
  if (isOverlayActive()) return;
  if (nextState === 'typing') {
    if (prev !== 'typing') drawFrame(frameIndex);
  } else {
    drawIdleFrame();
  }
  if (sleepTransition) playPoseCrossfade();
  // Bubble yang sedang tampil perlu jangkar baru saat pose berubah.
  if (bubbleOwner) syncBubbleWindow(true);
}

function scheduleBlink() {
  clearTimeout(blinkTimer);
  blinkTimer = setTimeout(() => {
    if (petState === 'idle' && !isOverlayActive()) {
      setPetState('blink');
      setTimeout(() => {
        if (petState === 'blink') setPetState('idle');
      }, 130);
    }
    scheduleBlink();
  }, 10000 + Math.random() * 10000);
}

function updateIdleState() {
  if (isOverlayActive()) return; // 覆盖动画期间保持覆盖帧，不切睡眠
  if (petState === 'typing' || petState === 'blink') return;
  if (Date.now() - lastActivityAt >= SLEEP_AFTER_IDLE_MS) {
    // Jangan panggil setPetState berulang tiap 250 ms: itu me-restart purr
    // dan menggambar ulang pose tidur terus-menerus. Animasi air liur punya
    // interval sendiri di bawah.
    if (petState !== 'sleep') setPetState('sleep');
    return;
  }
  if (petState === 'sleep') setPetState('idle');
}

function handleTyping() {
  lastActivityAt = Date.now();
  // 记录本次敲击时间戳（滑动窗口统计当前打字速率）。
  const now = Date.now();
  recordTypingStat();
  keyTimes.push(now);
  // 只保留最近 1 秒内的敲击，统计出「每秒敲击次数」。
  while (keyTimes.length > 0 && now - keyTimes[0] > HEAT_RATE_WINDOW_MS) {
    keyTimes.shift();
  }
  updateHeat();
  // 覆盖动画期间：只叠加红温后处理，不覆盖覆盖帧
  if (isOverlayActive()) {
    if (petHeat > 0) redrawOverlay();
    return;
  }
  // Tangkap pose tidur SEBELUM frame mengetik digambar, supaya crossfade
  // berangkat dari kucing meringkuk (bukan dari frame ketikan).
  const wakingFromSleep = petState === 'sleep';
  if (wakingFromSleep) capturePoseCrossfade();
  advanceOneFrame();
  setPetState('typing', wakingFromSleep ? { poseCaptured: true } : null);
  clearTimeout(typingStateTimer);
  typingStateTimer = setTimeout(() => {
    if (petState === 'typing') setPetState('idle');
  }, TYPING_VISIBLE_MS);
}

// ---- 打字红温实现 ----
// 由滑动窗口打字速率计算「目标红温强度」：速率 ≤ 阈值 → 0（完全不红）；
// 速率达到 HEAT_RATE_MAX → 100（满红温）；之间线性渐变。
// 关键：速率只更新 targetHeat，petHeat 每帧向 targetHeat 缓慢逼近（lerp），
// 让红温「慢慢变红、慢慢消退」，避免速率突变导致的突兀跳变。
function updateHeat() {
  const now = Date.now();
  // 清理窗口外的旧敲击记录。
  while (keyTimes.length > 0 && now - keyTimes[0] > HEAT_RATE_WINDOW_MS) {
    keyTimes.shift();
  }
  const rate = keyTimes.length; // 最近 1 秒内的敲击次数 = 每秒速率
  if (rate <= HEAT_RATE_THRESHOLD) {
    targetHeat = 0;
    fastTypingSince = 0;
  } else {
    if (!fastTypingSince) fastTypingSince = now;
    targetHeat = Math.min(
      HEAT_MAX,
      ((rate - HEAT_RATE_THRESHOLD) / (HEAT_RATE_MAX - HEAT_RATE_THRESHOLD)) * HEAT_MAX
    );
  }
  // petHeat 向 targetHeat 平滑逼近：升温用 HEAT_SMOOTH_UP，降温用 HEAT_SMOOTH_DOWN。
  // 每帧（heatLoop 100ms）逼近一次，系数越小过渡越慢越柔和。
  const smooth = targetHeat > petHeat ? HEAT_SMOOTH_UP : HEAT_SMOOTH_DOWN;
  petHeat += (targetHeat - petHeat) * smooth;
  // 收敛到极小值时归零（避免残留极淡的红色）。
  if (petHeat < 0.5) petHeat = 0;
}

// Alis marah: garis tebal miring ke arah tengah mata (kiri turun ke kanan,
// kanan turun ke kiri). Digambar per langkah piksel agar tetap terasa pixel-art.
function drawSlantedBrow(x, y, w, dir) {
  const steps = 5;
  const sw = w / steps;
  for (let i = 0; i < steps; i++) {
    const p = i / (steps - 1);
    const yy = y + (dir > 0 ? p * 3 : (1 - p) * 3);
    ctx.fillRect(Math.round(x + i * sw), Math.round(yy), Math.ceil(sw) + 1, 3);
  }
}

function drawAngryBrows(alpha) {
  // Frame mengetik memakai sprite 128x128 dengan posisi mata tetap; frame
  // diam memakai posisi mata hasil hitung drawIdleFrame (ikut breed/headphone).
  const rects = petState === 'typing'
    ? HEAT_EYE_RECTS_TYPING
    : (idleEyeRects || HEAT_EYE_RECTS_IDLE);
  if (!rects || rects.length < 2) return;
  const [le, re] = rects;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = '#3a0b0b';
  drawSlantedBrow(le.x - 1, le.y - 6, le.w + 2, 1);
  drawSlantedBrow(re.x - 1, re.y - 6, re.w + 2, -1);
  ctx.restore();
}

// Tanda kemarahan ala manga (Empat garis membentuk silang dengan celah di
// tengah) di atas kepala. Warnanya merah dengan outline gelap supaya tetap
// terbaca di atas bulu oranye, hitam, maupun putih.
function drawAngerMark(alpha) {
  const phase = performance.now() / 110;
  const pulse = 1 + 0.09 * Math.sin(phase);
  const cx = 104;
  const cy = 20;

  const arm = (x, y, w, h) => {
    ctx.fillStyle = '#5a0a12';
    ctx.fillRect(cx + x - 1, cy + y - 1, w + 2, h + 2);
    ctx.fillStyle = '#ff3b4a';
    ctx.fillRect(cx + x, cy + y, w, h);
  };

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);
  ctx.scale(pulse, pulse);
  ctx.translate(-cx, -cy);
  arm(-12, -2, 8, 4); // kiri
  arm(4, -2, 8, 4);   // kanan
  arm(-2, -12, 4, 8); // atas
  arm(-2, 4, 4, 8);   // bawah
  ctx.restore();
}

// 把当前热度映射为「冒汗 + marah」效果：
//   - 所有热度: 汗滴 biru di atas kepala (jumlah/ukuran mengikuti heat)
//   - heat ≥ HEAT_ANGER_START: rona merah di badan, alis tajam, tanda marah
// Efek digambar setelah frame kucing, jadi selalu menimpa ekspresi netral.
function applyHeatEffects() {
  // Kucing tidur tidak berkeringat/marah; pose tidur juga mengubah posisi mata.
  if (petHeat <= 0 || petState === 'sleep') return;

  const t = Math.min(1, petHeat / HEAT_MAX);
  const angerReady =
    fastTypingSince > 0 && Date.now() - fastTypingSince >= ANGER_DELAY_MS;
  const anger = angerReady
    ? Math.max(0, Math.min(1, (petHeat - HEAT_ANGER_START) / (HEAT_ANGER_FULL - HEAT_ANGER_START)))
    : 0;

  // 1) Rona merah: source-atop hanya mewarnai piksel kucing, area transparan
  //    tetap tembus pandang. Alpha dijaga rendah agar tidak jadi blok merah.
  if (anger > 0) {
    ctx.save();
    ctx.globalCompositeOperation = 'source-atop';
    ctx.globalAlpha = 0.06 + 0.18 * anger;
    ctx.fillStyle = '#ff3b30';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  // 2) 汗滴数量：0~100 热度 → 0/1/2/3 滴（前 35% 1 滴、70% 2 滴、满 3 滴）
  const dropCount = t <= 0.35 ? 1 : (t <= 0.7 ? 2 : SWEAT_MAX_DROPS);
  // 透明度：低热度淡、满热度实（汗滴是半透明水珠，不像红温那么浓）
  const alpha = 0.35 + 0.5 * t;
  const phase = (performance.now() / SWEAT_WAVE) * Math.PI * 2;

  // 汗滴大小随热度：满热度时稍大
  const radius = 3.5 + 1.2 * t;

  for (let i = 0; i < dropCount; i++) {
    // 汗滴沿头顶水平分布，居中偏右（避开猫耳朵），上下轻微浮动模拟「鼓出」的汗珠
    const cx = SWEAT_BASE_X + (i - (dropCount - 1) / 2) * SWEAT_X_GAP;
    const bob = Math.sin(phase + i * 1.3) * SWEAT_AMP;
    const cy = SWEAT_Y_TOP + radius + bob;

    // 汗滴本体：天蓝色半透明，圆形
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#7EC8FF';
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
    // 高光：左上一小块白色，增强水珠立体感
    ctx.globalAlpha = Math.min(1, alpha * 0.9);
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(cx - radius * 0.35, cy - radius * 0.35, radius * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 3) Ekspresi marah saat ketikan cepat/berat.
  if (anger > 0) {
    if (!isOverlayActive()) drawAngryBrows(0.55 + 0.45 * anger);
    drawAngerMark(0.35 + 0.65 * anger);
  }
}

// 热度主循环：冷却 + 有热度时重绘当前帧（冒汗随热度平滑渐变）。
// 喝水动画播放期间：保持喝水帧（heatLoop 不覆盖喝水帧内容）。
function heatLoop() {
  updateHeat();
  if (isOverlayActive()) {
    // 覆盖动画期间：只重绘冒汗，不重画帧
    if (petHeat > 0) redrawOverlay();
    return;
  }
  if (petHeat > 0) {
    if (petState === 'typing') drawFrame(frameIndex);
    else drawIdleFrame();
  }
}

function handleCursorPosition(event) {
  const point = event && event.payload ? event.payload : event;
  if (!point) return;

  const moved = lastCursorX === null || point.x !== lastCursorX || point.y !== lastCursorY;
  if (moved) {
    lastActivityAt = Date.now();
    lastCursorMoveAt = Date.now();
    if (petState === 'sleep') setPetState('idle');
    // 光标动了才启动形变循环；静止后循环自己停下。
    startDragLoop();
  }
  lastCursorX = point.x;
  lastCursorY = point.y;

  // 空闲（不拖拽）时：Rust 光标事件 ~16ms 一帧持续推送 x/y（屏幕坐标 CSS 像素），
  // 用它更新 lastPointerX/Y → dragLoop 计算空闲鼠标速度 → 身体朝鼠标移动方向拉伸。
  if (!dragging) {
    lastPointerX = point.x;
    lastPointerY = point.y;
  }

  // 1) 运动速度驱动：本次与上次光标的位移 ÷ 实际间隔 = 速度（px/s），驱动瞳孔方向。
  let velX = 0;
  let velY = 0;
  if (lastCursorRawX !== null) {
    const dt = Math.max(Date.now() - lastCursorRawT, 1);
    velX = (point.x - lastCursorRawX) * (1000 / dt);
    velY = (point.y - lastCursorRawY) * (1000 / dt);
    if (velX !== 0 || velY !== 0) lastCursorMoveTime = Date.now();
  }
  lastCursorRawX = point.x;
  lastCursorRawY = point.y;
  lastCursorRawT = Date.now();

  // 2) 期望瞳孔偏移：速度 ÷ 灵敏度，方向即鼠标运动方向。
  //    16ms 帧单帧位移噪声大 → 目标先过低通平滑，再 clamp。
  //    鼠标静止超过 IDLE_RETURN_MS 后目标回中（眼睛自然凝望）。
  let tx, ty;
  if (Date.now() - lastCursorMoveTime > EYE_IDLE_RETURN_MS) {
    tx = 0;
    ty = 0;
  } else {
    eyeVelSmoothedX += (velX / EYE_VEL_SCALE - eyeVelSmoothedX) * EYE_VEL_SMOOTH;
    eyeVelSmoothedY += (velY / EYE_VEL_SCALE - eyeVelSmoothedY) * EYE_VEL_SMOOTH;
    tx = Math.max(-EYE_RADIUS_X, Math.min(EYE_RADIUS_X, eyeVelSmoothedX));
    ty = Math.max(-EYE_RADIUS_Y, Math.min(EYE_RADIUS_Y, eyeVelSmoothedY));
  }

  // 3) 椭圆环绕约束：超出椭圆半径则沿方向压缩回边界。
  const nx = tx / EYE_RADIUS_X;
  const ny = ty / EYE_RADIUS_Y;
  const norm = Math.hypot(nx, ny);
  if (norm > 1) {
    tx = (nx / norm) * EYE_RADIUS_X;
    ty = (ny / norm) * EYE_RADIUS_Y;
  }
  // 目标为回中(0,0)时用慢速回中 → 眼睛驻留更久、缓缓归位；跟随鼠标时仍快速
  const followSmooth = (tx === 0 && ty === 0) ? EYE_RETURN_SMOOTH : EYE_FOLLOW_SMOOTH;
  eyeOffsetX += (tx - eyeOffsetX) * followSmooth;
  eyeOffsetY += (ty - eyeOffsetY) * followSmooth;
  // 覆盖动画期间：不重绘 idle（保持覆盖帧），仅当有红温时刷新后处理
  if (isOverlayActive()) {
    if (petHeat > 0) redrawOverlay();
    return;
  }
  if (petState !== 'typing') {
    // 瞳孔只有取整后 ±1 像素的位移，同一格内不必重绘整只猫。
    const ex = Math.max(-1, Math.min(1, Math.round(eyeOffsetX * 0.35)));
    const ey = Math.max(-1, Math.min(1, Math.round(eyeOffsetY * 0.35)));
    if (ex !== lastEyeDrawX || ey !== lastEyeDrawY) {
      lastEyeDrawX = ex;
      lastEyeDrawY = ey;
      drawIdleFrame();
    }
  }
}

// ---- 身体底部锚定形变：rAF 物理 ----
// 与拖拽同款模型：猫底部钉在窗口内不动（transform-origin: 50% 100%），
// 鼠标上移 → 身体从底部向上拉长；左/右移 → 身体向该方向倾斜 + 横向滞后；
// 空闲与拖拽共用同一套模型，只是幅度更小、更柔。
let lastPointerXLast = 0;
let lastPointerYLast = 0;
let lastPointerLast = false;
let lastIdleMoveTime = 0; // 上次空闲鼠标移动时刻

function startDragLoop() {
  if (dragLoopRunning) return;
  dragLoopRunning = true;
  lastPointerLast = false;
  lastDragFrameAt = 0;
  lastDragTime = performance.now();
  requestAnimationFrame(dragLoop);
}

function dragLoop(frameTime) {
  if (!dragLoopRunning) return;
  const frameNow = typeof frameTime === 'number' ? frameTime : performance.now();
  // 30fps 足够顺滑；2 核 i3 上比 60fps 省一半绘制。
  if (lastDragFrameAt && frameNow - lastDragFrameAt < 30) {
    requestAnimationFrame(dragLoop);
    return;
  }
  lastDragFrameAt = frameNow;
  // 速度：上一帧到本帧的鼠标位移 ÷ 间隔（拖动中由 pointermove 更新 lastPointerX/Y）
  const now = frameNow;
  const dt = Math.max(now - lastDragTime, 1);
  lastDragTime = now;
  let vxScreen = 0;
  let vyScreen = 0;
  if (lastPointerLast) {
    vxScreen = (lastPointerX - lastPointerXLast) / (dt / 1000);
    vyScreen = (lastPointerY - lastPointerYLast) / (dt / 1000);
  }
  lastPointerXLast = lastPointerX;
  lastPointerYLast = lastPointerY;
  lastPointerLast = true;

  // ---- 速度平滑（拖拽/空闲各自幅度）----
  // 拖拽：speed 平滑快、幅度上限大
  // 空闲：平滑慢、幅度上限小
  let maxStretch, maxTilt, lagSmooth, velSmooth;
  if (dragging) {
    maxStretch = STRETCH_MAX_DRAG;  // 0.3（更明显的拉长）
    maxTilt = TILT_MAX_DRAG;        // 16°（明显倾斜）
    lagSmooth = BODY_LAG_SMOOTH;    // 0.12
    velSmooth = 0.3;
  } else {
    maxStretch = STRETCH_MAX_IDLE;  // 0.03（极轻微拉长）
    maxTilt = TILT_MAX_IDLE;        // 2°（极轻微倾斜）
    lagSmooth = 0;                  // 空闲不产生横向位移 → 小猫位置完全不变（只绕底部倾斜+拉长）
    velSmooth = 0.35;
  }

  // 平滑屏幕速度（避免单帧抖动）
  dragVelX += (vxScreen - dragVelX) * velSmooth;
  dragVelY += (vyScreen - dragVelY) * velSmooth;
  // 空闲静止：驻留 2 秒后速度才开始缓慢衰减 → 身体形变保持更久、回正更慢
  if (!dragging && now - lastIdleMoveTime > 2000) {
    dragVelX *= 0.92;
    dragVelY *= 0.92;
  }

  // ---- 向上拉长（scaleY，底部锚定）----
  // 鼠标上移（vy < 0）→ 拉长；下移 → 回正；速度越快拉得越多（clamp 上限）
  // 触发阈值 50px/s：只有明显向上移动才有一丝形变，慢移不触发
  const velUp = -dragVelY; // 向上速度为正
  const targetStretch = velUp > 50 ? Math.min(maxStretch, velUp / STRETCH_SPEED_SCALE) : 0;
  stretchUpV += (targetStretch - stretchUp) * STRETCH_SMOOTH;
  stretchUpV *= STRETCH_DAMP;
  stretchUp += stretchUpV;
  // 向下移明确回正（不残留）
  if (dragVelY > 50) { stretchUp = 0; stretchUpV = 0; }

  // ---- 左右倾斜（rotate）----
  // 鼠标右移 → 头向右倾（+deg）；左移 → 左侧；触发阈值 50px/s
  const targetTilt = Math.max(-maxTilt, Math.min(maxTilt, dragVelX / 320));
  headTilt += (targetTilt - headTilt) * TILT_SMOOTH;

  // ---- 身体横向滞后（translateX，跟随但慢半拍；仅拖拽）----
  // 空闲时 lagSmooth=0 → 不产生横向位移，小猫锚在原地，只有倾斜/拉长形变。
  let targetBodyX = 0;
  if (dragging) {
    targetBodyX = dragVelX > 30 ? Math.min(14, dragVelX / 70) : dragVelX < -30 ? Math.max(-14, dragVelX / 70) : 0;
  }
  bodyOffsetXV += (targetBodyX - bodyOffsetX) * lagSmooth;
  bodyOffsetXV *= BODY_LAG_DAMP;
  bodyOffsetX += bodyOffsetXV;

  // 鼠标静止驻留 2 秒后，身体形变才慢速回正（回正比之前更慢）
  if (!dragging && Math.abs(vxScreen) < 5 && Math.abs(vyScreen) < 5 && now - lastIdleMoveTime > 2000) {
    bodyOffsetX *= 0.96;
    headTilt *= 0.965;
  }

  // ---- 组装 transform（底部锚定）----
  // translateX(身体滞后) rotate(倾斜) scaleY(1+拉长)
  // origin 底部：整个形变像猫脚钉在地上、身体向上/侧向延伸
  petWrapper.style.transformOrigin = '50% 100%';
  petWrapper.style.transform =
    `translateX(${bodyOffsetX.toFixed(2)}px) rotate(${headTilt.toFixed(2)}deg) scaleY(${(1 + stretchUp).toFixed(4)})`;

  // ---- 归零：彻底复位让 CSS 动画接管 ----
  const settled = stretchUp < 0.004 && Math.abs(headTilt) < 0.5 && Math.abs(bodyOffsetX) < 0.5;
  if (settled) {
    stretchUp = 0; stretchUpV = 0;
    headTilt = 0;
    bodyOffsetX = 0; bodyOffsetXV = 0;
    petWrapper.style.transformOrigin = '';
    petWrapper.style.transform = 'none';
  }

  // 完全静止且 1.2 秒没有光标移动 → 停掉 rAF（下一次光标事件会重新启动）。
  // 拖拽中或形变尚未回正时继续跑。
  const keepRunning = dragging || !settled || (now - lastCursorMoveAt < 1200);
  if (keepRunning) {
    requestAnimationFrame(dragLoop);
  } else {
    dragLoopRunning = false;
    dragVelX = 0;
    dragVelY = 0;
    lastPointerLast = false;
  }
}

// fetch + decodeAudioData：把 mp3 解码为 AudioBuffer 常驻内存。
// 解码完成后 soundBuffers[name] 就绪，此后播放**零延迟、永不丢声**。
function loadSound(name, url) {
  if (!soundCtx) return;
  fetch(url)
    .then((res) => res.arrayBuffer())
    .then((data) => decodeIntoBuffer(name, data))
    .catch(() => { /* 音频加载失败静默忽略 */ });
}

// 解码 AudioBuffer：兼容 Promise 与回调两种 WKWebView 实现。
// 关键：检测到 Promise 风格就只用 Promise，否则只走回调，绝不同时执行两遍。
function decodeIntoBuffer(name, data) {
  let promise = null;
  let callbackMode = false;
  try {
    promise = soundCtx.decodeAudioData(data);
  } catch (err) {
    callbackMode = true;
  }
  if (promise && typeof promise.then === 'function') {
    promise
      .then((buf) => { soundBuffers[name] = buf; })
      .catch(() => { /* 解码失败忽略 */ });
    return;
  }
  // 回调风格（旧版本 decodeAudioData 返回 undefined 且需传回调）
  if (!callbackMode && promise === undefined) {
    callbackMode = true;
  }
  if (callbackMode) {
    let settled = false;
    const finish = (buf) => {
      if (settled) return;
      settled = true;
      soundBuffers[name] = buf;
    };
    try {
      soundCtx.decodeAudioData(data, finish, () => { settled = true; });
    } catch (err) {
      settled = true;
    }
  }
}

// 循环播放的 source（呼噜声）：单例常驻，睡着循环、醒来即停。
let purrSource = null;
const PURR_VOLUME = 0.1; // 呼噜声音量（原声的 1/10，作为背景白噪音）
function startPurr() {
  if (!appSettings.soundEnabled) return;
  if (!soundCtx || !soundBuffers['purring'] || purrSource) return;
  // 音量控制：GainNode 把 LoopSource 输出压到 0.1（1/10），
  // 这样呼噜声是轻柔背景，不盖过其他提示音。
  const src = soundCtx.createBufferSource();
  src.buffer = soundBuffers['purring'];
  src.loop = true;
  const gain = soundCtx.createGain();
  gain.gain.value = PURR_VOLUME;
  src.connect(gain);
  gain.connect(soundCtx.destination);
  src.start();
  purrSource = src;
}
function stopPurr() {
  if (!purrSource) return;
  try { purrSource.stop(); } catch (err) { /* 已停止则忽略 */ }
  purrSource = null;
}

// 播放已解码的 AudioBuffer：每次新建 BufferSource → 连点多少次响多少次，
// 互不打断、不丢声。限制最大并发 MAX_SOUND_CONCURRENCY：超过时自动
// 掐断最旧的声音再播新的（防极端连点爆音/内存堆积，同时保证最新一次必响）。
const MAX_SOUND_CONCURRENCY = 8;
function playBuffer(name) {
  if (!appSettings.soundEnabled) return false;
  if (!soundCtx || !soundBuffers[name]) return false;
  const src = soundCtx.createBufferSource();
  src.buffer = soundBuffers[name];
  src.connect(soundCtx.destination);
  src.start();
  return src;
}

// ---- Suara notifikasi (bawaan meong, bisa diganti) ----
function getCustomSoundData() {
  try {
    return localStorage.getItem(CUSTOM_SOUND_KEY) || '';
  } catch {
    return '';
  }
}

function dataUrlToArrayBuffer(dataUrl) {
  if (!dataUrl || dataUrl.indexOf(',') < 0) return null;
  const comma = dataUrl.indexOf(',');
  const meta = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  const text = decodeURIComponent(payload);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes.buffer;
}

// Decode data URL kustom sekali saja; hasilnya dipakai ulang lewat AudioBuffer.
function ensureCustomNotificationSound() {
  const data = getCustomSoundData();
  if (!data) return false;
  if (soundBuffers['notification-custom'] && customSoundData === data) return true;
  if (customSoundDecoding === data) return true;
  customSoundData = data;
  customSoundDecoding = data;
  try {
    const buf = dataUrlToArrayBuffer(data);
    if (!buf) return false;
    decodeIntoBuffer('notification-custom', buf);
    // Kalau decode gagal, izinkan percobaan ulang pada notifikasi berikutnya.
    setTimeout(() => {
      if (!soundBuffers['notification-custom']) customSoundDecoding = '';
    }, 4000);
    return true;
  } catch (err) {
    customSoundDecoding = '';
    return false;
  }
}

// Dipanggil untuk setiap notifikasi (desktop, pengingat, pomodoro).
// Default meong; pilihan 'none' benar-benar senyap.
function playNotificationSound() {
  if (!appSettings.soundEnabled) return;
  let choice = String(appSettings.notificationSound || 'meow');
  if (!NOTIFICATION_SOUNDS.includes(choice)) choice = 'meow';
  if (choice === 'none') return;
  const now = Date.now();
  if (now - lastNotificationSoundAt < 180) return; // debounce notifikasi ganda
  lastNotificationSoundAt = now;

  const start = () => {
    if (!soundCtx) return;
    if (choice === 'custom') {
      if (ensureCustomNotificationSound() && playBuffer('notification-custom')) return;
      playBuffer('meow');
      return;
    }
    if (!playBuffer(choice)) playBuffer('meow');
  };
  resumeAudio().then(start).catch(() => {});
}

// 播放并登记到并发池：超过上限时掐掉最旧的（保留最新）。
function playTracked(name) {
  if (!soundCtx) return null;
  const src = playBuffer(name);
  if (!src) return null;
  activeSlapSources.push(src);
  while (activeSlapSources.length > MAX_SOUND_CONCURRENCY) {
    const old = activeSlapSources.shift();
    try { old.stop(); } catch (err) { /* 已停止则忽略 */ }
  }
  return src;
}

// 播放敲击音效：Web Audio 同步播放，连点多少次响多少次、永不丢失。
async function playSlap() {
  if (!soundCtx) return;
  // 先 await resumeAudio()：首次点击（AudioContext suspended）时等 resume
  // 完成再 start()，确保第一下也立即出声（避免被 suspended 状态丢弃）。
  await resumeAudio();
  const src = playTracked('slap');
  if (src) {
    src.onended = () => {
      const i = activeSlapSources.indexOf(src);
      if (i >= 0) activeSlapSources.splice(i, 1);
    };
  }
}

// 判定为拖动时立即掐断已播放的音效（按下瞬间已响，拖动开始就静音）。
function stopSlap() {
  for (const src of activeSlapSources) {
    try { src.stop(); } catch (err) { /* 已停止则忽略 */ }
  }
  activeSlapSources.length = 0;
}

// 播放鼠标点击音效：Web Audio 同步播放，跟手零延迟。
async function playMouseClick() {
  if (!soundCtx) return;
  // 先 await resumeAudio()：番茄钟/名字按钮第一下点击（AudioContext suspended）
  // 时等 resume 完成再 start()，确保第一下立即有声（避免被 suspended 丢弃）。
  await resumeAudio();
  playBuffer('mouse-click');
}

// 预加载+解码音频：页面加载时就调用（decodeAudioData 不依赖用户手势，
// suspended 状态也可解码）。完成后 soundBuffers 常驻 → **首次点击就出声**，
// 永不因「首次解码慢」而丢声（这正是之前偶发无音的根因）。
function initSoundSystem() {
  if (!soundCtx) return;
  loadSound('slap', './slap.mp3');
  loadSound('mouse-click', './mouse-click.mp3');
  // WebKitGTK tidak selalu punya dekoder AAC. OGG Vorbis tersedia di
  // WebKitGTK, WebView2, dan browser modern; m4a tetap dimuat sebagai
  // fallback untuk WebKit/macOS yang tidak mendukung Vorbis.
  loadSound('meow-alert', './meow-alert.ogg');
  loadSound('meow', './meow.ogg');
  loadSound('purring', './purring.ogg');
  loadSound('meow-alert', './meow-alert.m4a');
  loadSound('meow', './meow.m4a');
  loadSound('purring', './purring.m4a');
  // Suara kustom (jika pernah dipilih) ikut di-decode saat startup.
  if (appSettings.notificationSound === 'custom') ensureCustomNotificationSound();
}

// ---- 喝水动画（drink-sprite-sheet.png：原版 drinking 动画 36 帧序列帧）----
// 由 playwright 把 cat-idle-follow-v2.svg 的 drinking CSS 动画逐帧渲染成
// sprite sheet（9 列 × 4 行，FPS 12，3 秒 36 帧，单帧 257×180，白底已色键转透明）。
// 喝水提醒/打卡期间按 12fps 播放该序列，展示原版「俯身喝水 + 水碗 + 舌头舔水」。
const DRINK_COLS = 9;
const DRINK_ROWS = 4;
const DRINK_FRAME_COUNT = 36;
const DRINK_FPS = 12;
const DRINK_FRAME_MS = 1000 / DRINK_FPS;
let drinkFrameIndex = 0;   // 当前喝水帧 0~35
let drinkPhase = null;     // 'animating' 播放中 / null 停
function drawDrinkFrame() {
  if (!drinkSpriteSheet.complete || drinkFrameW === 0) return;
  const i = drinkFrameIndex % DRINK_FRAME_COUNT;
  const sx = (i % DRINK_COLS) * drinkFrameW;
  const sy = Math.floor(i / DRINK_COLS) * drinkFrameH;
  // 整帧清空后绘制：喝水动画期间 canvas 上只有喝水动画，没有原先小猫
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  hitboxDirty = true;
  // 按品种帧实际宽高等比缩放到 128×128 canvas 内（垂直居中）
  const dh = drinkFrameH * (canvas.width / drinkFrameW);
  const dy = Math.round((canvas.height - dh) / 2);
  ctx.drawImage(
    drinkSpriteSheet,
    sx, sy, drinkFrameW, drinkFrameH,
    0, dy, canvas.width, dh
  );
  // 红温后处理（猫身变红，眼睛保护区不染）
  applyHeatEffects();
}

// 喝水动画帧推进（drinkLoop 计时器）
function drinkTick() {
  if (drinkPhase !== 'animating') return;
  drinkFrameIndex += 1;
  drawDrinkFrame();
}

// 开始喝水动画：重置到第 0 帧，启动 12fps 帧推进。
// sprite sheet 未加载完成时回退到 existing 打字帧（保证不白屏）。
function startDrinkAnimation() {
  clearPoseCrossfade();
  drinkPhase = 'animating';
  drinkFrameIndex = 0;
  if (drinkSpriteSheet.complete && drinkSpriteSheet.naturalWidth > 0) {
    drawDrinkFrame();
  } else {
    // 图片尚在加载：先显示打字帧兜底，加载完成后立即切回喝水帧
    advanceOneFrame();
    drinkSpriteSheet.onload = () => {
      if (drinkPhase === 'animating') drawDrinkFrame();
    };
  }
}

// 停止喝水动画：停表 + 恢复（喝水和拉伸覆盖同时存在时保持另一覆盖帧）。
function stopDrinkAnimation() {
  drinkPhase = null;
  if (stretchPhase !== null) drawStretchFrame();
  else if (petState === 'typing') drawFrame(frameIndex);
  else drawIdleFrame();
}

// ---- 拉伸动画（stretch-sprite-sheet.png：原版 stretch 动画 36 帧序列帧）----
// 与喝水动画同架构：拉伸提醒期间小猫消失，12fps 播放 36 帧；播完**停在最后一帧**
// （不循环），保持到提醒窗口结束再由 stopStretchAnimation 恢复小猫。
const STRETCH_COLS = 9;
const STRETCH_ROWS = 4;
const STRETCH_FRAME_COUNT = 36;
const STRETCH_FPS = 12;
const STRETCH_FRAME_MS = 1000 / STRETCH_FPS;
let stretchFrameIndex = 0;   // 当前拉伸帧 0~35
let stretchPhase = null;     // 'animating' 播放中 / 'finished' 停在最后一帧 / null 停

function drawStretchFrame() {
  if (!stretchSpriteSheet.complete || stretchFrameW === 0) return;
  const i = stretchFrameIndex % STRETCH_FRAME_COUNT;
  const sx = (i % STRETCH_COLS) * stretchFrameW;
  const sy = Math.floor(i / STRETCH_COLS) * stretchFrameH;
  // 整帧清空后绘制：拉伸动画期间 canvas 上只有拉伸动画，没有原先小猫
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  hitboxDirty = true;
  // 按品种帧实际宽高等比缩放到 128×128 canvas 内（垂直居中）
  const dh = stretchFrameH * (canvas.width / stretchFrameW);
  const dy = Math.round((canvas.height - dh) / 2);
  ctx.drawImage(
    stretchSpriteSheet,
    sx, sy, stretchFrameW, stretchFrameH,
    0, dy, canvas.width, dh
  );
  // 红温后处理（猫身变红，眼睛保护区不染）
  applyHeatEffects();
}

// 拉伸动画帧推进（12fps 由 init 的 setInterval 驱动）：
// 无限循环播放（drawStretchFrame 内部 i = frameIndex % 36 自动回绕），
// 直到用户点击小猫才由 stopStretchAnimation 停止。
function stretchTick() {
  if (stretchPhase !== 'animating') return;
  stretchFrameIndex += 1;
  drawStretchFrame();
}

// 开始拉伸动画：重置到第 0 帧。sprite 未加载完成时回退打字体兜底。
function startStretchAnimation() {
  clearPoseCrossfade();
  stretchPhase = 'animating';
  stretchFrameIndex = 0;
  if (stretchSpriteSheet.complete && stretchSpriteSheet.naturalWidth > 0) {
    drawStretchFrame();
  } else {
    advanceOneFrame();
    stretchSpriteSheet.onload = () => {
      if (stretchPhase !== null) drawStretchFrame();
    };
  }
}

// 停止拉伸动画：恢复原有小猫（喝水覆盖仍存在则保持喝水帧）。
function stopStretchAnimation() {
  stretchPhase = null;
  if (drinkPhase !== null) drawDrinkFrame();
  else if (petState === 'typing') drawFrame(frameIndex);
  else drawIdleFrame();
}

// 用户点击猫 → 停止喝水/拉伸循环动画并退出 water-active 光晕状态。
// 喝水/拉伸提醒触发后一直循环播放，直到用户点击小猫本身才停止。
function stopOverlayAnimations() {
  document.body.classList.remove('water-active');
  if (drinkPhase !== null) stopDrinkAnimation();
  if (stretchPhase !== null) stopStretchAnimation();
}

// 喝水/拉伸任一覆盖动画播放中（含拉伸停在最后一帧）→ 其余绘制全部让路。
function isOverlayActive() {
  return drinkPhase !== null || stretchPhase !== null;
}

// 重绘当前覆盖动画帧（喝水优先于拉伸停止逻辑，这里拉伸优先显示前者播完）。
function redrawOverlay() {
  if (stretchPhase !== null) drawStretchFrame();
  else if (drinkPhase !== null) drawDrinkFrame();
}

// 首次用户交互（pointerdown）时把 AudioContext 从 suspended 切到 running。
// Selama masih suspended, setiap pemanggilan boleh mencoba resume lagi —
// penting untuk notifikasi yang datang sebelum interaksi pertama.
function resumeAudio() {
  if (!soundCtx) {
    audioWarmedUp = true;
    return Promise.resolve();
  }
  if (soundCtx.state === 'running') {
    audioWarmedUp = true;
    if (petState === 'sleep') startPurr();
    return Promise.resolve();
  }
  if (soundCtx.state !== 'suspended') {
    audioWarmedUp = true;
    return Promise.resolve();
  }
  return soundCtx.resume().then(() => {
    audioWarmedUp = true;
    // 首次交互预热完成：若猫正在睡 → 补循环呼噜
    if (petState === 'sleep') startPurr();
  }).catch(() => {});
}

// ---- Toast ----
// extraDown：为某些提示额外下移（如「番茄钟已取消」再下调 20px）。
function showToast(msg, extraDown) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('toast-extra-down', !!extraDown);
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.classList.remove('show');
    el.classList.remove('toast-extra-down');
  }, 2500);
}

frames.forEach((frame) => {
  frame.onload = () => {
    if (petState === 'typing') drawFrame(frameIndex);
  };
});
drawIdleFrame();

// ============================================================
// 点击穿透：canvas 非透明像素包围盒 → 上报 Rust 切换窗口穿透
// ============================================================
// 桌面宠物窗口是透明背景，若整个 128×128 canvas 都拦截鼠标会把四角透明区
// 也挡住下层应用。这里每 ~100ms 扫描 canvas 当前帧的非透明像素包围盒，
// 映射到窗口内逻辑坐标后 invoke set_pet_hitbox；Rust 光标轮询据此动态
// 切换 set_ignore_cursor_events：光标在猫上可交互、在透明区则穿透。
let lastReportedHitbox = '';

// ============================================================
// Bubble manager: notifikasi > lirik > quote
// ============================================================
const QUOTE_INTERVAL_MS = 15 * 60 * 1000; // ganti quote tiap 15 menit
const QUOTE_VISIBLE_MS = 60 * 1000;       // tampil 1 menit
let NOTIFICATION_VISIBLE_MS = 8 * 1000;
let NOTIFICATION_URGENT_MS = 12 * 1000;
const FALLBACK_QUOTES = [
  'Meong~ semangat hari ini ya!',
  'Jangan lupa minum air 💧',
  'Sudah duduk lama? Berdiri dan regangkan badan 🧘',
  'Dunia luas, kucing ingin menjelajah 🌍',
  'Fokus pada saat ini, lakukan hal yang membuatmu bersinar ✨',
  'Istirahat cukup, hidup kucing jadi bahagia 😸',
  'Waktu akan menghargai orang yang serius menjalani hidup 🕐',
  'Satu langkah kecil hari ini lebih baik daripada rencana besar besok 🌱',
  'Jangan lupa makan dan berkedip ya 👀',
  'Kamu sudah berusaha, itu sudah bagus 🐾',
];
let lastQuoteFetch = 0;

// Pemilik bubble saat ini: 'notification' | 'lyrics' | 'quote' | null.
// Notifikasi selalu menang; lirik menang atas quote.
let bubbleOwner = null;
let bubbleTimer = null;
let pendingLyric = '';
let lastLyricShown = '';
// Saat menu radial terbuka, bubble disembunyikan agar ikon tidak tertutup.
// Notifikasi yang datang disimpan dulu, lalu ditampilkan setelah menu tutup.
let radialMenuOpen = false;
let pendingRadialNotification = null;

const musicState = { playing: false, title: '', artist: '', position: 0, duration: 0 };
let lyricsData = null;      // { synced: [{ t, text }] } atau { plain: [baris] }
let lyricsKey = '';
let lyricsRequest = 0;
let lyricsController = null;

function getQuoteEl() {
  return document.getElementById('quote');
}

// ---- Bubble tumbuh ke atas ----
// Kucing dijangkar bottom:81px dan bubble dijangkar tepat di atas kepala
// kucing (lihat #quote di index.html), jadi jarak bubble–kucing selalu sama
// di semua skala. Jendela hanya perlu meninggi agar bagian atas bubble tidak
// terpotong; Rust mengubah tinggi sambil mempertahankan tepi bawah.
let currentPetWindowHeight = 305;
let bubbleShrinkTimer = null;
const BUBBLE_GAP_PX = 10;   // jarak bubble ke kepala kucing
const BUBBLE_TOP_PAD = 4;   // ruang aman di atas bubble

function requestPetHeight(height) {
  const target = Math.max(305, Math.min(620, Math.ceil(height)));
  if (Math.abs(target - currentPetWindowHeight) < 2) return;
  currentPetWindowHeight = target;
  invoke('resize_pet_window', { height: target });
}

function syncBubbleWindow(immediate) {
  clearTimeout(bubbleShrinkTimer);
  const run = () => {
    const el = getQuoteEl();
    if (!el || !el.classList.contains('show')) return;
    updateBubblePlacement();
    const petH = 128 * (Number(appSettings.scale) || 1) *
      (petState === 'sleep' ? SLEEP_BUBBLE_FACTOR : 1);
    // offsetHeight = tinggi teks sebenarnya; tidak terpengaruh posisi bubble
    // yang sedang menempel di atas kucing. Saat bubble di bawah, ruang yang
    // dibutuhkan dihitung dari tepi bawah jendela, bukan dari atas kucing.
    const below = petOffsetY > 60;
    const needed = below
      ? 81 + petOffsetY + BUBBLE_GAP_PX + el.offsetHeight + BUBBLE_TOP_PAD
      : 81 + petH + BUBBLE_GAP_PX + el.offsetHeight + BUBBLE_TOP_PAD + petOffsetY;
    requestPetHeight(needed);
  };
  if (immediate) requestAnimationFrame(run);
  else bubbleShrinkTimer = setTimeout(run, 40);
}

function scheduleBubbleShrink() {
  clearTimeout(bubbleShrinkTimer);
  bubbleShrinkTimer = setTimeout(() => {
    const el = getQuoteEl();
    if (!el || !el.classList.contains('show')) requestPetHeight(305);
  }, 320);
}

// HUD volume/kecerahan bergaya piksel: ikon 16x16 + persentase + bar
// segmen. Ditulis sebagai elemen DOM supaya ikon tetap tajam (bukan emoji).
function bubbleLevel(kind, percent, holdMs) {
  const el = getQuoteEl();
  if (!el || radialMenuOpen) return;
  const safeKind = kind === 'brightness' ? 'brightness' : 'volume';
  const safePercent = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  bubbleOwner = 'level';

  const hud = document.createElement('div');
  hud.className = 'level-hud ' + safeKind;

  const head = document.createElement('div');
  head.className = 'level-head';
  const icon = document.createElement('img');
  icon.className = 'level-icon';
  icon.src = './assets/level/' + safeKind + '.png';
  icon.alt = '';
  icon.draggable = false;
  const name = document.createElement('span');
  name.className = 'level-name';
  name.textContent = safeKind === 'volume' ? 'Volume' : 'Kecerahan';
  const pct = document.createElement('span');
  pct.className = 'level-pct';
  pct.textContent = safePercent + '%';
  head.append(icon, name, pct);

  const meter = document.createElement('div');
  meter.className = 'level-meter';
  const filled = Math.round(safePercent / 10);
  for (let i = 0; i < 10; i++) {
    const seg = document.createElement('span');
    if (i < filled) seg.className = 'on';
    meter.appendChild(seg);
  }

  hud.append(head, meter);
  const tail = document.createElement('div');
  tail.className = 'level-tail';
  el.textContent = '';
  el.append(hud, tail);
  el.classList.remove('bubble-notification', 'bubble-lyrics');
  el.classList.add('show', 'bubble-level');
  el.setAttribute('aria-label',
    (safeKind === 'volume' ? 'Volume ' : 'Kecerahan ') + safePercent + ' persen');
  updateBubblePlacement();
  syncBubbleWindow(true);
  clearTimeout(bubbleTimer);
  if (holdMs) {
    bubbleTimer = setTimeout(() => {
      if (bubbleOwner !== 'level') return;
      el.classList.remove('show');
      bubbleOwner = null;
      scheduleBubbleShrink();
      restoreBubble();
    }, holdMs);
  }
}

function bubbleText(text, owner, holdMs) {
  const el = getQuoteEl();
  if (!el || !text || radialMenuOpen) return;
  // Kucing tidur tidak boleh dibangunkan oleh kutipan; notifikasi/lirik tetap boleh.
  if (owner === 'quote' && petState === 'sleep') return;
  // Umpan balik volume/kecerahan paling atas agar perubahan langsung terlihat.
  if (bubbleOwner === 'level' && owner !== 'level') return;
  // Prioritas selain level: notifikasi > lirik > quote.
  if (owner !== 'level') {
    if (bubbleOwner === 'notification' && owner !== 'notification') return;
    if (bubbleOwner === 'lyrics' && owner === 'quote') return;
  }
  bubbleOwner = owner;
  el.textContent = text;
  el.classList.add('show');
  el.classList.toggle('bubble-notification', owner === 'notification');
  el.classList.toggle('bubble-lyrics', owner === 'lyrics');
  el.classList.toggle('bubble-level', owner === 'level');
  updateBubblePlacement();
  syncBubbleWindow(true);
  clearTimeout(bubbleTimer);
  if (holdMs) {
    bubbleTimer = setTimeout(() => {
      if (bubbleOwner !== owner) return;
      el.classList.remove('show');
      bubbleOwner = null;
      scheduleBubbleShrink();
      restoreBubble();
    }, holdMs);
  }
}

function hideBubble() {
  const el = getQuoteEl();
  if (el) el.classList.remove('show');
  clearTimeout(bubbleTimer);
  bubbleOwner = null;
  scheduleBubbleShrink();
}

function restoreBubble() {
  if (bubbleOwner) return;
  if (musicState.playing && pendingLyric) {
    bubbleText(pendingLyric, 'lyrics');
  }
}

// ---- Quote ----
function showQuote() {
  if (!appSettings.quotesEnabled) return;
  if (petState === 'sleep') return; // jangan tampilkan quote saat kucing tidur
  const now = Date.now();
  if (now - lastQuoteFetch < QUOTE_INTERVAL_MS) return;
  lastQuoteFetch = now;
  // Jangan ganggu notifikasi atau lirik yang sedang tampil.
  if (bubbleOwner === 'notification' || (musicState.playing && pendingLyric)) return;
  const text = FALLBACK_QUOTES[Math.floor(Math.random() * FALLBACK_QUOTES.length)];
  bubbleText(text, 'quote', QUOTE_VISIBLE_MS);
}

// ---- Notifikasi desktop ----
function notificationLabel(category, urgency) {
  const c = String(category || '').toLowerCase();
  if (c.includes('call')) return 'Panggilan';
  if (c.includes('im') || c.includes('message') || c.includes('chat')) return 'Pesan';
  if (c.includes('mail')) return 'Email';
  if (c.includes('music') || c.includes('media') || c.includes('player')) return 'Media';
  if (c.includes('transfer') || c.includes('download') || c.includes('upload')) return 'Transfer';
  if (c.includes('battery') || c.includes('power')) return 'Baterai';
  if (c.includes('network') || c.includes('wifi') || c.includes('connection')) return 'Jaringan';
  if (c.includes('update') || c.includes('system') || c.includes('device')) return 'Sistem';
  if (c.includes('tugas') || c.includes('task') || c.includes('selesai')) return 'Tugas';
  return Number(urgency) >= 2 ? 'Penting' : 'Notifikasi';
}

function handleDesktopNotification(event) {
  if (!appSettings.notificationsEnabled) return;
  const n = event && event.payload ? event.payload : event;
  if (!n) return;
  const app = String(n.app || '').trim();
  if (app.toLowerCase() === 'comnyang') return; // jangan tampilkan notifikasi sendiri
  const summary = String(n.summary || '').trim();
  const body = String(n.body || '').trim();
  if (!summary && !body) return;

  const type = notificationLabel(n.category, n.urgency);
  let text = `${app || 'Aplikasi'} · ${type}`;
  if (summary) text += `\n${summary}`;
  if (body) text += `\n${body}`;
  if (text.length > 240) text = text.slice(0, 237) + '…';

  const hold = Number(n.urgency) >= 2 ? NOTIFICATION_URGENT_MS : NOTIFICATION_VISIBLE_MS;
  if (radialMenuOpen) {
    // Menu radial sedang terbuka: simpan yang terbaru, tampilkan setelah tutup.
    pendingRadialNotification = { text, hold };
    return;
  }
  bubbleText(text, 'notification', hold);
  playNotificationSound();
}

// ---- Volume & kecerahan ----
// Rust mengirim event dari pactl (volume) dan org.kde.ScreenBrightness
// (kecerahan). Animasi singkat + persentase di bubble.
let levelAnimTimer = null;
let pendingSystemLevel = null;
let systemLevelTimer = null;

function animateLevel(kind, direction) {
  const cls = kind === 'brightness'
    ? (direction === 'down' ? 'level-b-down' : 'level-b-up')
    : (direction === 'down' ? 'level-v-down' : 'level-v-up');
  document.body.classList.remove('level-v-up', 'level-v-down', 'level-b-up', 'level-b-down');
  // Paksa reflow supaya animation restart saat tombol ditahan.
  void document.body.offsetWidth;
  document.body.classList.add(cls);
  clearTimeout(levelAnimTimer);
  levelAnimTimer = setTimeout(() => {
    document.body.classList.remove(cls);
  }, 520);
}

function handleSystemLevel(event) {
  if (!appSettings.systemLevelEnabled || radialMenuOpen) return;
  // Tauri mengirim objek event; sebagian jalur uji bisa mengirim payload
  // langsung. Terima keduanya supaya persentase tidak jatuh ke 0.
  const data = event && event.payload ? event.payload : event;
  const kind = data && data.kind === 'brightness' ? 'brightness' : 'volume';
  const raw = Number(data && data.percent);
  const percent = Math.max(0, Math.min(100, Math.round(Number.isFinite(raw) ? raw : 0)));
  const direction = data && data.direction === 'down' ? 'down' : 'up';
  // 60 ms: tombol volume yang ditahan mengirim beberapa event; cukup satu
  // pembaruan bubble/animasi supaya tidak berkedip.
  pendingSystemLevel = { kind, percent, direction };
  if (systemLevelTimer) return;
  systemLevelTimer = setTimeout(() => {
    systemLevelTimer = null;
    const next = pendingSystemLevel;
    pendingSystemLevel = null;
    if (!next) return;
    animateLevel(next.kind, next.direction);
    bubbleLevel(next.kind, next.percent, 1500);
  }, 60);
}

// ---- Lirik ----
function parseLrc(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (stamps.length === 0) continue;
    const line = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!line) continue;
    for (const m of stamps) {
      const min = parseInt(m[1], 10);
      const sec = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
      out.push({ t: min * 60 + sec + frac, text: line });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function normalizeLyricKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Judul YouTube sering membawa embel-embel "(Official Video)", "[MV]", dll.
// Buang bagian itu supaya LRCLIB bisa menemukan lagu aslinya.
function cleanLyricsTitle(title) {
  let t = String(title || '');
  t = t.replace(/[\(\[][^\)\]]*(?:official|lyric|audio|video|visualizer|performance|live|mv|m\/v)[^\)\]]*[\)\]]/gi, ' ');
  t = t.replace(/\b(?:official\s*(?:music\s*)?video|official\s*audio|lyric\s*video|visualizer|performance\s*video)\b/gi, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function fetchLyrics(rawTitle, rawArtist) {
  const requestId = ++lyricsRequest;
  if (lyricsController) lyricsController.abort();
  lyricsController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = lyricsController ? setTimeout(() => lyricsController.abort(), 8000) : null;

  let title = String(rawTitle || '').trim();
  let artist = String(rawArtist || '').trim();
  // "Artis - Judul" tanpa artist dari yt-dlp: pecah sendiri.
  if (!artist) {
    const dash = title.indexOf(' - ');
    if (dash > 0) {
      artist = title.slice(0, dash).trim();
      title = title.slice(dash + 3).trim();
    }
  }
  title = cleanLyricsTitle(title);
  const query = `${title} ${artist}`.trim();
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`;

  fetch(url, lyricsController ? { signal: lyricsController.signal } : {})
    .then((res) => (res.ok ? res.json() : null))
    .then((list) => {
      if (timer) clearTimeout(timer);
      if (requestId !== lyricsRequest || !Array.isArray(list) || list.length === 0) return;

      const wantTitle = normalizeLyricKey(title);
      const wantArtist = normalizeLyricKey(artist);
      let best = null;
      let bestScore = -1;
      for (const item of list) {
        if (!item) continue;
        const t = normalizeLyricKey(item.trackName);
        const a = normalizeLyricKey(item.artistName);
        let score = 0;
        if (t && wantTitle && (t.includes(wantTitle) || wantTitle.includes(t))) score += 4;
        if (a && wantArtist && (a.includes(wantArtist) || wantArtist.includes(a))) score += 2;
        if (typeof item.syncedLyrics === 'string' && item.syncedLyrics.trim()) score += 3;
        else if (typeof item.plainLyrics === 'string' && item.plainLyrics.trim()) score += 1;
        if (score > bestScore) { bestScore = score; best = item; }
      }
      if (!best) return;

      const synced = best.syncedLyrics ? parseLrc(best.syncedLyrics) : [];
      if (synced.length > 0) {
        lyricsData = { synced };
      } else if (typeof best.plainLyrics === 'string' && best.plainLyrics.trim()) {
        lyricsData = { plain: best.plainLyrics.split('\n').map((s) => s.trim()).filter(Boolean) };
      } else {
        lyricsData = null;
      }
      updateLyricLine(true);
    })
    .catch(() => {
      if (timer) clearTimeout(timer);
    });
}

function updateLyricLine(force) {
  if (!appSettings.lyricsEnabled) return;
  if (!musicState.playing) return;
  let line = '';

  if (lyricsData && lyricsData.synced) {
    const t = musicState.position;
    let lo = 0;
    let hi = lyricsData.synced.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lyricsData.synced[mid].t <= t + 0.15) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (idx >= 0) line = lyricsData.synced[idx].text;
  } else if (lyricsData && lyricsData.plain && lyricsData.plain.length > 0) {
    const dur = musicState.duration;
    const idx = dur > 0
      ? Math.min(lyricsData.plain.length - 1, Math.max(0, Math.floor((musicState.position / dur) * lyricsData.plain.length)))
      : 0;
    line = lyricsData.plain[idx];
  }

  if (!line) line = musicState.title ? `♪ ${musicState.title}` : '';
  if (!line) return;

  pendingLyric = line;
  if (bubbleOwner === 'notification') return; // tampil setelah notifikasi selesai
  if (force || line !== lastLyricShown) {
    lastLyricShown = line;
    bubbleText(line, 'lyrics');
  }
}

function handleMusicState(event) {
  const s = event && event.payload ? event.payload : event;
  if (!s) return;

  musicState.playing = !!s.playing;
  musicState.title = String(s.title || '').trim();
  musicState.artist = String(s.artist || '').trim();
  musicState.position = Number(s.position) || 0;
  musicState.duration = Number(s.duration) || 0;

  if (!appSettings.lyricsEnabled) {
    lyricsData = null;
    pendingLyric = '';
    lastLyricShown = '';
    if (bubbleOwner === 'lyrics') hideBubble();
    return;
  }

  const key = `${musicState.title}|${musicState.artist}`;
  if (musicState.playing && musicState.title && key !== lyricsKey) {
    lyricsKey = key;
    lyricsData = null;
    pendingLyric = '';
    lastLyricShown = '';
    fetchLyrics(musicState.title, musicState.artist);
  }

  if (!musicState.playing) {
    pendingLyric = '';
    lastLyricShown = '';
    if (bubbleOwner === 'lyrics') hideBubble();
    return;
  }

  updateLyricLine(false);
}

// 计算 canvas 当前非透明像素的包围盒（相对 canvas 内部坐标）。
// 喝水/拉伸动画帧同样适用（它们也是猫的像素）。
function computeCatPixelsBBox() {
  if (canvas.width === 0 || canvas.height === 0) return null;
  let imageData;
  try {
    imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch (err) {
    return null;
  }
  const data = imageData.data;
  let minX = canvas.width, minY = canvas.height, maxX = -1, maxY = -1;
  for (let y = 0; y < canvas.height; y++) {
    const row = y * canvas.width;
    for (let x = 0; x < canvas.width; x++) {
      // alpha > 8：忽略抗锯齿产生的极淡像素，避免包围盒外扩
      if (data[(row + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// 上报「屏幕逻辑坐标」命中矩形（Rust 侧 click-through 判定用）。
// Rust 光标轮询提供的光标坐标为屏幕逻辑像素（macOS CGEventGetLocation 直接是
// 逻辑坐标；Windows 已 ÷ scale_factor）。outerPosition() 返回物理像素，
// ÷ devicePixelRatio 即窗口左上角的屏幕逻辑坐标。
//
// 整窗都算可交互：之前只上报猫身像素包围盒，鼠标快速移入并点击时，
// Rust 的 33ms 轮询还没把 click-through 关掉，点击就会漏到桌面。
// 现在光标只要落在窗口内，窗口一定可点；窗口外的透明区仍然穿透。
function reportPetHitbox() {
  const T = window.__TAURI__;
  if (!(T && T.core && T.core.invoke)) return;
  const dpr = window.devicePixelRatio || 1;
  const win = T.window && T.window.getCurrentWindow ? T.window.getCurrentWindow() : null;
  if (!win || !win.outerPosition || !win.innerSize) return;

  Promise.all([win.outerPosition(), win.innerSize()])
    .then(([pos, sz]) => {
      const x = Math.round(pos.x / dpr);
      const y = Math.round(pos.y / dpr);
      const w = Math.round(sz.width / dpr);
      const h = Math.round(sz.height / dpr);
      const key = `F,${x},${y},${w},${h}`;
      if (key === lastReportedHitbox) return; // 避免无变化时反复 invoke
      lastReportedHitbox = key;
      T.core.invoke('set_pet_hitbox', { x, y, width: w, height: h }).catch(() => {});
    })
    .catch(() => {});
}

// ============================================================
// 小猫品种选择（中文弹窗）：右键菜单「更换小猫」→ 打开弹窗 → 点击品种
// ============================================================
const catDialog = document.getElementById('cat-dialog');
const catGrid = catDialog ? catDialog.querySelector('.cat-grid') : null;
const catCloseBtn = catDialog ? catDialog.querySelector('.cat-close') : null;

function buildCatGrid() {
  if (!catGrid) return;
  catGrid.innerHTML = '';
  for (const id of CAT_BREED_IDS) {
    const b = CAT_BREEDS[id];
    if (!b) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = b.name;
    btn.dataset.breed = id;
    btn.addEventListener('click', () => {
      setBreed(id);
      // 选中态高亮
      catGrid.querySelectorAll('button').forEach((el) => {
        el.classList.toggle('cat-selected', el.dataset.breed === id);
      });
      closeCatDialog();
      showToast(`Sudah berganti ke ${b.name} 🐱`);
    });
    catGrid.appendChild(btn);
  }
}

function refreshCatSelection() {
  if (!catGrid) return;
  catGrid.querySelectorAll('button').forEach((el) => {
    el.classList.toggle('cat-selected', el.dataset.breed === currentBreed);
  });
}

function openCatDialog() {
  if (!catDialog) return;
  buildCatGrid();
  refreshCatSelection();
  catDialog.classList.add('open');
  setFullInput(true);
}

function closeCatDialog() {
  if (!catDialog || !catDialog.classList.contains('open')) return;
  catDialog.classList.remove('open');
  setFullInput(false);
}

if (catDialog && catCloseBtn) {
  catCloseBtn.addEventListener('click', closeCatDialog);
  // 点弹窗外空白处关闭
  catDialog.addEventListener('click', (e) => {
    if (e.target === catDialog) closeCatDialog();
  });
}

// ============================================================
// 宠物名字（localStorage 持久化）
// ============================================================
const PET_NAME_KEY = 'pixelcat.pet.name';
const nameDialog = document.getElementById('name-dialog');
const nameInput = document.getElementById('name-input');
const nameOkBtn = document.getElementById('name-ok');
const nameCancelBtn = document.getElementById('name-cancel');

// ============================================================
// 通用设置弹窗（复用名字输入框的像素风格）
// ============================================================
// 「喝水提醒」「休息拉伸」点右键菜单时，先弹这个设置框让用户配置
// 间隔/毫升数（localStorage 持久化），确定后再播放动画 / 打开面板。
const settingsDialog = document.getElementById('settings-dialog');
const settingsLabel = document.getElementById('settings-label');
const settingsInput = document.getElementById('settings-input');
const settingsUnit = document.getElementById('settings-unit');
const settingsOk = document.getElementById('settings-ok');
const settingsCancel = document.getElementById('settings-cancel');
const STRETCH_INTERVAL_KEY = 'pixelcat.stretch.interval'; // 分钟
const WATER_INTERVAL_KEY = 'pixelcat.water.interval';       // 分钟
const WATER_ML_KEY = 'pixelcat.water.ml';                   // 每次 ml

// 当前设置弹窗模式：'water' | 'stretch'；确认后的回调。
let settingsMode = null;
let settingsOnOk = null;

function openSettingsDialog(mode, onOk) {
  if (!settingsDialog) return;
  settingsMode = mode;
  settingsOnOk = onOk;
  // macOS NSPanel 默认非激活（nonactivating）：右键菜单触发本弹窗后，
  // 面板可能已失活 → 输入框点得进去但键盘焦点进不了 WebView。
  // 这里强制让面板重新成为 key window，保证「间隔/毫升数」可正常输入。
  invoke('make_panel_key', {});
  const row2 = document.getElementById('settings-row2');
  const input2 = document.getElementById('settings-input2');
  if (mode === 'water') {
    // 喝水：两行 —— 每次喝水量(ml) + 提醒间隔(分钟)
    settingsLabel.textContent = 'Jumlah minum';
    settingsUnit.textContent = 'ml';
    settingsInput.value = loadNum(WATER_ML_KEY, WATER_DRINK_ML);
    if (row2) row2.style.display = 'flex';
    if (input2) input2.value = loadNum(WATER_INTERVAL_KEY, WATER_REMINDER_INTERVAL / 60000);
  } else {
    // 拉伸/其他：单行 —— 提醒间隔(分钟)
    settingsLabel.textContent = 'Interval pengingat';
    settingsUnit.textContent = 'menit';
    settingsInput.value = loadNum(mode === 'stretch' ? STRETCH_INTERVAL_KEY : WATER_INTERVAL_KEY,
      mode === 'stretch' ? STRETCH_INTERVAL / 60000 : WATER_REMINDER_INTERVAL / 60000);
    if (row2) row2.style.display = 'none';
  }
  settingsDialog.classList.add('open');
  settingsInput.focus();
  settingsInput.select();
  // 打开设置框时整窗可交互（穿透需关闭）
  setFullInput(true);
  reportPetHitbox();
}

function closeSettingsDialog() {
  if (!settingsDialog || !settingsDialog.classList.contains('open')) return;
  settingsDialog.classList.remove('open');
  settingsMode = null;
  settingsOnOk = null;
  setFullInput(false);
}

function loadNum(key, fallback) {
  try {
    const v = parseInt(localStorage.getItem(key) || '', 10);
    if (!isNaN(v) && v > 0) return v;
  } catch { /* 忽略 */ }
  return fallback;
}

function saveNum(key, v) {
  try { localStorage.setItem(key, String(v)); } catch { /* 忽略 */ }
}

// Terapkan pengaturan dari panel ke seluruh mesin main.js. Dipanggil saat
// startup (get_settings) dan setiap panel menyimpan (settings-changed).
let lastAppliedScale = null;
function applySettings(s, opts) {
  if (!s) return;
  appSettings = { ...appSettings, ...s };

  const scale = Math.max(0.5, Math.min(1.5, Number(appSettings.scale) || 1));
  const scaleChanged = lastAppliedScale !== null && lastAppliedScale !== scale;
  lastAppliedScale = scale;
  appSettings.scale = scale;
  document.documentElement.style.setProperty('--pet-scale', String(scale));
  document.documentElement.style.setProperty('--pet-size', (128 * scale).toFixed(1) + 'px');
  // Ujung ekor bubble menunjuk ke tengah kepala kucing. Posisi kepala
  // berbeda saat berdiri dan meringkuk, jadi ikuti pose yang aktif.
  updateBubblePlacement();
  // Hanya saat skala berubah: batas offset ikut berubah, jadi Rust perlu
  // menjepit ulang. Jangan panggil saat startup/settings lain, karena event
  // yang telat bisa menimpa posisi hasil drag dengan offset lama.
  if (scaleChanged) {
    invoke('set_pet_offset', { x: petOffsetX, y: petOffsetY });
  }

  const angerSec = Number(appSettings.angerDelaySec);
  ANGER_DELAY_MS = (Number.isFinite(angerSec) ? Math.max(0, Math.min(10, angerSec)) : 1.5) * 1000;

  // Identitas kucing dari panel pengaturan. persist=false agar tidak
  // memanggil save_settings lagi (menghindari loop settings-changed).
  // Breed kosong = versi lama belum punya pilihan ras di settings.json →
  // pertahankan ras dari localStorage. Nama kosong juga dipertahankan saat
  // startup; hanya panel yang boleh mengosongkannya (fromPanel).
  const breed = String(appSettings.catBreed || '');
  if (breed && CAT_BREEDS[breed]) {
    if (breed !== currentBreed) setBreed(breed, false);
  } else {
    appSettings.catBreed = currentBreed;
  }
  const catName = String(appSettings.catName || '').trim().slice(0, 20);
  if (catName) {
    if (catName !== getPetName()) setPetName(catName, false);
  } else if (opts && opts.fromPanel) {
    if (getPetName()) setPetName('', false);
  } else {
    appSettings.catName = getPetName();
  }

  NOTIFICATION_VISIBLE_MS = Math.max(3, Number(appSettings.notificationSec) || 8) * 1000;
  NOTIFICATION_URGENT_MS = Math.max(3, Number(appSettings.urgentSec) || 12) * 1000;
  WATER_REMINDER_INTERVAL = Math.max(1, Number(appSettings.waterIntervalMin) || 45) * 60000;
  WATER_DRINK_ML = Math.max(50, Number(appSettings.waterAmountMl) || 200);
  WATER_DAILY_GOAL_ML = Math.max(250, Number(appSettings.waterGoalMl) || 2000);
  WATER_ACTIVE_START_HOUR = Math.max(0, Math.min(23, Number(appSettings.waterStartHour) || 0));
  WATER_ACTIVE_END_HOUR = Math.max(1, Math.min(24, Number(appSettings.waterEndHour) || 24));
  if (WATER_ACTIVE_END_HOUR <= WATER_ACTIVE_START_HOUR) {
    WATER_ACTIVE_END_HOUR = Math.min(24, WATER_ACTIVE_START_HOUR + 1);
  }
  STRETCH_INTERVAL = Math.max(5, Number(appSettings.stretchIntervalMin) || 60) * 60000;

  // Dialog lama (klik kanan) masih memakai localStorage; samakan nilainya
  // supaya tidak menampilkan angka lama.
  saveNum(WATER_INTERVAL_KEY, appSettings.waterIntervalMin);
  saveNum(WATER_ML_KEY, appSettings.waterAmountMl);
  saveNum(STRETCH_INTERVAL_KEY, appSettings.stretchIntervalMin);

  // Panel grafik air (water-log.html) adalah webview terpisah dan tidak bisa
  // memanggil invoke('get_settings'); ia membaca salinan ini dari localStorage.
  try {
    localStorage.setItem('pixelcat.settings', JSON.stringify({
      scale,
      waterGoalMl: WATER_DAILY_GOAL_ML,
      waterAmountMl: WATER_DRINK_ML,
      waterStartHour: WATER_ACTIVE_START_HOUR,
      waterEndHour: WATER_ACTIVE_END_HOUR,
    }));
  } catch {}

  if (!appSettings.soundEnabled) stopPurr();
  const soundChoice = String(appSettings.notificationSound || 'meow');
  appSettings.notificationSound = NOTIFICATION_SOUNDS.includes(soundChoice) ? soundChoice : 'meow';
  if (appSettings.notificationSound === 'custom') ensureCustomNotificationSound();
  if (!appSettings.lyricsEnabled && bubbleOwner === 'lyrics') hideBubble();
  if (!appSettings.quotesEnabled && bubbleOwner === 'quote') hideBubble();
  if (!appSettings.systemLevelEnabled && bubbleOwner === 'level') hideBubble();

  if (opts && opts.reschedule) {
    scheduleWaterReminder();
    startStretchReminder();
  }
  if (opts && opts.redraw && petState !== 'typing' && !isOverlayActive()) {
    drawIdleFrame();
  }
  // Bubble yang sedang tampil mungkin butuh tinggi baru setelah skala berubah.
  if (bubbleOwner) syncBubbleWindow(true);
}

function confirmSettings() {
  const v = parseInt(settingsInput.value, 10);
  if (isNaN(v) || v <= 0) {
    showToast('Masukkan angka yang valid');
    return;
  }
  let v2 = null;
  if (settingsMode === 'water') {
    saveNum(WATER_ML_KEY, v);
    const input2 = document.getElementById('settings-input2');
    if (input2) {
      v2 = parseInt(input2.value, 10);
      if (!isNaN(v2) && v2 > 0) saveNum(WATER_INTERVAL_KEY, v2);
      else v2 = null;
    }
  } else if (settingsMode === 'stretch') {
    saveNum(STRETCH_INTERVAL_KEY, v);
  } else {
    saveNum(WATER_INTERVAL_KEY, v);
  }
  const cb = settingsOnOk;
  closeSettingsDialog();
  reportPetHitbox();
  if (cb) cb(v, v2);
}

if (settingsDialog && settingsOk && settingsCancel) {
  // OK/× 按钮：按下瞬间播放点击音效（pointerdown 提前，跟手同步）——与
  // 名字输入框交互一致，保证设置框确认时有反馈音。
  settingsOk.addEventListener('pointerdown', () => playMouseClick());
  settingsCancel.addEventListener('pointerdown', () => playMouseClick());
  settingsOk.addEventListener('click', confirmSettings);
  settingsCancel.addEventListener('click', closeSettingsDialog);
  settingsInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmSettings();
    if (e.key === 'Escape') closeSettingsDialog();
  });
}

function getPetName() {
  try {
    return localStorage.getItem(PET_NAME_KEY) || '';
  } catch {
    return '';
  }
}

function setPetName(name, persist = true) {
  const trimmed = (name || '').trim().slice(0, 20);
  appSettings.catName = trimmed;
  try {
    if (trimmed) localStorage.setItem(PET_NAME_KEY, trimmed);
    else localStorage.removeItem(PET_NAME_KEY);
  } catch {
    // localStorage 不可用时仅内存生效
  }
  if (persist) {
    invoke('save_settings', { settings: { ...appSettings, catName: trimmed } }).catch(() => {});
  }
  return trimmed;
}

// 打开名字弹窗：窗口固定 300×340 永不移动，输入框直接在猫正下方显示。
function openNameDialog() {
  if (!nameDialog || !nameInput) return;
  // 同样让面板重新成为 key window（保证名字输入框可聚焦打字）
  invoke('make_panel_key', {});
  nameInput.value = getPetName();
  nameDialog.classList.add('open');
  nameInput.focus();
  nameInput.select();
  setFullInput(true);
}

// 关闭名字弹窗：直接隐藏（窗口从不移动）。
function closeNameDialog() {
  if (!nameDialog || !nameDialog.classList.contains('open')) return;
  nameDialog.classList.remove('open');
  setFullInput(false);
}

function confirmName() {
  const name = nameInput.value;
  if (!name.trim()) {
    showToast('Nama tidak boleh kosong');
    return;
  }
  setPetName(name);
  closeNameDialog();
  showToast(`Baik, mulai sekarang kamu ${name.trim()} 🐱`);
}

if (nameDialog && nameOkBtn && nameCancelBtn) {
  // OK/× 按钮：按下瞬间播放点击音效（pointerdown 提前，跟手同步）
  nameOkBtn.addEventListener('pointerdown', () => playMouseClick());
  nameCancelBtn.addEventListener('pointerdown', () => playMouseClick());
  nameOkBtn.addEventListener('click', confirmName);
  nameCancelBtn.addEventListener('click', closeNameDialog);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmName();
    if (e.key === 'Escape') closeNameDialog();
  });
  nameDialog.addEventListener('click', (e) => {
    if (e.target === nameDialog) closeNameDialog();
  });
}

// ============================================================
// 喝水提醒（轻量版：智能调度 + 点击打卡 + 进度水色 + 目标庆祝）
// ============================================================
// localStorage 持久化的当日饮水状态：
//   { date: 'YYYY-MM-DD', drunkML: 800, lastDrinkAt: 1712345678901, celebrated: false }
// 日期变更自动重置（每日目标重新从 0 开始），无需手动清零。
function invoke(command, args) {
  const T = window.__TAURI__;
  if (T && T.core && T.core.invoke) {
    return T.core.invoke(command, args).catch(() => {});
  }
  return Promise.resolve();
}

// 当前日期字符串（本地时区 'YYYY-MM-DD'，跨日判断用）。
function todayStr() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// 从 localStorage 载入今日饮水状态；换天/数据损坏时自动重置。
// 返回 { needRedraw }：跨日重置后需要重绘（清掉昨天的水色痕迹）。
function loadWaterState() {
  let needRedraw = false;
  try {
    const raw = localStorage.getItem(WATER_STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.date === todayStr() && typeof parsed.drunkML === 'number') {
        waterState = {
          date: parsed.date,
          drunkML: Math.max(0, Math.min(parsed.drunkML, 99999)),
          lastDrinkAt: typeof parsed.lastDrinkAt === 'number' ? parsed.lastDrinkAt : 0,
          celebrated: !!parsed.celebrated,
          log: Array.isArray(parsed.log) ? parsed.log : [],
        };
        return needRedraw;
      }
    }
  } catch {
    // localStorage 不可用 → 保持默认空状态
  }
  waterState = { date: todayStr(), drunkML: 0, lastDrinkAt: 0, celebrated: false, log: [] };
  needRedraw = true;
  try {
    localStorage.setItem(WATER_STATE_KEY, JSON.stringify(waterState));
  } catch {
    // 写失败仅内存生效
  }
  return needRedraw;
}

function saveWaterState() {
  try {
    localStorage.setItem(WATER_STATE_KEY, JSON.stringify(waterState));
  } catch {
    // localStorage 不可用时仅内存生效
  }
}

// 今日饮水进度 0~1（按 WATER_DAILY_GOAL_ML 计算；超额 clamp 到 1）。
// 只读内存值；跨日时由 date 检查触发重置（避免每 100ms 反复读 localStorage）。
function getWaterProgress() {
  if (waterState.date !== todayStr()) loadWaterState();
  return Math.min(1, waterState.drunkML / WATER_DAILY_GOAL_ML);
}

// ---- 喝水记录图表面板（独立 NSPanel，参考 water_log_pixel.html）----
// 每次打卡把时间点记入 waterState.log；点击「喝水提醒」时调用 Rust 命令
// show_water_log 打开独立的 520×360 喝水记录面板（不挤占小猫主窗口）。
// 面板由 src-tauri/src/lib.rs 的 PanelBuilder 创建，页面为 water-log.html。
function openWaterLogPanel() {
  invoke('show_water_log', {});
}

function closeWaterLogPanel() {
  invoke('hide_water_log', {});
}

// 距上次喝水已过多少分钟；从未喝过 → -1（表示「今天还没开始喝」，应提醒）。
function minutesSinceLastDrink() {
  if (!waterState.lastDrinkAt) return -1;
  return (Date.now() - waterState.lastDrinkAt) / 60000;
}

// 是否已「太久没喝」需加强提醒（距上次喝水 > 90 分钟；从未喝过不算加强，只算首次）。
function isWaterUrgent() {
  const mins = minutesSinceLastDrink();
  return mins >= 0 && mins >= WATER_URGENT_MS / 60000;
}

// 当前处于活跃提醒时段（08:00~23:00）才会自动提醒。
function isWaterActiveHours() {
  const h = new Date().getHours();
  return h >= WATER_ACTIVE_START_HOUR && h < WATER_ACTIVE_END_HOUR;
}

// 是否应自动提醒：活跃时段 + 当日未达标 + 从未喝过（-1）或距上次喝水超冷却期。
function shouldWaterRemind() {
  if (!isWaterActiveHours()) return false;
  if (getWaterProgress() >= 1) return false; // 今日目标已达 → 不再打扰
  const mins = minutesSinceLastDrink();
  return mins < 0 || mins * 60000 >= WATER_COOLDOWN_MS;
}

// 展示喝水提醒：气泡 + 猫抖一下 + 点击猫 = 喝水打卡。
// 加强模式（距上次喝水 > 90 分钟）用更醒目的文案。
// 喝水动画循环播放到用户点击猫才停止（不再 8 秒自动停）。
function showWaterReminder(urgent) {
  document.body.classList.add('water-active');
  // 注意：播放喝水动画时不弹图表面板（图表面板仅由右键菜单「喝水提醒」主动打开）
  const name = getPetName();
  const who = name ? name : '';
  const base = who ? `${who}, waktunya minum. Ambil segelas air, yuk!` : 'Waktunya minum. Ambil segelas air, yuk!';
  const urgentMsg = who ? `${who}, sudah lama tidak minum! Klik aku untuk minum.` : 'Sudah lama tidak minum! Klik aku untuk minum.';
  showToast(urgent ? urgentMsg : base);
  startDrinkAnimation();
  // Suara notifikasi mengikuti pilihan pengguna (bawaan: meong).
  playNotificationSound();
  // 注意：不再设置 waterReminderRestoreTimer —— 喝水动画一直循环，
  // 直到用户点击小猫本身才停止（stopOverlayAnimations）。
}

// 读取外部触发的提醒强度：距上次喝水 > 90 分钟 → 加强文案。
function externalWaterRemind() {
  showWaterReminder(isWaterUrgent());
}

// 时间调度：在活跃时段内按固定间隔检查。每小时补偿一次跨日/
// 非活跃时间引起的「是否该提醒」，因此无需每天 00:00 的定时器。
function scheduleWaterReminder() {
  if (waterReminderTimer) clearInterval(waterReminderTimer);
  waterReminderTimer = setInterval(() => {
    if (shouldWaterRemind()) showWaterReminder(isWaterUrgent());
  }, WATER_REMINDER_INTERVAL);
}

// ---- 喝水打卡：点击猫 = 喝 200ml ----
// 提醒气泡显示期间点击猫 → 喝水打卡（喝水光晕 8 秒窗口内连点可连续喝多杯）。
function shouldDrinkOnClick() {
  return document.body.classList.contains('water-active') &&
    getWaterProgress() < 1; // 今日未达标；主动点击喝水不受时段限制
}

// 打卡喝水：喝 ml → 记录进图表面板 + 播放循环动画；达成目标 → 庆祝气泡。
// force=true 表示「主动点击」（右键提醒后点猫/手动，不受 08-23 时段限制）。
// 返回 true 表示「这是一次喝水点击」（不应再播放 slap 敲击音）。
function handleWaterDrink(force) {
  if (isWaterActiveHours() || force) {
    loadWaterState();
    if (waterState.drunkML < WATER_DAILY_GOAL_ML) {
      waterState.drunkML = Math.min(WATER_DAILY_GOAL_ML, waterState.drunkML + WATER_DRINK_ML);
      waterState.lastDrinkAt = Date.now();
      // 记录本次喝水时间点（图表面板横轴用它画阶梯累计）
      if (!waterState.log) waterState.log = [];
      waterState.log.push({ t: Date.now(), ml: WATER_DRINK_ML });
      const completed = waterState.drunkML >= WATER_DAILY_GOAL_ML;
      if (completed) {
        waterState.celebrated = true;
        saveWaterState();
        showToast('🎉 Target minum hari ini tercapai!');
        playNotificationSound();
      } else {
        saveWaterState();
        showToast(`💧 Glug! Sudah minum ${WATER_DRINK_ML}ml`);
      }
      // 打卡完成：记录已写入图表面板，停止喝水覆盖动画并移除光晕，
      // 恢复待机状态（喝水/拉伸点击一次即停止，不再继续循环）。
      document.body.classList.remove('water-active');
      stopDrinkAnimation();
      return true;
    }
  }
  return false;
}

// ============================================================
// 休息拉伸提醒
// ============================================================
let stretchTimer = null;
let stretchRestoreTimer = null;

function showStretchReminder() {
  const name = getPetName();
  showToast(name ? `${name}, berdiri dan regangkan badan! Terlalu lama duduk membuat lelah` : '🧘 Berdiri dan regangkan badan! Terlalu lama duduk membuat lelah');
  startStretchAnimation();
  // Suara notifikasi mengikuti pilihan pengguna (bawaan: meong).
  playNotificationSound();
  // 注意：不再设置 stretchRestoreTimer —— 拉伸动画一直循环，
  // 直到用户点击小猫本身才停止（stopOverlayAnimations）。
}

function startStretchReminder() {
  if (stretchTimer) clearInterval(stretchTimer);
  stretchTimer = setInterval(showStretchReminder, STRETCH_INTERVAL);
}

// ============================================================
// 番茄钟
// ============================================================
const POMODORO_WORK = 25 * 60;
const POMODORO_BREAK = 5 * 60;
const POMODORO_COUNT_KEY = 'pixelcat.pomodoro.total';

let pomodoroState = 'idle';   // idle | work | break | paused
let pomodoroPausedFrom = 'work';
let pomodoroRemaining = POMODORO_WORK;
let pomodoroTimer = null;
let pomodoroTotalWork = loadPomodoroCount();

const display = document.getElementById('pomodoro-display');
const pomodoroPauseBtn = document.getElementById('pomodoro-pause-btn');
const pomodoroCancelBtn = document.getElementById('pomodoro-cancel-btn');

function loadPomodoroCount() {
  try {
    return parseInt(localStorage.getItem(POMODORO_COUNT_KEY) || '0', 10) || 0;
  } catch {
    return 0;
  }
}

function savePomodoroCount() {
  try {
    localStorage.setItem(POMODORO_COUNT_KEY, String(pomodoroTotalWork));
  } catch {
    // localStorage 不可用时仅内存生效
  }
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function updateDisplay() {
  display.textContent = formatTime(pomodoroRemaining);
  document.body.classList.toggle('pomodoro-active', pomodoroState !== 'idle');
  document.body.classList.toggle('pomodoro-paused', pomodoroState === 'paused');
  // 暂停/继续按钮图标随状态切换
  if (pomodoroPauseBtn) {
    pomodoroPauseBtn.textContent = pomodoroState === 'paused' ? '▶' : '⏸';
  }
}

function tick() {
  if (pomodoroState !== 'work' && pomodoroState !== 'break') return;
  pomodoroRemaining--;
  updateDisplay();

  if (pomodoroRemaining <= 0) {
    if (pomodoroState === 'work') {
      pomodoroTotalWork++;
      savePomodoroCount();
      recordFocusStat(POMODORO_WORK / 60);
      showToast(`Pomodoro selesai! Istirahat 5 menit`);
      playNotificationSound();
      advanceOneFrame();
      pomodoroState = 'break';
      pomodoroRemaining = POMODORO_BREAK;
      updateDisplay();
    } else {
      showToast('☕ Istirahat selesai!');
      playNotificationSound();
      advanceOneFrame();
      pomodoroState = 'idle';
      pomodoroRemaining = POMODORO_WORK;
      updateDisplay();
      setPanelExpanded(false);
      clearInterval(pomodoroTimer);
      pomodoroTimer = null;
    }
  }
}

function startPomodoro() {
  if (pomodoroState === 'idle' || pomodoroState === 'paused') {
    if (pomodoroState === 'idle') {
      pomodoroRemaining = POMODORO_WORK;
      pomodoroState = 'work';
      showToast(`Pomodoro dimulai: fokus 25 menit`);
    } else {
      pomodoroState = pomodoroPausedFrom;
      showToast(pomodoroState === 'work' ? 'Lanjut fokus' : 'Lanjut istirahat');
    }
    setPanelExpanded(true);
    updateDisplay();
    if (pomodoroTimer) clearInterval(pomodoroTimer);
    pomodoroTimer = setInterval(tick, 1000);
  }
}

function pausePomodoro() {
  if (pomodoroState === 'work' || pomodoroState === 'break') {
    pomodoroPausedFrom = pomodoroState;
    pomodoroState = 'paused';
    showToast('Pomodoro dijeda');
    updateDisplay();
  }
}

function cancelPomodoro() {
  clearInterval(pomodoroTimer);
  pomodoroTimer = null;
  pomodoroState = 'idle';
  pomodoroPausedFrom = 'work';
  pomodoroRemaining = POMODORO_WORK;
  updateDisplay();
  setPanelExpanded(false);
  showToast('Pomodoro dibatalkan', true);
}

function togglePomodoro() {
  if (pomodoroState === 'work' || pomodoroState === 'break') {
    pausePomodoro();
    return;
  }
  startPomodoro();
}

// Area input jendela kucing: "cat" hanya badan kucing (sisa jendela tembus),
// "full" seluruh jendela (dialog/pomodoro butuh tombol di luar badan kucing).
// Counter dipakai supaya dialog yang dibuka saat pomodoro aktif tidak
// mengembalikan mode ke "cat" terlalu cepat.
let fullInputDepth = 0;
let panelExpandedState = false;

function setFullInput(on) {
  const before = fullInputDepth;
  fullInputDepth = Math.max(0, fullInputDepth + (on ? 1 : -1));
  if (before === 0 && fullInputDepth > 0) {
    invoke('set_pet_input_mode', { mode: 'full' });
  } else if (before > 0 && fullInputDepth === 0) {
    invoke('set_pet_input_mode', { mode: 'cat' });
  }
}

function setPanelExpanded(expanded) {
  if (panelExpandedState !== expanded) {
    panelExpandedState = expanded;
    setFullInput(expanded);
  }
  invoke('set_panel_expanded', { expanded });
}

// 暂停/继续按钮：按下瞬间播放点击音效（pointerdown 比 click 提前，跟手同步）
if (pomodoroPauseBtn) {
  pomodoroPauseBtn.addEventListener('pointerdown', () => playMouseClick());
  pomodoroPauseBtn.addEventListener('click', () => {
    if (pomodoroState === 'paused') startPomodoro();
    else pausePomodoro();
  });
}

// 取消按钮
if (pomodoroCancelBtn) {
  pomodoroCancelBtn.addEventListener('pointerdown', () => playMouseClick());
  pomodoroCancelBtn.addEventListener('click', cancelPomodoro);
}

// ============================================================
// Tauri API 初始化
// ============================================================
function init() {
  const T = window.__TAURI__;
  const win = T && T.window ? T.window.getCurrentWindow() : null;

  // 首次用户点击（任意位置）把 AudioContext 切到 running（解码已在 initSoundSystem 完成）
  document.addEventListener('pointerdown', resumeAudio, { once: true });

  // 全局键盘由 Rust/keytap 发送；本地 keydown 作为权限未开启时的兜底。
  if (T && T.event && T.event.listen) {
    T.event.listen('typing', () => handleTyping());
    T.event.listen('cursor-position', (event) => handleCursorPosition(event));
  }
  document.addEventListener('keydown', () => handleTyping());

  // Menu radial: ikon mengelilingi kucing, teks hanya saat hover.
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    hideBubble();
    if (T && T.core && T.core.invoke) {
      T.core.invoke('show_radial_menu').catch(() => {});
    }
  });

  // Toast 监听
  if (T && T.event && T.event.listen) {
    T.event.listen('show-toast', (event) => showToast(event.payload));
    // 「喝水提醒」菜单点击：先弹设置框（每次ml + 提醒间隔分钟），确定后：
    //   保存新设置 + 播放喝水动画（water-active 亮起），**不记录**。
    //   记录喝水 = 用户随后**点击小猫**才发生（shouldDrinkOnClick → handleWaterDrink）。
    T.event.listen('water-reminder-now', () => {
      openSettingsDialog('water', (ml, intervalMin) => {
        if (!intervalMin) intervalMin = loadNum(WATER_INTERVAL_KEY, WATER_REMINDER_INTERVAL / 60000);
        WATER_REMINDER_INTERVAL = Math.max(1, intervalMin) * 60000;
        scheduleWaterReminder();
        WATER_DRINK_ML = Math.max(1, ml);
        showWaterReminder(isWaterUrgent());
        openWaterLogPanel();
      });
    });
    // 「休息拉伸」菜单点击：先弹设置框（提醒间隔分钟），确定后再播放拉伸动画。
    T.event.listen('stretch-reminder-now', () => {
      openSettingsDialog('stretch', (intervalMin) => {
        STRETCH_INTERVAL = Math.max(1, intervalMin) * 60000;
        startStretchReminder();
        showStretchReminder();
      });
    });
    T.event.listen('open-pomodoro', () => {
      startPomodoro();
    });
    T.event.listen('open-name-dialog', () => {
      // 点「告诉我名字」菜单项：直接打开名字输入框（无需音效）
      openNameDialog();
    });
    // 点「更换小猫」菜单项：打开中文品种选择弹窗
    T.event.listen('open-cat-dialog', () => {
      openCatDialog();
    });
    // 点「音乐」菜单项 → 猫戴上耳机（Rust show_player 会 emit player-open）
    T.event.listen('player-open', () => {
      musicActive = true;
      if (petState !== 'typing') drawIdleFrame();
    });
    // 关闭播放器（✕）→ 恢复 idle 无耳机（Rust close_player 会 emit player-exit）
    T.event.listen('player-exit', () => {
      musicActive = false;
      musicState.playing = false;
      pendingLyric = '';
      if (bubbleOwner === 'lyrics') hideBubble();
      if (petState !== 'typing') drawIdleFrame();
    });

    // Notifikasi desktop (busctl monitor) dan status musik (player.html).
    T.event.listen('desktop-notification', handleDesktopNotification);
    // Volume (pactl) dan kecerahan (KDE ScreenBrightness).
    T.event.listen('system-level-changed', handleSystemLevel);
    // Menu radial akan terbuka: sembunyikan bubble agar tidak tertutup ikon.
    T.event.listen('radial-prepare', () => {
      radialMenuOpen = true;
      hideBubble();
    });
    T.event.listen('radial-closed', () => {
      radialMenuOpen = false;
      if (!pendingRadialNotification) return;
      const pending = pendingRadialNotification;
      pendingRadialNotification = null;
      setTimeout(() => {
        bubbleText(pending.text, 'notification', pending.hold);
        playNotificationSound();
      }, 280);
    });
    // Offset kucing dari Rust (drag, perubahan skala, reset posisi).
    T.event.listen('pet-offset', (event) => {
      const p = event.payload || {};
      applyPetOffset(p.x, p.y);
    });
    // Sinkronkan sekali saat startup: event bisa terlewat jika jendela
    // dipindah sebelum WebView selesai memuat.
    invoke('get_pet_offset').then((p) => {
      if (p && typeof p.x === 'number') applyPetOffset(p.x, p.y);
    });
    T.event.listen('music-state', handleMusicState);

    // Pengaturan dari panel KuroCat: muat sekali, lalu terapkan setiap
    // panel menyimpan (event settings-changed dari Rust).
    T.event.listen('settings-changed', (event) => {
      applySettings(event.payload, { reschedule: true, redraw: true, fromPanel: true });
    });
    if (T.core && T.core.invoke) {
      T.core.invoke('get_settings')
        .then((s) => applySettings(s, { reschedule: true, redraw: true }))
        .catch(() => {});
    }
  }

  // Kirim target pusat kucing ke Rust. Hanya satu permintaan berjalan agar
  // pointermove 60 Hz tidak menumpuk; target terakhir selalu dikirim.
  const sendDragTo = (catCx, catCy) => {
    if (dragInFlight) {
      dragQueued = { catCx, catCy };
      return;
    }
    dragInFlight = true;
    const seq = ++dragSeq;
    invoke('drag_pet_to', { catCx, catCy })
      .then((result) => {
        if (seq !== dragSeq) return;
        if (result && typeof result.x === 'number') applyPetOffset(result.x, result.y);
      })
      .finally(() => {
        dragInFlight = false;
        if (dragQueued) {
          const q = dragQueued;
          dragQueued = null;
          sendDragTo(q.catCx, q.catCy);
        }
      });
  };

  // 手动拖动窗口：不用原生 startDragging（它会冻结 WebView 的 rAF，
  // 方向感知形变做不出来）。pointerdown 记录基准，拖动中自动 setPosition 移动窗口。
  const TW = T && T.window ? T.window : null;
  if (win && win.setPosition && TW) {
    dragWin = win;
    // 坐标换算：e.screenX/Y 是逻辑像素（CSS 像素）；Tauri 的
    // outerPosition()/PhysicalPosition 是物理像素 → 乘 devicePixelRatio 换算。
    // 注意 PhysicalPosition 等类是 T.window 命名空间的构造器，不是 win 上的方法。
    const dpr = window.devicePixelRatio || 1;
    canvas.addEventListener('pointerdown', async (e) => {
      if (e.button === 0) {
        // 不在按下时播放 slap（否则拖动会漏音）。
        // 改为 pointerup 时判断：未拖动（敲击）才播，拖动则完全不发声。
        // 左键点击瞬间：播放一次性果冻弹跳（掘金「果冻大法」jelly-jump 简化版）。
        // 只在按下瞬间触发（animation 0.9s 播完 animationend 移除 class → 长按不再触发）。
        canvas.classList.remove('click-jelly');
        void canvas.offsetWidth; // 强制 reflow 让动画每次点击都重新触发
        canvas.classList.add('click-jelly');

        // 捕获指针：鼠标移出窗口后仍能收到 pointermove（拖动持续）
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }

        // 通知 Rust：进入拖拽状态 → 点击穿透判定保持可交互（光标划过透明区也不穿透）
        invoke('set_window_dragging', { dragging: true });

        // 记录拖拽基准（屏幕逻辑坐标 + 窗口物理坐标）。
        // Penting: koordinat pointer disimpan SEBELUM await outerPosition().
        // Kalau tidak, pointermove yang datang saat IPC masih berjalan memakai
        // nilai drag sebelumnya → jendela "melompat" ke bawah kursor dan klik
        // biasa jadi meleset (inilah penyebab kucing kadang tidak bisa diklik).
        dragging = true;
        dragMoved = false; // 本次按下尚未移动 → 视为点击（敲击）
        dragReady = false;
        dragStartPointerX = e.screenX;
        dragStartPointerY = e.screenY;
        lastPointerX = e.screenX;
        lastPointerY = e.screenY;
        dragStartWinX = null;
        dragStartWinY = null;
        dragStartCatCX = 0;
        dragStartCatCY = 0;
        lastCursorMoveAt = Date.now();
        startDragLoop();
        try {
          const [pos, size] = await Promise.all([win.outerPosition(), win.innerSize()]);
          if (!dragging) return; // sudah dilepas sebelum IPC selesai
          const dpr = window.devicePixelRatio || 1;
          const scale = Math.max(0.5, Math.min(1.5, Number(appSettings.scale) || 1));
          dragStartWinX = pos.x;
          dragStartWinY = pos.y;
          // Pusat kucing di layar (CSS px) = posisi jendela + pusat jendela
          // + offset. Tinggi kucing 128*scale, jangkar bawah 81px.
          dragStartCatCX =
            pos.x / dpr + (size.width / dpr) / 2 + petOffsetX;
          dragStartCatCY =
            pos.y / dpr + size.height / dpr - 81 - (128 * scale) / 2 - petOffsetY;
          dragReady = true;
        } catch (err) {
          // outerPosition 失败则放弃本次拖拽
          dragging = false;
        }
      }
    });
    // 拖动中：实时移动窗口 + 更新指针位置（供 dragLoop 计算速度 → 形变）
    // 监听在 canvas 上（配合 setPointerCapture，鼠标移出窗口也能收到）
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging || !dragReady) return;
      const dx = e.screenX - dragStartPointerX;
      const dy = e.screenY - dragStartPointerY;
      lastPointerX = e.screenX;
      lastPointerY = e.screenY;
      // Jangan geser jendela untuk gerakan < 5px: klik biasa sering disertai
      // getaran 1–2px, dan itu dulu membuat kucing bergeser sedikit tiap klik.
      if (!dragMoved && Math.hypot(dx, dy) <= 5) return;
      dragMoved = true;
      stopSlap();
      // Kucing mengikuti pointer; Rust memilih posisi jendela + offset
      // supaya jendela tetap di dalam layar tetapi kucing bisa menempel tepi.
      sendDragTo(dragStartCatCX + dx, dragStartCatCY + dy);
    });
    // 松开：结束拖拽，形变靠 dragLoop 物理阻尼回位
    canvas.addEventListener('pointerup', (e) => {
      // 注意：点击处理不依赖 dragging 标志——Windows 上 pointerdown 若因
      // 穿透/时序问题未设上 dragging，点击也应正常生效（喝/拉伸动画停止恢复待机）。
      if (dragging) dragging = false;
      // 通知 Rust：拖拽结束
      invoke('set_window_dragging', { dragging: false });
      // Jangan biarkan jendela tertinggal di luar tepi layar. Rust menggeser
      // kembali ke dalam work area dan memasang ulang input shape kucing.
      invoke('clamp_pet_window');
      // 窗口可能被拖到新位置：立即刷新命中矩形，避免松手后点击穿透到旧坐标。
      setTimeout(reportPetHitbox, 80);
      if (dragMoved) {
        // 拖动过 → 完全无声
        stopSlap();
      } else if (shouldDrinkOnClick()) {
        // 提醒气泡期间点击猫 = 喝水打卡（按设定 ml 记录进图表面板 + 恢复待机）
        handleWaterDrink(true);
      } else {
        // 普通点击猫：先停止喝水/拉伸循环动画（提醒触发后一直循环到用户点击），
        // 再播放 slap 敲击音。
        stopOverlayAnimations();
        playSlap();
      }
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    });
    // 兜底：指针丢失（如系统取消）也结束拖拽
    canvas.addEventListener('pointercancel', (e) => {
      if (dragging) {
        dragging = false;
        // 通知 Rust：拖拽结束
        invoke('set_window_dragging', { dragging: false });
        invoke('clamp_pet_window');
        setTimeout(reportPetHitbox, 80);
        try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      }
    });
  }
  // 弹跳动画播放完：移除 class，恢复 body.pet-* 控制的待机/眨眼/睡觉/打字动画。
  if (canvas) {
    canvas.addEventListener('animationend', (e) => {
      if (e.animationName === 'pet-click-jelly') {
        canvas.classList.remove('click-jelly');
      }
    });
    // 兜底：animationend 若因动画被打断（连点/失去焦点）未触发，
    // 超时强制移除 class 并恢复原尺寸，避免猫卡在形变状态。
    setInterval(() => {
      if (canvas.classList.contains('click-jelly')) {
        canvas.classList.remove('click-jelly');
      }
    }, 1200);
  }
  document.body.classList.add('pet-idle');
  setPetState('idle');
  scheduleBlink();
  setInterval(updateIdleState, 250);
  setInterval(heatLoop, 100);
  // Animasi air liur saat tidur (pose loaf digambar ulang ~11 fps).
  setInterval(() => {
    if (petState === 'sleep' && !isOverlayActive()) drawIdleFrame();
  }, 90);
  // Statistik dashboard ditulis tiap 3 detik, bukan tiap ketikan.
  setInterval(() => {
    if (statsDirty) {
      statsDirty = false;
      saveDailyStats();
    }
  }, 3000);
  initSoundSystem();
  setInterval(drinkTick, DRINK_FRAME_MS);
  setInterval(stretchTick, STRETCH_FRAME_MS);
  loadWaterState();
  scheduleWaterReminder();
  startStretchReminder();

  // 点击穿透：整窗命中矩形在启动时上报一次；窗口只在拖拽/居中时移动，
  // 那两处会各自刷新，不需要常驻定时器反复走 IPC。
  reportPetHitbox();

  // 语录轮播：启动 4 秒后显示第一条（立即能看到效果），之后每 15 分钟换一条、
  // 每条显示 1 分钟。
  setTimeout(showQuote, 4000);
  setInterval(showQuote, QUOTE_INTERVAL_MS);

  // 拖拽方向感知形变主循环按需启动（pointerdown / 光标移动时），
  // 静止后自动停止，不再常驻 rAF。
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}