'use strict';

// 🧠 人格剖面：用户只给设定时，模型不会「成为」角色，只会「理解」角色。
// 所以这里不产出台词样本，也不复述设定，而是从设定里推演出这个人的心理因果：
// 她真正想要什么、最怕什么、怎么保护自己、性格在行为上怎么显形、什么会让她失控。
// 生成是 best-effort：失败一律返回 null，调用方退回原始背景设定，绝不影响对话。

const crypto = require('crypto');

const VERSION = 1;
const MAX_SOURCE = 4000; // 背景原文参与推演时的截断上限，避免长设定把额度吃光

const TEXT_KEYS = [
  ['essence', 60],
  ['desire', 40],
  ['fear', 40],
  ['softSpot', 48],
  ['readUser', 48]
];
const LIST_KEYS = [
  ['defense', 30, 3],
  ['behavior', 44, 4],
  ['voice', 26, 3],
  ['avoid', 30, 3]
];

function clampText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// 设定指纹：设定没变就不重复生成；任何一项变了都要重推
function sourceHash(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const raw = [cfg.name, cfg.age, cfg.personality, cfg.background, cfg.targetRelationship]
    .map((v) => String(v == null ? '' : v))
    .join('\u0001');
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

// 外部来的结构一律先过白名单与长度：多余字段丢弃，空值丢弃，重名去重
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const profile = { version: VERSION };
  let material = 0;

  for (const [key, max] of TEXT_KEYS) {
    const text = clampText(raw[key], max);
    profile[key] = text;
    if (text) material += 1;
  }

  for (const [key, max, cap] of LIST_KEYS) {
    const seen = new Set();
    const list = [];
    if (Array.isArray(raw[key])) {
      for (const item of raw[key]) {
        const text = clampText(item, max);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        list.push(text);
        if (list.length >= cap) break;
      }
    }
    profile[key] = list;
    material += list.length;
  }

  // 一条可用信息都没有就当生成失败，别往档案里塞空壳
  if (material < 2) return null;
  return profile;
}

// 剖面在提示词里只占一小段：它是理解用的底稿，不是台词表。
// 明确禁止复述条目，否则模型会把人设念一遍。
function profilePrompt(profile) {
  const p = normalizeProfile(profile);
  if (!p) return '';
  const lines = ['【你这个人（推演结果，只用于理解，不是台词）】'];
  const push = (label, value) => {
    if (value) lines.push(`- ${label}：${value}`);
  };
  push('她是什么样的人', p.essence);
  push('她真正想要的', p.desire);
  push('她最怕的', p.fear);
  push('她怎么保护自己', p.defense.join('；'));
  push('性格在行为上的显形', p.behavior.join('；'));
  push('会让她失控或软化的', p.softSpot);
  push('说话习惯', p.voice.join('；'));
  push('不要这样演', p.avoid.join('；'));
  push('她怎么解释用户的话', p.readUser);
  lines.push('请据此预测她此刻会说什么、做什么。不要复述上面的条目，不要总结人设，也不要解释你在扮演。');
  return lines.join('\n');
}

function parseJsonLoose(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function buildInferencePrompt(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const background = String(cfg.background || '').slice(0, MAX_SOURCE);
  return `你是一个角色心理推演器。下面是用户提供的角色设定。你不写台词、不写示例对话，只推演这个人的心理结构。

【角色名】${clampText(cfg.name, 40) || '未命名'}
【年龄】${clampText(cfg.age, 8) || '未给出'}
【性格标签】${clampText(cfg.personality, 40) || '未给出'}
【用户期望的关系】${clampText(cfg.targetRelationship, 20) || '未给出'}
【背景设定】
${background || '（未给出，请只依据性格标签推演）'}

要求：
1. 从设定反推成一个闭合的心理结构：她真正想要什么、最怕什么、用什么方式保护自己。
2. 设定若是抽象或自相矛盾的（例如「既是 A 又是非 A」「纯粹矛盾本身」），不要复述这些词，而要推演出这种结构在现实中会长成什么样的人。允许极端、病态、不自洽，由设定自己决定，不许和稀泥成「矛盾又温柔」。
3. behavior 必须写具体行为，不写形容词：她在什么情境下会做什么，让人一眼能想象出画面。
4. 每条都短，说人话；禁止「复杂」「矛盾」「立体」「更有层次」这类空词。
5. defense / behavior / voice / avoid 各是字符串数组，其余是字符串。

只输出一行 JSON，不要任何其他内容：
{"essence":"一句话说清她是什么人","desire":"她真正想要什么","fear":"她最怕什么","defense":["她保护自己的具体方式"],"behavior":["性格在行为上的具体显形"],"softSpot":"什么会让她失控或软化","voice":["说话习惯"],"avoid":["不要这样演"],"readUser":"她怎么解释用户说的话"}`;
}

// 生成剖面：成功返回 { profile, meta }，失败返回 null（调用方继续用原始设定）
async function buildProfile({ unifiedAPI, characterConfig, callSite = 'personaProfile' } = {}) {
  if (!unifiedAPI || typeof unifiedAPI.callAPI !== 'function') return null;
  const cfg = characterConfig && typeof characterConfig === 'object' ? characterConfig : {};
  // 什么设定都没有就不推了，推出来也只能是模板套话
  if (!cfg.personality && !cfg.background) return null;

  let raw;
  try {
    const result = await unifiedAPI.callAPI(
      [{ role: 'user', content: buildInferencePrompt(cfg) }],
      null,
      // 推理型模型会先花掉一部分额度在 reasoning 上，留 2200 才能保证 JSON 不被截断
      { callSite, maxTokens: 2200 }
    );
    raw = result?.choices?.[0]?.message?.content || '';
  } catch (error) {
    console.warn('[人格剖面] 推演失败（不影响对话）:', error.message);
    return null;
  }

  const profile = normalizeProfile(parseJsonLoose(raw));
  if (!profile) {
    console.warn('[人格剖面] 返回无法解析，跳过本轮');
    return null;
  }
  const model = typeof unifiedAPI.getCurrentAPIName === 'function'
    ? String(unifiedAPI.getCurrentAPIName() || '').slice(0, 40)
    : '';
  return {
    profile,
    meta: { version: VERSION, at: Date.now(), model, sourceHash: sourceHash(cfg) }
  };
}

module.exports = {
  VERSION,
  sourceHash,
  normalizeProfile,
  profilePrompt,
  buildInferencePrompt,
  buildProfile
};
