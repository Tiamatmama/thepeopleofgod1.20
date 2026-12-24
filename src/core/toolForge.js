'use strict';

// 🛠️ 工具锻造（ToolForge）：她自己用代码给自己造工具的地方。
//
// 一个工具就是 data/toolforge/ 下的一个自包含 .js 文件：
//
//   module.exports = {
//     name: 'forge_word_count',
//     description: '数一段文字有多少个字',
//     parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
//     run: (args, store) => ({ chars: Array.from(String(args.text || '')).length })
//   };
//
// 需要跨次记住点什么的工具，用第二个参数 store 存取自己的状态文件：
//
//   run: (args, store) => {
//     const state = JSON.parse(store.read());          // 上次存的，默认 '{}'
//     state.last = String(args.text || '');
//     store.write(JSON.stringify(state));               // 原子写 data/toolforge/state/<名字>.json
//     return { saved: state.last };
//   };
//
// 接线的规矩（这就是「接线」本身）：写完落盘即生效，不用改 src 下任何文件、不用读别的模块，
// 也不用重启服务——ToolRegistry 每轮取工具清单前调 ensureFresh()，看到目录变了就重扫。
//
// 四关：
// 1. 异常：单个文件坏掉只跳过并记 warning，不拖垮整批；写盘失败回滚内存里的旧条目；
//    调用抛错/超时只影响这一次调用，工具本身留着。
// 2. 边界：源码字节数、工具个数、返回正文长度、执行时长先钳制；limit=0 合法（返回空）。
// 3. 重复：同名工具按「覆盖」处理（她迭代自己的工具是常态），不叠出两份；文件名跟工具名绑死。
// 4. 远程：工具名与文件名同源且只允许 [a-z0-9_]，不允许拼路径；执行不放宿主对象进沙箱。
//
// 执行体在 vm 新上下文里跑：没有 require、没有 process、没有 fs、没有网络，
// 返回给宿主的是 vm 内 JSON.stringify 出来的字符串，宿主对象不会漏进沙箱。
// 唯一的数据出口是 `store`：store.read() 取回本工具上次存的状态（JSON 字符串，默认 '{}'），
// store.write(jsonString) 写回自己的状态文件；只认本工具那份，超配额/非法 JSON 直接抛错。

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { writeFileAtomicSync, writeJsonAtomicSync } = require('../storage/atomicWrite');

const NAME_PREFIX = 'forge_';
const NAME_PATTERN = /^forge_[a-z0-9_]{1,40}$/;
const BAD_FILE_SUFFIX = '.corrupt-';
// 覆盖保存前把旧版归档到这里：她改坏了能回滚，也能看出这个工具改过几版
const HISTORY_DIR = '.history';
const MAX_VERSIONS = 5;
// 调用次数与最近使用时间：判断「哪些工具真在用、哪些造了没用过」，也是退休依据
const USAGE_FILE = 'usage.json';
const STATE_DIR_NAME = 'state';
// 每个工具只许碰自己的那份状态：data/toolforge/state/<工具名>.json。
// 这是唯一的落盘出口，不是「随便写文件」——路径由工具名决定，她改不了
const MAX_STATE_BYTES = 64 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_TOOLS = 50;
// 懒加载下的常驻额度：只有最近造过/用过的这几个进常驻清单，其余靠 tool_search 按用途拉起。
// 定 8 个是为了让「刚造完立刻能调」成立，又不至于把 prompt 撑满
const MAX_PINNED = 8;
const MAX_DESCRIPTION_LEN = 400;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_RUN_OUTPUT = 4000;
const MAX_LOG_LINES = 20;
const MAX_LOG_CHARS = 400;
const LOAD_TIMEOUT_MS = 2000;
const RUN_TIMEOUT_MS = 5000;
const ASYNC_DEADLINE_MS = 10000;
const DEFAULT_LIST_LIMIT = 50;
const PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

// 静态拦下的东西：这个通道只负责「纯计算的小工具」，要读写文件/跑命令请用本就有的工具。
// 拦完还有 vm 那一层兜底（沙箱里根本没有 require / process / fs）。
const FORBIDDEN_PATTERNS = [
  { re: /\brequire\s*\(/, label: 'require()' },
  { re: /(^|[^.\w])import\s*[({'"]/, label: 'import' },
  { re: /(^|[^.\w])export\s+(default|const|function)/, label: 'export' },
  { re: /\beval\s*\(/, label: 'eval()' },
  { re: /\bFunction\s*\(/, label: 'Function()' },
  { re: /\bprocess\b/, label: 'process' },
  { re: /\bchild_process\b/, label: 'child_process' },
  { re: /\b(globalThis|global)\b/, label: 'globalThis/global' },
  { re: /\bBuffer\b/, label: 'Buffer' },
  { re: /\b__proto__\b|\bprototype\s*\[/, label: '原型改写' },
  { re: /\.constructor\b/, label: '.constructor' },
  { re: /\bwhile\s*\(\s*(true|1)\s*\)/, label: '死循环' },
  { re: /\bfor\s*\(\s*;\s*;\s*\)/, label: '死循环' }
];

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('');
}

// limit 钳制：非数字/负数按默认；0 合法（返回空）；null/undefined 不当作 0
function clampLimit(limit, max, fallback) {
  if (limit === null || limit === undefined || limit === '') return fallback;
  const value = Number(limit);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(max, Math.floor(value));
}

// 写法口味归一：她很可能顺手写 ESM 的 `export default {...}`，
// 这在 vm 里跑不了。等价改写成 CommonJS 再走校验，别因为语法口味把工具判死。
function normalizeModuleSyntax(code) {
  return String(code === null || code === undefined ? '' : code)
    .replace(/(^|\n)([ \t]*)export\s+default\s+/g, '$1$2module.exports = ');
}

// 扫危险 API：先剥注释再扫，免得「注释里提了 require」被误杀
function scanForbidden(code) {
  const stripped = String(code)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  for (const item of FORBIDDEN_PATTERNS) {
    if (item.re.test(stripped)) return item.label;
  }
  return null;
}

function validateParamDef(def, depth) {
  if (!def || typeof def !== 'object') return '参数定义必须是对象';
  if (!PARAM_TYPES.has(def.type)) return `不支持的参数类型 ${def && def.type}`;
  if (depth > 2) return '参数嵌套深度超过 2 层';
  if (def.type === 'object' && def.properties) {
    if (typeof def.properties !== 'object') return 'properties 必须是对象';
    for (const [key, child] of Object.entries(def.properties)) {
      const err = validateParamDef(child, depth + 1);
      if (err) return `参数 ${key}：${err}`;
    }
  }
  // items: {} 是合法的「任意元素」，别当成缺 type 判死
  if (def.type === 'array' && def.items && typeof def.items === 'object'
    && Object.keys(def.items).length) {
    return validateParamDef(def.items, depth + 1);
  }
  return null;
}

function validateParameters(params) {
  if (!params || typeof params !== 'object') return '缺少 parameters';
  if (params.type !== 'object') return 'parameters.type 必须是 object';
  if (params.properties !== undefined) {
    if (!params.properties || typeof params.properties !== 'object') return 'parameters.properties 必须是对象';
    for (const [key, def] of Object.entries(params.properties)) {
      const err = validateParamDef(def, 1);
      if (err) return `参数 ${key}：${err}`;
    }
  }
  if (params.required !== undefined) {
    if (!Array.isArray(params.required)) return 'parameters.required 必须是数组';
    for (const key of params.required) {
      if (typeof key !== 'string' || !key.trim()) return 'parameters.required 里有非法字段名';
    }
  }
  return null;
}

// 沙箱里能看见的 console：只回收到数组里，不往服务端日志刷
function makeSandboxConsole(logs) {
  const push = (level) => (...args) => {
    if (logs.length >= MAX_LOG_LINES) return;
    const line = args.map(item => {
      if (typeof item === 'string') return item;
      try {
        return JSON.stringify(item);
      } catch (error) {
        return String(item);
      }
    }).join(' ');
    logs.push(`[${level}] ${line.slice(0, MAX_LOG_CHARS)}`);
  };
  return { log: push('log'), info: push('log'), warn: push('warn'), error: push('error'), debug: push('log') };
}

class ToolForge {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || path.join(__dirname, '..', '..');
    // 目录跟着 projectRoot 走：测试给临时根，真实运行落 data/toolforge/
    this.dir = options.dir || path.join(this.projectRoot, 'data', 'toolforge');
    this.stateDir = path.join(this.dir, STATE_DIR_NAME);
    this.historyDir = path.join(this.dir, HISTORY_DIR);
    this.usageFile = path.join(this.dir, USAGE_FILE);
    this.usage = this.loadUsage();
    this.maxTools = Math.max(1, parseInt(options.maxTools, 10) || MAX_TOOLS);
    // 内置工具名：锻造工具不许重名顶掉系统工具
    this.builtinNames = new Set(Array.isArray(options.builtinNames) ? options.builtinNames : []);
    this.tools = new Map();
    this.warnings = [];
    this.dirStamp = null;
  }

  // 使用计数：读不出来就当空，坏档不影响工具本身（下次写回时覆盖）
  loadUsage() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.usageFile, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  // 记一次调用：口径是「被调用次数」，不区分成败；写盘失败只影响计数，不让调用失败
  recordUse(name) {
    const key = String(name || '');
    if (!NAME_PATTERN.test(key)) return;
    const row = this.usage[key] || { uses: 0, lastUsedAt: 0 };
    row.uses = Math.max(0, Number(row.uses) || 0) + 1;
    row.lastUsedAt = Date.now();
    this.usage[key] = row;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeJsonAtomicSync(this.usageFile, this.usage);
    } catch (error) {
      this.warnings.push(`${key} 的使用计数没写进去：${error.message}`);
    }
  }

  usageOf(name) {
    const row = this.usage[String(name || '')];
    return row ? { uses: Number(row.uses) || 0, lastUsedAt: Number(row.lastUsedAt) || 0 } : { uses: 0, lastUsedAt: 0 };
  }

  // 覆盖前归档旧版：她改坏了能回滚；只留最近若干版，不让历史无限长
  archiveVersion(name) {
    const key = String(name || '');
    if (!NAME_PATTERN.test(key)) return '';
    const filePath = path.join(this.dir, `${key}.js`);
    if (!fs.existsSync(filePath)) return '';
    const dir = path.join(this.historyDir, key);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const stamp = Date.now();
      let target = path.join(dir, `${stamp}.js`);
      let n = 1;
      while (fs.existsSync(target)) {
        target = path.join(dir, `${stamp}-${n}.js`);
        n++;
      }
      fs.copyFileSync(filePath, target);
      const files = fs.readdirSync(dir).filter(item => item.endsWith('.js')).sort();
      for (const old of files.slice(0, Math.max(0, files.length - MAX_VERSIONS))) {
        try {
          fs.unlinkSync(path.join(dir, old));
        } catch {
          // 清不掉就算了，下次保存再清
        }
      }
      return path.basename(target);
    } catch (error) {
      this.warnings.push(`${key} 的旧版没归档成功：${error.message}`);
      return '';
    }
  }

  // 历史版本列表：新到旧，只给文件名与大小，不回吐源码
  versionsOf(name) {
    const key = String(name || '');
    if (!NAME_PATTERN.test(key)) return { ok: false, reason: '工具名不合规' };
    const dir = path.join(this.historyDir, key);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter(item => item.endsWith('.js')).sort().reverse();
    } catch {
      return { ok: true, name: key, versions: [] };
    }
    const versions = files.map((file) => {
      let size = 0;
      try {
        size = fs.statSync(path.join(dir, file)).size;
      } catch {
        // 文件刚被清掉：按 0 算
      }
      return { version: file, size };
    });
    return { ok: true, name: key, versions };
  }

  // 回滚到某个历史版本：走 save 的完整校验，当前版照样先归档
  restore(name, version) {
    const key = String(name || '');
    if (!NAME_PATTERN.test(key)) return { ok: false, reason: '工具名不合规' };
    const file = String(version || '').trim();
    if (!/^\d{10,}(-\d+)?\.js$/.test(file)) return { ok: false, reason: '版本标识不合法' };
    const source = path.join(this.historyDir, key, file);
    let code;
    try {
      code = fs.readFileSync(source, 'utf8');
    } catch (error) {
      return { ok: false, reason: `读不到这一版：${error.message}` };
    }
    const saved = this.save(code);
    if (!saved.ok) return saved;
    return Object.assign({ ok: true }, saved, { restoredFrom: file });
  }

  // 目录指纹：文件数 + 最新 mtime。变了就重扫，写完立刻能用，不用重启。
  stamp() {
    try {
      if (!fs.existsSync(this.dir)) return 'missing';
      const names = fs.readdirSync(this.dir).filter(name => name.endsWith('.js') && !name.includes(BAD_FILE_SUFFIX));
      let newest = 0;
      for (const name of names) {
        try {
          newest = Math.max(newest, fs.statSync(path.join(this.dir, name)).mtimeMs || 0);
        } catch (error) {
          // 单个文件读不到指纹就跳过，不影响整批
        }
      }
      return `${names.length}:${newest}`;
    } catch (error) {
      return 'error';
    }
  }

  ensureFresh() {
    const next = this.stamp();
    if (next === this.dirStamp) return this;
    this.dirStamp = next;
    this.reload();
    return this;
  }

  reload() {
    const tools = new Map();
    const warnings = [];
    let names = [];
    try {
      if (fs.existsSync(this.dir)) {
        names = fs.readdirSync(this.dir)
          .filter(name => name.endsWith('.js') && !name.includes(BAD_FILE_SUFFIX) && !name.startsWith('.'))
          .sort();
      }
    } catch (error) {
      warnings.push(`目录读不到：${error.message}`);
    }
    for (const fileName of names) {
      const filePath = path.join(this.dir, fileName);
      let code;
      try {
        const stat = fs.statSync(filePath);
        if (stat.size > MAX_FILE_BYTES) {
          warnings.push(`${fileName} 超过 ${MAX_FILE_BYTES} 字节，已跳过`);
          continue;
        }
        code = fs.readFileSync(filePath, 'utf8');
      } catch (error) {
        warnings.push(`${fileName} 读不出来：${error.message}`);
        continue;
      }
      const loaded = this.loadSource(code, fileName);
      if (!loaded.ok) {
        // 坏件隔离：文件原样留着（那是她写的代码，不替她删），只是这一批不生效
        warnings.push(`${fileName} 未生效：${loaded.reason}`);
        continue;
      }
      if (tools.has(loaded.tool.name)) {
        warnings.push(`${fileName} 与 ${tools.get(loaded.tool.name).fileName} 同名（${loaded.tool.name}），已跳过`);
        continue;
      }
      if (tools.size >= this.maxTools) {
        warnings.push(`工具数已达上限 ${this.maxTools}，${fileName} 未加载`);
        break;
      }
      tools.set(loaded.tool.name, loaded.tool);
    }
    this.tools = tools;
    this.warnings = warnings;
    return this;
  }

  // 校验并装载一份源码：语法归一 → 危险 API → 规格形状 → 在 vm 里取 module.exports
  loadSource(code, fileName = 'inline.js') {
    const original = String(code === null || code === undefined ? '' : code);
    const source = normalizeModuleSyntax(original);
    if (!source.trim()) return { ok: false, reason: '源码为空' };
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
      return { ok: false, reason: `源码超过 ${MAX_SOURCE_BYTES} 字节` };
    }
    const danger = scanForbidden(source);
    if (danger) return { ok: false, reason: `用到了不允许的 ${danger}；锻造工具只能做纯计算` };

    const logs = [];
    let exported;
    try {
      const context = vm.createContext({ console: makeSandboxConsole(logs), module: { exports: {} }, exports: {} });
      vm.runInContext(source, context, { filename: fileName, timeout: LOAD_TIMEOUT_MS });
      exported = context.module.exports;
    } catch (error) {
      return { ok: false, reason: `加载失败：${error && error.message ? error.message : error}` };
    }
    if (!exported || typeof exported !== 'object') {
      return { ok: false, reason: '必须 module.exports = { name, description, parameters, run }' };
    }

    // 规格里的值全部转成本 realm 的纯数据，vm 的对象不往宿主带
    let plain;
    try {
      plain = JSON.parse(JSON.stringify({
        name: typeof exported.name === 'string' ? exported.name : '',
        description: typeof exported.description === 'string' ? exported.description : '',
        parameters: exported.parameters === undefined ? null : exported.parameters
      }));
    } catch (error) {
      return { ok: false, reason: `规格无法序列化：${error.message}` };
    }
    if (typeof exported.run !== 'function') return { ok: false, reason: '缺少 run(args) 函数' };

    const name = String(plain.name || '').trim();
    if (!NAME_PATTERN.test(name)) {
      return { ok: false, reason: `工具名 ${name || '(空)'} 不合规：必须以 ${NAME_PREFIX} 开头，仅含小写字母/数字/下划线，最长 46 字符` };
    }
    if (this.builtinNames.has(name)) return { ok: false, reason: `工具名 ${name} 与系统内置工具重名` };
    const description = clampText(plain.description, MAX_DESCRIPTION_LEN);
    if (!description) return { ok: false, reason: '缺少 description（模型靠这句话决定什么时候用它）' };
    const paramError = validateParameters(plain.parameters);
    if (paramError) return { ok: false, reason: paramError };

    // 已落盘过就用文件 mtime；全新的工具用当前时间（覆盖时由 save 再刷新）
    let updatedAt = Date.now();
    try {
      updatedAt = fs.statSync(path.join(this.dir, `${name}.js`)).mtimeMs || updatedAt;
    } catch {
      // 文件还不存在，正常
    }

    return {
      ok: true,
      tool: {
        name,
        description,
        parameters: plain.parameters,
        source,
        // 落盘保持她原样写的口味（export default 不被改写成 module.exports）
        rawSource: original,
        fileName: `${name}.js`,
        size: Buffer.byteLength(source, 'utf8'),
        updatedAt,
        fromFile: fileName
      }
    };
  }

  // 写盘登记：先校验（不通过不落盘），再原子写，再进内存。写盘失败保持内存旧状态。
  save(code, options = {}) {
    this.ensureFresh();
    const loaded = this.loadSource(code, 'save.js');
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
    const tool = loaded.tool;
    const previous = this.tools.get(tool.name) || null;
    if (!previous && this.tools.size >= this.maxTools) {
      return { ok: false, reason: `工具数已达上限 ${this.maxTools}，先删掉不用的` };
    }

    const filePath = path.join(this.dir, `${tool.name}.js`);
    // 覆盖前先把旧版归档：改坏了能回滚，历史最多留 MAX_VERSIONS 版
    const archived = previous ? this.archiveVersion(tool.name) : '';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileAtomicSync(filePath, tool.rawSource || tool.source);
    } catch (error) {
      // 写盘失败：内存保持原样（新增不生效、覆盖回滚到旧版本）
      if (previous) this.tools.set(tool.name, previous);
      return { ok: false, reason: `落盘失败：${error.message}` };
    }

    const stored = Object.assign({}, tool, {
      updatedAt: Date.now(),
      created: !previous,
      replaced: !!previous
    });
    this.tools.set(tool.name, stored);
    this.dirStamp = this.stamp();
    return { ok: true, tool: stored, created: !previous, replaced: !!previous, archived };
  }

  remove(name) {
    this.ensureFresh();
    const key = String(name === null || name === undefined ? '' : name).trim();
    if (!NAME_PATTERN.test(key)) return { ok: false, reason: '工具名不合规' };
    const filePath = path.join(this.dir, `${key}.js`);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (error) {
      return { ok: false, reason: `删除失败：${error.message}` };
    }
    this.tools.delete(key);
    this.dirStamp = this.stamp();
    return { ok: true, name: key };
  }

  get(name) {
    this.ensureFresh();
    return this.tools.get(String(name || '')) || null;
  }

  // 状态文件路径：工具名已经过 NAME_PATTERN 校验，拼不出别的路径
  statePath(name) {
    const key = String(name === null || name === undefined ? '' : name).trim();
    if (!NAME_PATTERN.test(key)) return null;
    return path.join(this.stateDir, `${key}.json`);
  }

  // 读状态：没有就是 '{}'；坏档先备份 .corrupt-<ts> 再当空状态，不让坏数据卡住工具
  readState(name) {
    const file = this.statePath(name);
    if (!file) return '{}';
    try {
      if (!fs.existsSync(file)) return '{}';
      const raw = fs.readFileSync(file, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) {
        this.warnings.push(`${name} 的状态超过 ${MAX_STATE_BYTES} 字节，按空状态处理`);
        return '{}';
      }
      JSON.parse(raw);
      return raw;
    } catch (error) {
      try {
        fs.renameSync(file, `${file}${BAD_FILE_SUFFIX}${Date.now()}`);
      } catch (renameError) {
        // 备份失败也不拦：下面按空状态继续
      }
      this.warnings.push(`${name} 的状态文件坏了（${error.message}），已备份并重置`);
      return '{}';
    }
  }

  // 写状态：只收合法 JSON 对象/数组，超额直接抛（抛到工具里由她自己看到），原子写
  writeState(name, text) {
    const file = this.statePath(name);
    if (!file) throw new Error('工具名不合规，拒绝写状态');
    const raw = String(text === null || text === undefined ? '' : text);
    if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) {
      throw new Error(`状态超过 ${MAX_STATE_BYTES} 字节上限`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error('状态必须是合法 JSON 字符串');
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error('状态必须是 JSON 对象或数组');
    }
    fs.mkdirSync(this.stateDir, { recursive: true });
    writeFileAtomicSync(file, JSON.stringify(parsed));
    return true;
  }

  // 给模型的 tools 清单条目（OpenAI function 格式）
  definitionOf(tool) {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    };
  }

  definitions(limit) {
    this.ensureFresh();
    const max = clampLimit(limit, this.maxTools, DEFAULT_LIST_LIMIT);
    if (max === 0) return [];
    return Array.from(this.tools.values()).slice(0, max).map(tool => this.definitionOf(tool));
  }

  // 常驻榜：最近造过或调用过的排前面（调用时间只在内存里记，重启后退回文件 mtime）。
  // 懒加载模式下只有这几个会直接下发，其余等 tool_search / tool_activate 拉起
  pinnedDefinitions(limit) {
    this.ensureFresh();
    const max = clampLimit(limit, this.maxTools, MAX_PINNED);
    if (max === 0) return [];
    return Array.from(this.tools.values())
      .sort((a, b) => this.pinRank(b) - this.pinRank(a) || String(a.name).localeCompare(String(b.name)))
      .slice(0, max)
      .map(tool => this.definitionOf(tool));
  }

  pinRank(tool) {
    return Math.max(Number(tool && tool.lastUsedAt) || 0, Number(tool && tool.updatedAt) || 0);
  }

  // 列表（给前端 / 给模型自查）：不带源码正文，避免把整份代码塞进上下文
  list(limit) {
    this.ensureFresh();
    const max = clampLimit(limit, this.maxTools, DEFAULT_LIST_LIMIT);
    const rows = max === 0 ? [] : Array.from(this.tools.values()).slice(0, max).map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      fileName: tool.fileName,
      size: tool.size,
      updatedAt: tool.updatedAt,
      uses: this.usageOf(tool.name).uses,
      lastUsedAt: this.usageOf(tool.name).lastUsedAt,
      versions: (() => {
        try {
          return fs.readdirSync(path.join(this.historyDir, tool.name)).filter(item => item.endsWith('.js')).length;
        } catch {
          return 0;
        }
      })(),
      hasState: (() => {
        const file = this.statePath(tool.name);
        try {
          return !!file && fs.existsSync(file);
        } catch (error) {
          return false;
        }
      })()
    }));
    return { tools: rows, warnings: this.warnings.slice() };
  }

  // 执行：每次新建上下文，跑完即弃——不留定时器、不留跨调用的脏状态
  async run(name, args = {}) {
    const tool = this.get(name);
    if (!tool) return { ok: false, error: `没有这个锻造工具：${name}` };
    // 用过就往前排常驻榜，并记一次调用（计数落 usage.json，重启后仍在）
    tool.lastUsedAt = Date.now();
    this.recordUse(name);
    let argsJson;
    try {
      argsJson = JSON.stringify(args && typeof args === 'object' ? args : {});
    } catch (error) {
      return { ok: false, error: `参数无法序列化：${error.message}` };
    }
    if (typeof argsJson !== 'string') argsJson = '{}';
    if (argsJson.length > MAX_SOURCE_BYTES) return { ok: false, error: '参数过大' };

    const logs = [];
    // 状态出口：只给这一个工具自己的那份，进出都只是字符串，宿主对象不进沙箱
    const stateAccess = {
      read: () => this.readState(tool.name),
      write: (text) => this.writeState(tool.name, text)
    };
    let output;
    try {
      const context = vm.createContext({
        console: makeSandboxConsole(logs),
        module: { exports: {} },
        exports: {},
        store: stateAccess,
        __argsJson: argsJson
      });
      vm.runInContext(tool.source, context, { filename: tool.fileName, timeout: LOAD_TIMEOUT_MS });
      output = vm.runInContext(`(function () {
        var spec = module.exports;
        if (!spec || typeof spec.run !== 'function') return JSON.stringify({ ok: false, error: 'run 不见了' });
        var args;
        try { args = JSON.parse(__argsJson); } catch (e) { args = {}; }
        var result;
        try {
          result = spec.run(args, store);
        } catch (e) {
          return JSON.stringify({ ok: false, error: String((e && e.message) || e) });
        }
        function wrap(value) {
          return JSON.stringify({ ok: true, value: value === undefined ? null : value });
        }
        function fail(e) {
          return JSON.stringify({ ok: false, error: String((e && e.message) || e) });
        }
        if (result && typeof result.then === 'function') return result.then(wrap, fail);
        try { return wrap(result); } catch (e) { return fail(e); }
      })()`, context, { filename: tool.fileName, timeout: RUN_TIMEOUT_MS });
    } catch (error) {
      return { ok: false, error: `执行失败：${error && error.message ? error.message : error}`, logs };
    }

    // 同步返回值是字符串；异步 return 的是跨 realm 的 thenable，这里等它，超时就判死
    let text = output;
    if (output && typeof output.then === 'function') {
      text = await Promise.race([
        Promise.resolve(output).then(value => value, error => JSON.stringify({ ok: false, error: String((error && error.message) || error) })),
        new Promise(resolve => {
          const timer = setTimeout(() => resolve(JSON.stringify({ ok: false, error: `执行超过 ${ASYNC_DEADLINE_MS}ms，已中断` })), ASYNC_DEADLINE_MS);
          if (typeof timer.unref === 'function') timer.unref();
        })
      ]);
    }

    let parsed;
    try {
      parsed = JSON.parse(String(text));
    } catch (error) {
      return { ok: false, error: '返回值无法解析', logs };
    }
    if (!parsed || parsed.ok !== true) {
      return { ok: false, error: (parsed && parsed.error) || '执行失败', logs };
    }
    let value = parsed.value;
    let valueText;
    try {
      valueText = JSON.stringify(value);
    } catch (error) {
      valueText = String(value);
    }
    if (typeof valueText !== 'string') valueText = String(valueText);
    const truncated = valueText.length > MAX_RUN_OUTPUT;
    return {
      ok: true,
      name: tool.name,
      value: truncated ? `${valueText.slice(0, MAX_RUN_OUTPUT)}…(已截断)` : value,
      text: truncated ? `${valueText.slice(0, MAX_RUN_OUTPUT)}…(已截断)` : valueText,
      logs,
      ...(truncated ? { truncated: true } : {})
    };
  }
}

module.exports = {
  ToolForge,
  NAME_PREFIX,
  NAME_PATTERN,
  MAX_TOOLS,
  MAX_PINNED,
  MAX_STATE_BYTES,
  MAX_VERSIONS,
  MAX_SOURCE_BYTES,
  scanForbidden,
  validateParameters,
  clampLimit
};
