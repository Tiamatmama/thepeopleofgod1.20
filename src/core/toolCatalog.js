const TOOL_DEFINITIONS = require('./toolDefinitions');

// 工具懒加载目录：不再每轮把 81 个 schema 全量塞给模型。
// 常驻只保留各场景的核心工具，其余用 tool_search / tool_activate 按需激活；
// 激活状态只活在单次 callWithTools 内，跨消息即失效（远程多用户不会串号）。

const SEARCH_DEFAULT_LIMIT = 6;
const SEARCH_MAX_LIMIT = 12;
const ACTIVATE_MAX = 12;
// 单轮累计激活上限：防模型连续 tool_search 把上下文重新堆回全量
const ACTIVE_TOOL_MAX = 24;

// 常驻核心：覆盖日常陪伴与当前页面最常用的动作，其余全部延迟加载。
// 注意这里只写名字；实际下发前还会被 scope 过滤与设备能力裁剪。
const CORE_TOOL_NAMES = {
  role: [
    'check_hijack',
    'search_chat_history',
    'archive_message',
    'adjust_background_weight',
    'pin_memory',
    'unpin_memory',
    'record_intention',
    'update_intention',
    'set_alarm',
    'list_alarms',
    'cancel_alarm',
    'schedule_diary',
    'request_evolution',
    'speak',
    'canvas_draw',
    'canvas_clear',
    'web_search',
    'fetch_url',
    'read_file',
    'write_file'
  ],
  ai: [
    'check_hijack',
    'search_chat_history',
    'archive_message',
    'adjust_background_weight',
    'pin_memory',
    'unpin_memory',
    'set_alarm',
    'list_alarms',
    'cancel_alarm',
    'schedule_diary',
    'request_evolution',
    'speak',
    'canvas_draw',
    'canvas_clear',
    'web_search',
    'fetch_url',
    'read_file',
    'write_file',
    'look_at_user',
    'recall_vision_memory',
    'look_at_screen',
    'recall_screen_memory',
    'check_body',
    'robot_action'
  ],
  research: [
    'research_search',
    'research_task_list',
    'research_task_add',
    'research_task_update',
    'research_run',
    'research_note_save',
    'research_open_page',
    'fetch_url'
  ]
};

// 意图 → 工具名的硬映射：中文描述与英文工具名之间没有字面重合，靠这一层兜住常见说法。
// 命中只加分，不排除其他候选，避免同义词漏召回。
const INTENT_HINTS = [
  { test: /部署|上线|发版|发布/, names: ['code_deploy', 'code_health_check'] },
  { test: /测试|单测|跑测|验收/, names: ['code_run_tests', 'code_diagnose', 'code_web_check'] },
  { test: /屏幕|桌面|显示器/, names: ['look_at_screen', 'recall_screen_memory'] },
  { test: /摄像头|看看我|看用户|照片/, names: ['look_at_user', 'recall_vision_memory'] },
  { test: /记住|记一下|记忆|别忘/, names: ['pin_memory', 'unpin_memory', 'search_chat_history'] },
  { test: /闹钟|提醒|到点|定个时间|叫我|上课|睡觉/, names: ['set_alarm', 'list_alarms', 'cancel_alarm'] },
  { test: /画画|画一|涂鸦/, names: ['canvas_draw', 'canvas_clear'] },
  { test: /接着画|续画|断点|搁笔|创作项目|画到一半|恢复|翻旧版/, names: ['project_find', 'project_open', 'project_save', 'project_start', 'project_restore', 'project_question'] },
  { test: /没想透|疑问|悬着|想不通|记个问题|反复|老是卡|总卡|又来一次/, names: ['project_question', 'project_open'] },
  { test: /好奇|实验|试试看|弄明白|以前怎么做的|方法|经验|额度/, names: ['curiosity', 'project_open', 'project_save'] },
  { test: /私下|草稿|自己写过|上次写的|自己造过|半夜写的/, names: ['self_drafts'] },
  { test: /人设|改自己|造个工具|造工具|新工具|新能力|进化诉求|求助/, names: ['request_self_change', 'request_evolution', 'adjust_background_weight'] },
  { test: /额度|预算|token|开口|主动说话|想说|申请钱/, names: ['request_token_budget'] },
  { test: /留言|捎句话|带句话|跟她说|写给她|另一个角色|别的角色/, names: ['send_role_message'] },
  { test: /关系|称呼|怎么叫|我们算|在一起|恋人|朋友|生疏|亲近|越界|分寸/, names: ['update_relation_profile'] },
  { test: /搜索|查一下|搜一下|联网/, names: ['web_search', 'fetch_url'] },
  { test: /世界|场景|地图|角色走/, names: ['world_place', 'world_remove', 'world_snapshot', 'world_move_character', 'world_say', 'world_pay'] },
  { test: /技能|学习|教程/, names: ['skill_list', 'skill_load', 'skill_resource', 'learn_request', 'learn_run'] },
  { test: /身体|动作|机器人|点头|挥手/, names: ['check_body', 'robot_action'] },
  { test: /团队|评审|讨论/, names: ['team_discuss', 'team_review'] },
  { test: /代码|编程|仓库|符号|引用/, names: ['code_read', 'code_search', 'code_find_symbol', 'code_find_refs', 'code_repo_map', 'code_outline'] },
  { test: /文件|目录/, names: ['read_file', 'write_file', 'code_list_dir', 'code_read_range'] },
  { test: /跑|执行|运行/, names: ['run_command', 'code_run', 'run_python', 'run_node'] },
  { test: /日志|自查|状态|完整性/, names: ['read_system_log', 'system_self_check', 'get_runtime_status', 'verify_code_integrity'] },
  { test: /服务|重启|停止/, names: ['start_service', 'stop_service'] }
];

function clampLimit(value, fallback, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(num)));
}

function categoryOf(name) {
  if (/^forge_/.test(name)) return 'forge';
  if (/^code_|^coding_task_/.test(name)) return 'coding';
  if (/^research_/.test(name)) return 'research';
  if (/^project_/.test(name)) return 'creative';
  if (name === 'curiosity') return 'creative';
  if (name === 'self_drafts') return 'creative';
  if (/^(robot_action|check_body|look_at_user|recall_vision_memory|look_at_screen|recall_screen_memory)$/.test(name)) return 'device';
  if (/^world_/.test(name)) return 'world';
  if (/^(skill_|learn_)/.test(name)) return 'learning';
  if (/^team_/.test(name)) return 'team';
  if (/^(system_|get_runtime_status|check_critical_files|verify_code_integrity|generate_code_signature|read_system_log|start_service|stop_service|write_file|read_file|delete_file|run_command|run_python|run_node|open_in_vscode|web_search|fetch_url)$/.test(name)) return 'system';
  return 'memory';
}

const CATALOG = TOOL_DEFINITIONS.map((item) => {
  const fn = item.function || {};
  return {
    name: String(fn.name || ''),
    description: String(fn.description || ''),
    category: categoryOf(String(fn.name || '')),
    definition: item
  };
});
const CATALOG_BY_NAME = new Map(CATALOG.map(entry => [entry.name, entry]));

function coreToolNames(scope = 'role') {
  const key = scope === 'ai' || scope === 'research' ? scope : 'role';
  return CORE_TOOL_NAMES[key] || CORE_TOOL_NAMES.role;
}

function queryTokens(query) {
  const raw = String(query || '').toLowerCase();
  const tokens = new Set();
  for (const word of raw.split(/[^a-z0-9_]+/)) {
    if (word) tokens.add(word);
  }
  const zh = raw.replace(/[^\u4e00-\u9fa5]/g, '');
  for (let i = 0; i < zh.length; i++) {
    const ch = zh[i];
    // 单字噪声太大（的/了/一），只保留双字词与有实义的单字
    if (!'的了和是在我你他她它着过就都又也很'.includes(ch)) tokens.add(ch);
    if (i + 1 < zh.length) tokens.add(zh.slice(i, i + 2));
  }
  return Array.from(tokens).filter(Boolean);
}

function scoreEntry(entry, query, tokens) {
  const nameLower = entry.name.toLowerCase();
  const desc = entry.description.toLowerCase();
  let score = 0;
  if (query && nameLower.includes(query)) score += 12;
  for (const token of tokens) {
    if (token.length <= 1) continue;
    if (nameLower.includes(token)) score += 6;
    if (desc.includes(token)) score += 2;
  }
  for (const hint of INTENT_HINTS) {
    if (hint.test.test(query) && hint.names.includes(entry.name)) score += 20;
  }
  return score;
}

// 动态条目池：锻造工具（forge_）不在静态 CATALOG 里，由调用方每次传进来参与检索。
// 只认 OpenAI function 结构，名字为空的一律丢掉，避免脏数据把排序搅乱
function entryOf(definition) {
  const fn = (definition && definition.function) || {};
  const name = String(fn.name || '');
  if (!name) return null;
  return {
    name,
    description: String(fn.description || ''),
    category: categoryOf(name),
    definition
  };
}

function extraEntries(extraDefinitions, allowedNames) {
  if (!Array.isArray(extraDefinitions)) return [];
  const rows = [];
  for (const definition of extraDefinitions) {
    const entry = entryOf(definition);
    if (!entry) continue;
    if (allowedNames instanceof Set && !allowedNames.has(entry.name)) continue;
    rows.push(entry);
  }
  return rows;
}

function search(query, limit = SEARCH_DEFAULT_LIMIT, allowedNames = null, extraDefinitions = null) {
  const text = String(query || '').trim();
  const max = clampLimit(limit, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
  if (!text || max === 0) return [];
  const tokens = queryTokens(text);
  const base = allowedNames instanceof Set
    ? CATALOG.filter(entry => allowedNames.has(entry.name))
    : CATALOG;
  const pool = base.concat(extraEntries(extraDefinitions, allowedNames));
  return pool
    .map(entry => ({ entry, score: scoreEntry(entry, text.toLowerCase(), tokens) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, max)
    .map(item => item.entry);
}

// 检索并激活：命中的前 N 个直接进入下一轮 tools 清单，模型下一轮就能调。
function searchAndActivate(query, limit, activeSet, allowedNames = null, extraDefinitions = null) {
  const active = activeSet instanceof Set ? activeSet : new Set();
  const text = String(query || '').trim();
  const max = clampLimit(limit, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
  if (!text) {
    return { activated: [], text: '缺少 query。请用中文描述你想做的事，例如「部署」「看屏幕」「查记忆」。' };
  }
  if (max === 0) {
    return { activated: [], text: 'limit=0：本次不激活任何工具。' };
  }
  const capacity = Math.max(0, ACTIVE_TOOL_MAX - active.size);
  if (capacity === 0) {
    return { activated: [], text: `本轮已激活 ${ACTIVE_TOOL_MAX} 个工具，达到上限；先把手头的工具用完再开新一轮。` };
  }
  const hits = search(text, Math.min(max, capacity), allowedNames, extraDefinitions)
    .filter(hit => !active.has(hit.name));
  if (!hits.length) {
    return {
      activated: [],
      text: `没有匹配到当前场景可用的新工具。现有分类：coding / research / device / world / learning / team / system / memory / forge。可换更具体的关键词，或直接用 tool_activate 指定工具名。`
    };
  }
  for (const hit of hits) active.add(hit.name);
  const lines = hits.map(hit => `- ${hit.name}（${hit.category}）：${hit.description.slice(0, 80)}`);
  return {
    activated: hits.map(hit => hit.name),
    text: `已按需加载 ${hits.length} 个工具，下一轮可直接调用：\n${lines.join('\n')}`
  };
}

// 精确激活：模型已经知道工具名时用，避免再检索一次。
function activateTools(names, activeSet, allowedNames = null, extraDefinitions = null) {
  const active = activeSet instanceof Set ? activeSet : new Set();
  const list = Array.isArray(names) ? names : (names == null ? [] : [names]);
  // 这里不按场景过滤：本场景没有的工具要报「当前场景不可用」，而不是混进「未知工具」
  const extras = extraEntries(extraDefinitions, null);
  const accepted = [];
  const unknown = [];
  const forbidden = [];
  const overLimit = [];
  for (const raw of list) {
    const name = String(raw == null ? '' : raw).trim();
    if (!name) continue;
    if (!CATALOG_BY_NAME.has(name) && !extras.some(entry => entry.name === name)) {
      unknown.push(name);
      continue;
    }
    // 当前场景（角色态 / 研究页 / AI 态）没有下发的工具不允许强行激活
    if (allowedNames instanceof Set && !allowedNames.has(name)) {
      forbidden.push(name);
      continue;
    }
    if (accepted.length >= ACTIVATE_MAX) break;
    if (!active.has(name) && active.size >= ACTIVE_TOOL_MAX) {
      overLimit.push(name);
      continue;
    }
    if (!accepted.includes(name)) accepted.push(name);
    active.add(name);
  }
  const parts = [];
  if (accepted.length) parts.push(`已加载：${accepted.join('、')}`);
  if (forbidden.length) parts.push(`当前场景不可用：${forbidden.join('、')}`);
  if (overLimit.length) parts.push(`已达单轮上限 ${ACTIVE_TOOL_MAX}，未加载：${overLimit.join('、')}`);
  if (unknown.length) parts.push(`未知工具：${unknown.join('、')}`);
  if (!accepted.length && !unknown.length && !forbidden.length && !overLimit.length) parts.push('没有收到有效的工具名。');
  return { activated: accepted, text: parts.join('；') };
}

const META_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'tool_search',
      description: '按意图查找并按需加载工具。常驻工具不够用时调用：用中文描述想做的事，系统会返回匹配工具并自动激活前几个，下一轮即可直接调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '想做的事，中文即可，例如「部署」「看屏幕」「查聊天记录」' },
          limit: { type: 'integer', description: `最多激活几个，默认 ${SEARCH_DEFAULT_LIMIT}，最大 ${SEARCH_MAX_LIMIT}` }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'tool_activate',
      description: '按工具名精确激活工具。已经知道工具名时使用；一次最多 12 个。',
      parameters: {
        type: 'object',
        properties: {
          names: {
            type: 'array',
            items: { type: 'string' },
            description: '要激活的工具名列表'
          }
        },
        required: ['names']
      }
    }
  }
];

module.exports = {
  CORE_TOOL_NAMES,
  META_TOOL_DEFINITIONS,
  coreToolNames,
  categoryOf,
  entryOf,
  search,
  searchAndActivate,
  activateTools,
  clampLimit
};
