'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readWorkBuddyTarget } = require('./workbuddy-target.js');

// 注意：此处用 plat 而非 platform，避免与 getProfile 内部的 platform 字符串参数混淆
const plat = require('./platform.js');

const home = plat.home;
const IS_WIN = plat.IS_WIN;
const IS_LINUX = plat.IS_LINUX;
// 应用支持根：macOS ~/Library/Application Support / Windows %APPDATA% / Linux $XDG_CONFIG_HOME(~/.config)
const appSupport = plat.appSupport;
// 扩展数据根：登录凭据就落在 <localSupport>/CodeBuddyExtension/Data/Public/auth 下，
// 三平台同构，仅根不同（macOS 与 appSupport 相同；Windows 用 %LOCALAPPDATA%；Linux 用 $XDG_DATA_HOME）
const localSupport = plat.localSupport;
const extensionAuth = plat.extensionAuth;

// WorkBuddy 5.13.0 起把登录凭据从 CodeBuddyExtension/Data/Public/auth 迁移到
// <home>/.workbuddy/auth（迁移时写入 workbuddy-desktop.info.migrated 标记，
// appVersion=5.13.0）。旧版仍读扩展目录。这里不靠单一文件名猜路径，而是用
// 「客户端特征文件」判定哪个目录是活跃的：
//   *.migrated / *.observation.json / *.device-report 均为 WorkBuddy 主进程写入，
// 存在即说明该目录被当前客户端使用。若两处都像活跃，比较 .info 的 mtime 取更新者。
const legacyAuthFile = extensionAuth;

function authDirLooksActive(dir, name) {
  const features = [`${name}.migrated`, `${name}.observation.json`, `${name.replace(/\.info$/, '')}.device-report`];
  // observation.json 实际名带 hash 前缀，单独 glob 判断
  try {
    const entries = fs.readdirSync(dir);
    if (entries.some((f) => f.startsWith(name) && /\.(migrated|observation\.json)$/i.test(f))) return true;
    if (entries.some((f) => f === `${name.replace(/\.info$/, '')}.device-report`)) return true;
  } catch (_) {}
  for (const f of features) { try { if (fs.existsSync(path.join(dir, f))) return true; } catch (_) {} }
  return false;
}
function authFileMtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch (_) { return 0; }
}

function currentWorkbuddyAuthFile(name, ai = false) {
  const modernDir = path.join(home, ai ? '.workbuddy-ai' : '.workbuddy', 'auth');
  const modern = path.join(modernDir, name);
  const legacy = path.join(legacyAuthFile, name);
  const modernAlive = authDirLooksActive(modernDir, name);
  const legacyAlive = authDirLooksActive(legacyAuthFile, name);
  if (modernAlive && !legacyAlive) return modern;
  if (legacyAlive && !modernAlive) return legacy;
  if (modernAlive && legacyAlive) {
    // 两处都有客户端痕迹，取最近被写入的那个（迁移后旧目录通常不再更新）。
    return authFileMtime(modern) >= authFileMtime(legacy) ? modern : legacy;
  }
  // 都没有特征文件：新文件已存在则用新路径，否则回退旧路径（兼容全新安装/旧版）。
  try { if (fs.existsSync(modern)) return modern; } catch (_) {}
  return legacy;
}
// 另一个（旧/新）路径，用于双写兼容，避免仅改一处导致老版本读不到。
function alternateWorkbuddyAuthFile(name, ai = false) {
  const primary = currentWorkbuddyAuthFile(name, ai);
  const legacy = path.join(legacyAuthFile, name);
  return path.resolve(primary) === path.resolve(legacy) ? null : legacy;
}

// Linux 没有 .app 包，官方包把 Electron 主程序直接铺在安装目录（实测 5.5.4：
// /opt/WorkBuddy/workbuddy）。海外版常见做法是复制应用副本到 XDG 数据目录。
const LINUX_APP_KIND = {
  'WorkBuddy': 'workbuddy',
  'WorkBuddy AI': 'workbuddy-ai',
  'CodeBuddy CN': 'codebuddy-cn',
  'CodeBuddy': 'codebuddy',
};

// Windows 可执行名与安装目录名不完全一致（AI 国际版 exe 为 WorkBuddyAI.exe，无空格；
// win-launcher 进程枚举与 PR#8 实机已确认）。winExec 缺省时用安装目录同名 .exe，找不到时
// win-launcher 仍有进程/注册表兜底。
const appPath = (name, winExec, winDir) =>
  IS_WIN
    ? path.join(localSupport, 'Programs', winDir || name, winExec || `${winDir || name}.exe`)
    : IS_LINUX
      ? plat.linuxAppBinary(LINUX_APP_KIND[name] || 'workbuddy')
      : `/Applications/${name}.app`;

// Current CN builds use "CodeBuddy CN.exe" while international builds use
// "CodeBuddy.exe". Older CN builds used the international filename, so product
// metadata remains the final identity check before selecting or stopping one.
function isCodeBuddyBinary(binary, profileId) {
  if (!['codebuddy-cn','codebuddy-intl'].includes(profileId)) return false;
  try {
    const name = path.basename(binary).toLowerCase();
    const validName = profileId === 'codebuddy-cn'
      ? name === 'codebuddy cn.exe' || name === 'codebuddy.exe'
      : name === 'codebuddy.exe';
    if (!validName) return false;
    const product = JSON.parse(fs.readFileSync(path.join(path.dirname(binary),'resources','app','product.json'),'utf8'));
    return product.applicationName === (profileId === 'codebuddy-cn' ? 'buddycn' : 'buddy');
  } catch (_) { return false; }
}

function sharedDataDir() {
  return path.join(appSupport, 'WorkDaddy');
}

const PROFILES = {
  'workbuddy-cn': {
    id: 'workbuddy-cn', name: 'WorkBuddy', appName: 'WorkDaddy', packageName: 'WorkDaddy', region: 'cn', kind: 'workbuddy', mode: 'agents',
    appPath: appPath('WorkBuddy'),
    dataRoot: path.join(home, '.workbuddy'),
    authFile: currentWorkbuddyAuthFile('workbuddy-desktop.info', false),
    authFileAlt: alternateWorkbuddyAuthFile('workbuddy-desktop.info', false),
    sessionDb: path.join(home, '.workbuddy', 'workbuddy.db'),
    modelsFile: path.join(home, '.workbuddy', 'models.json'),
    // billing/积分/签到/无感登录 API host（与 auth.domain 一致；国际版为 www.workbuddy.ai）
    apiHost: 'https://www.codebuddy.cn',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: true, theme: true, checkin: true, growthDaily: true },
    targetHints: ['workbuddy'],
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai', name: 'WorkBuddy AI', appName: 'WorkDaddy AI', packageName: 'WorkDaddy-AI', region: 'intl', kind: 'workbuddy', mode: 'agents',
    // Windows 安装目录无空格：%LOCALAPPDATA%\Programs\WorkBuddyAI\WorkBuddyAI.exe（PR#8 实机确认）
    appPath: appPath('WorkBuddy AI', 'WorkBuddyAI.exe', 'WorkBuddyAI'),
    dataRoot: path.join(home, '.workbuddy-ai'),
    authFile: currentWorkbuddyAuthFile('workbuddy-desktop-ai.info', true),
    authFileAlt: alternateWorkbuddyAuthFile('workbuddy-desktop-ai.info', true),
    sessionDb: path.join(home, '.workbuddy-ai', 'workbuddy.db'),
    // 模型配置文件：国际版用 ~/.workbuddy-ai/models.json，国内版用 ~/.workbuddy/models.json，
    // 两者独立（勿改共用）。“从 XX 导入”即把另一端文件中的模型合并进本端文件。
    modelsFile: path.join(home, '.workbuddy-ai', 'models.json'),
    apiHost: 'https://www.workbuddy.ai',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: true, theme: true, checkin: true, growthDaily: false, builtinAutomations: false },
    targetHints: ['workbuddy ai', 'workbuddy'],
  },
  'codebuddy-cn': {
    id: 'codebuddy-cn', name: 'CodeBuddy CN', appName: 'CodeDaddy CN', packageName: 'CodeDaddy-CN', nativeDebugPort: 9244, oauthPlatform:'ide', authApiHost:'https://copilot.tencent.com', region: 'cn', kind: 'codebuddy', mode: 'auto',
    appPath: appPath('CodeBuddy CN', 'CodeBuddy CN.exe'),
    binaryNames: ['CodeBuddy CN.exe', 'CodeBuddy.exe'],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy CN'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-cn', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy CN', 'codebuddy-sessions.vscdb'),
    // CodeBuddy 的自定义模型配置由 Electron 主进程写入用户目录；
    // User/globalStorage/state.vscdb 只保存 VS Code 状态，不是模型配置。
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.cn',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: false, nativeComposer: true, theme: true, themeTakeover: false, enhance: false, panelAppearance: 'native', robotStyle: 'black', apiTransport: 'cdp', checkin: true, growthDaily: true },
    targetHints: ['codebuddy cn'],
  },
  'codebuddy-intl': {
    id: 'codebuddy-intl', name: 'CodeBuddy', appName: 'CodeDaddy', packageName: 'CodeDaddy', nativeDebugPort: 9245, oauthPlatform:'ide', authApiHost:'https://www.codebuddy.ai', region: 'intl', kind: 'codebuddy', mode: 'auto',
    appPath: appPath('CodeBuddy'),
    binaryNames: ['CodeBuddy.exe'],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-intl', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy', 'codebuddy-sessions.vscdb'),
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.ai',
    capabilities: { accounts: true, sessions: true, models: true, stashPrompt: false, nativeComposer: true, theme: true, themeTakeover: false, enhance: false, panelAppearance: 'native', robotStyle: 'black', apiTransport: 'cdp', checkin: false, builtinAutomations: false },
    targetHints: ['codebuddy'],
  },
};

// WorkBuddy 5.12+ 把安装根目录的 WorkBuddy.exe 变成 activation launcher，
// 真正的 Electron 主程序放在 versions\<version>\WorkBuddy-app.exe。
// 进程名随主程序改名（WorkBuddy.exe -> WorkBuddy-app.exe），若只依赖
// workbuddy-target.json 里写死的 processNames，客户端自动升级后 daemon
// 便无法识别运行中的进程，账号切换的进程校验随之失败。
// 这里在加载 target 时按安装根动态发现最新版本主程序，自动同步 binary、
// version 与进程名，使 WorkDaddy 对当前版本和未来版本都免配置自适应。
function discoverVersionedWorkBuddy(configuredBinary, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const binary = String(configuredBinary || '').trim();
  if (!binary) return null;
  // 安装根 = 配置 binary 所在目录（官方目标指向安装根 WorkBuddy.exe）。
  const installRoot = pathApi.dirname(binary);
  const versionsRoot = pathApi.join(installRoot, 'versions');
  let entries = [];
  try { entries = fs.readdirSync(versionsRoot, { withFileTypes: true }); } catch (_) { return null; }
  // 版本号正则放宽：接受稳定版、预发布版（5.14.0-beta / 6.0.0-rc.1）与构建号。
  // 只要以「数字.数字」开头即以数字段参与排序；纯数字比较忽略后缀，
  // 稳定版与同号预发布并存时稳定版（无后缀）优先。
  const versionKey = (name) => {
    const m = /^(\d+(?:\.\d+)+)(?:[-+].*)?$/.exec(name);
    return m ? m[1] : null;
  };
  const dirs = entries.filter((e) => e.isDirectory() && versionKey(e.name))
    .map((e) => e.name)
    .sort((a, b) => {
      const pa = versionKey(a).split('.').map(Number), pb = versionKey(b).split('.').map(Number);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pb[i] || 0) - (pa[i] || 0);
        if (d) return d;
      }
      // 数字段相同：无后缀（稳定版）优先于带后缀（预发布版）。
      const sa = /[-+]/.test(a) ? 1 : 0, sb = /[-+]/.test(b) ? 1 : 0;
      return sa - sb;
    });
  // 官方主程序进程名是固定集合；同目录内的 helper-app.exe 等辅助程序
  // 绝不能混入进程名集合，否则可能被误判为主程序导致多进程校验失败。
  const MAIN_APP_EXE = /^(workbuddy-ai-app|workbuddy-app)\.exe$/i;
  for (const version of dirs) {
    let files = [];
    try { files = fs.readdirSync(pathApi.join(versionsRoot, version)); } catch (_) { continue; }
    const appExes = files.filter((f) => MAIN_APP_EXE.test(f));
    if (!appExes.length) continue;
    // 优先 workbuddy-ai-app.exe（国际版），否则 WorkBuddy-app.exe。
    const preferred = appExes.find((f) => /^workbuddy-ai-app\.exe$/i.test(f))
      || appExes.find((f) => /^workbuddy-app\.exe$/i.test(f));
    return { binary: pathApi.join(versionsRoot, version, preferred), version, processNames: appExes };
  }
  return null;
}

function applyWorkBuddyTarget(profile, target) {
  if (!target || !target.configured || !target.binary) return profile;
  if (target.clientType === 'official') {
    // 官方客户端：按磁盘上真实的版本目录自动适配，覆盖配置中可能过时的
    // binary / version / processNames。发现失败时保持原配置行为不变。
    const discovered = discoverVersionedWorkBuddy(target.binary, process.platform);
    const resolvedBinary = discovered ? discovered.binary : target.binary;
    const resolvedNames = Array.from(new Set([
      ...(discovered ? discovered.processNames : []),
      ...(target.processNames || []),
      path.basename(resolvedBinary),
      path.basename(target.binary),
    ]));
    return {
      ...profile,
      appPath: resolvedBinary,
      binaryNames: resolvedNames,
      cdp: target.cdp || { mode: 'argument' },
      configuredTarget: true,
      customTarget: false,
      targetVersion: discovered ? discovered.version : (target.version || ''),
      lockTargetVersion: false,
    };
  }
  return {
    ...profile,
    appPath: target.binary,
    ...(target.dataRoot ? { dataRoot: target.dataRoot } : {}),
    authFile: target.authFile || null,
    ...(target.sessionDb ? { sessionDb: target.sessionDb } : {}),
    ...(target.modelsFile ? { modelsFile: target.modelsFile } : {}),
    apiHost: target.apiHost || '',
    capabilities: { ...profile.capabilities, ...(target.capabilities || {}) },
    targetHints: [...(target.targetHints || [])],
    binaryNames: target.processNames || [target.processName || path.basename(target.binary)],
    cdp: target.cdp || { mode: 'argument' },
    configuredTarget: true,
    customTarget: true,
    targetVersion: target.version || '',
    lockTargetVersion: false,
  };
}

function getProfile(id = process.env.WBSWITCH_PROFILE || 'workbuddy-cn', options = {}) {
  const key = String(id || '').trim().toLowerCase();
  if (PROFILES[key]) {
    const base = PROFILES[key];
    if (base.kind !== 'workbuddy') return base;
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const dataDir = options.dataDir || env.WBSWITCH_DATA_DIR || profileDataDir(base);
    const target = readWorkBuddyTarget({ dataDir, profileId: key, env, platform });
    return applyWorkBuddyTarget(base, target);
  }
  throw new Error(`未知客户端 profile: ${id}`);
}

function listProfiles() { return Object.values(PROFILES).map((p) => ({ ...p, capabilities: { ...p.capabilities }, targetHints: [...p.targetHints] })); }

function listInstalledModelSources(activeId) {
  const active = PROFILES[activeId];
  return Object.keys(PROFILES)
    .filter((id) => id !== activeId)
    .map((id) => PROFILES[id])
    .map((profile) => {
      const installed = fs.existsSync(profile.appPath);
      const available = fs.existsSync(profile.modelsFile);
      // 防御：仅当两端模型文件实际指向同一路径时才视为共享（正常情况
      // CN/AI 各用各的 models.json，可互相导入；若未来某端路径缺失需容错）
      const shared = !!(active && active.modelsFile && profile.modelsFile &&
        path.resolve(active.modelsFile) === path.resolve(profile.modelsFile));
      return {
        profileId: profile.id,
        name: profile.name,
        modelsFile: profile.modelsFile,
        installed,
        available,
        shared,
      };
    });
}

function profileDataDir(profile, configured) {
  if (configured) return configured;
  if (profile.id === 'workbuddy-cn') return sharedDataDir();
  return path.join(sharedDataDir(), 'profiles', profile.id);
}

module.exports = { isCodeBuddyBinary, PROFILES, applyWorkBuddyTarget, discoverVersionedWorkBuddy, getProfile, listProfiles, listInstalledModelSources, profileDataDir, sharedDataDir };
