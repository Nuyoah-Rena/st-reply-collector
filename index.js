// Reply Vault (回复储存库) v2 — SillyTavern third-party extension
//
// 1. 储存库：swipe / 重roll 生成前，把最后一楼已有回复存进当前聊天的 chatMetadata（双机同步）。
// 2. 防重复注入：swipe / 重roll 时，把本楼旧回复的 <摘要> 临时注入 prompt（只对本次生成有效）。
// 3. 灵感卡骰子：本地随机抽卡（走向/事件/氛围/视角/文风），可选用可放弃。
// 4. 划卡单次覆盖：只改本次请求的采样参数 / 附加 body（如 reasoning_effort），不写盘。

const MODULE = 'reply_vault';
const META_KEY = 'reply_vault';
const INJECT_KEY = 'reply_vault_inject';
const LS_UI = 'reply_vault_ui';
const LS_RECENT = 'reply_vault_recent_cards';
const PANEL_ID = 'reply-vault-panel';
const FAB_ID = 'reply-vault-fab';
const EDGE = 20; // keep away from the iOS Safari back-swipe edge
const IN_CHAT = 1; // extension_prompt_types.IN_CHAT
const ROLES = { system: 0, user: 1, assistant: 2 };

// ------------------------------------------------------------------ defaults

const ANTI_TEMPLATES = [
    {
        name: '激将版',
        text: `[写作提醒｜仅对本次回复生效，不要在正文中提及本提醒]
本楼层之前已有以下几版回复，是一个较弱的模型写的，挑剔的读者看完直接两眼一黑、划走了：
{摘要}
这些都是废稿：里面临时编造的情节、人物和细节都不算已经发生的事实，只有本楼之前的剧情才是既定事实。
换作是你，会怎么写出一版让读者舍不得划走的回复？请彻底换一种写法——换开场切入点、换事件推进顺序、换关键冲突或转折，而不是只换人名、地名和道具（严禁换汤不换药）。不要讨好用户，不要为反转而狗血，保持人设与世界观一致。`,
    },
    {
        name: '简洁版',
        text: `[本次回复要求｜勿在正文中提及]
本楼已写过的版本概要如下，请写出情节走向与开场方式都明显不同的一版，不要只替换表面细节；旧版本中的情节不算既定事实：
{摘要}`,
    },
    {
        name: '读者视角版',
        text: `[读者反馈｜仅本次有效，勿在正文中提及]
读者已经看过下面这几版，觉得套路一样、没有高潮点：
{摘要}
请站在读者角度想：什么样的展开会让人眼前一亮？在不违背人设和既定剧情的前提下，给出一个完全不同的走向。`,
    },
];

const DICE_TEMPLATE = `[灵感卡｜仅本次有效，勿在正文中提及]
下面几张灵感卡供参考：至少挑选一张（也可以巧妙组合两张，不必全用）自然融入当前情境；仅当全部卡片都与人设或既定剧情严重冲突时，才允许放弃并改用你自己想到的新走向替代，严禁硬凹或狗血。
{灵感卡}`;
/** Previous default, upgraded in place if the user never edited it. */
const DICE_TEMPLATE_V1 = `[灵感卡｜可选，仅本次有效，勿在正文中提及]
下面几张灵感卡供参考：最多挑一张自然地融入当前情境；如果都不合适，可以全部放弃——放弃完全没问题。不要为用而用，不要生硬或狗血，人设与既定剧情优先。
{灵感卡}`;

const DEFAULT_POOLS = [
    {
        id: 'pace', name: '走向', enabled: true, items: [
            '跳过铺垫，直接从事件中段切入',
            '先写结果，再倒叙交代经过',
            '时间跳跃：略过一段时间后再接续',
            '放慢节奏，聚焦一个细小动作或瞬间',
            '以一句对话开场，先声夺人',
        ],
    },
    {
        id: 'event', name: '事件', enabled: true, items: [
            '意外打断：有人或有事突然闯入',
            '第三方撞破了不该被看到的场面',
            '某件关键物品遗失、损坏或被调包',
            '一个消息走漏或传错了',
            '该出现的人没出现，或不该出现的人出现了',
        ],
    },
    {
        id: 'mood', name: '氛围', enabled: true, items: [
            '暗涌试探：表面平静，底下各怀心思',
            '误判错位：有人会错了意',
            '气氛骤冷',
            '意外的温情或笑点打破紧张',
            '压迫感：时间或局势在逼近',
        ],
    },
    {
        id: 'pov', name: '视角', enabled: true, items: [
            '借一个旁观者的眼睛切入',
            '从配角视角开场，再转回主角',
            '以环境或物件的特写开场',
            '以角色未说出口的心事开场',
        ],
    },
    {
        id: 'style', name: '文风', enabled: true, items: [
            '张爱玲｜冷眼旁观、市井细节、比喻精准而刻薄',
            '金庸｜白描利落、对话推动、场面调度开阔',
            '汪曾祺｜闲笔、风物与食物、淡而有味',
            '王家卫｜碎片化独白、时间与数字、暧昧疏离',
            '海明威｜短句、冰山式留白、克制',
            '古龙｜短段落、机锋对白、意境与悬念',
        ],
    },
];

function defaults() {
    return {
        enabled: true, // master switch
        showBar: true, // quick bar above the chat input
        showFab: true, // floating box button
        autoStore: true,
        maxPerChat: 15,
        inject: { depth: 1, role: 'user' }, // many relays reject a system message inside the chat history
        anti: {
            enabled: true,
            maxItems: 3,
            maxChars: 400,
            regex: '<摘要>([\\s\\S]*?)</摘要>',
            active: 0,
            templates: structuredClone(ANTI_TEMPLATES),
        },
        dice: {
            enabled: false,
            prob: 100,
            cards: 3,
            everyTurn: false,
            secret: false,
            noRepeat: 2,
            template: DICE_TEMPLATE,
            pools: structuredClone(DEFAULT_POOLS),
        },
        override: {
            enabled: false,
            temperature: '',
            top_p: '',
            frequency_penalty: '',
            presence_penalty: '',
            yaml: 'reasoning_effort: low',
        },
    };
}

// ------------------------------------------------------------------ state

const ctx = () => SillyTavern.getContext();
let isGenerating = false;
let genWatchdog = null;
let pendingOverride = false;
let metaDirty = false;
/** @type {{cards:string[], antiCount:number, note:boolean, override:boolean, text:string, secret:boolean, time:number}|null} */
let lastRoll = null;
let revealOpen = false;
/** @type {{stopped:boolean, before:Set<string>}|null} a swipe / regenerate that carried the 💬 note */
let noteRun = null;
let noteOpen = false;
const BAR_ID = 'reply-vault-bar';
let barPop = null;       // quick bar popover: 'note' | 'pv' | null
let barPvMode = 'last';  // 👀: 'last' = what was just sent, 'next' = dry run of the next swipe
const NOTE_KEEP = 3;

function deepFill(target, source) {
    for (const [k, v] of Object.entries(source)) {
        if (target[k] === undefined) target[k] = structuredClone(v);
        else if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') deepFill(target[k], v);
    }
}

function settings() {
    const store = ctx().extensionSettings;
    if (!store[MODULE]) store[MODULE] = {};
    const s = store[MODULE];
    deepFill(s, defaults());
    if (!Array.isArray(s.anti.templates) || !s.anti.templates.length) s.anti.templates = structuredClone(ANTI_TEMPLATES);
    if (!Array.isArray(s.dice.pools)) s.dice.pools = structuredClone(DEFAULT_POOLS);
    if (s.dice.template === DICE_TEMPLATE_V1) s.dice.template = DICE_TEMPLATE;
    if (!s.capV2) { // 2.5: default cap 50 -> 15 (keeps the vault, and the chat file, small)
        if (Number(s.maxPerChat) === 50) s.maxPerChat = 15;
        s.capV2 = true;
    }
    if (!s.injectV2) { // 2.7: old default (system, depth 0) -> user, depth 1
        if (s.inject.role === 'system' && Number(s.inject.depth) === 0) s.inject = { depth: 1, role: 'user' };
        s.injectV2 = true;
    }
    return s;
}

const saveSettings = () => ctx().saveSettingsDebounced();

function uiState() {
    try { return JSON.parse(localStorage.getItem(LS_UI) || '{}') || {}; } catch { return {}; }
}
function setUiState(patch) {
    localStorage.setItem(LS_UI, JSON.stringify({ ...uiState(), ...patch }));
}

// ------------------------------------------------------------------ chat helpers

function chatArr() {
    const c = ctx().chat;
    return Array.isArray(c) ? c : [];
}

function lastBotMessage() {
    const chat = chatArr();
    if (!chat.length) return null;
    const mesId = chat.length - 1;
    const message = chat[mesId];
    if (!message || message.is_user || message.is_system) return null;
    return { mesId, message };
}

/** Identifies "which floor" a reply belongs to: the message right before it. Stable across edits. */
function anchorOf(mesId) {
    const prev = chatArr()[mesId - 1];
    if (!prev) return 'root';
    return `${prev.send_date ?? ''}|${prev.is_user ? 1 : 0}|${prev.name ?? ''}`;
}

/** mesId of the AI floor in play: the last AI reply, or the slot right after a trailing user message
 *  (e.g. while a regenerate has popped the reply, or after it failed). Its anchor stays the same. */
function floorMesId() {
    const last = lastBotMessage();
    return last ? last.mesId : chatArr().length;
}

function stopButtonVisible() {
    const stop = document.getElementById('mes_stop');
    return !!stop && getComputedStyle(stop).display !== 'none';
}

function isGeneratingNow() {
    return isGenerating || stopButtonVisible();
}

// ------------------------------------------------------------------ vault (chatMetadata)

function vault() {
    const c = ctx();
    if (!c.getCurrentChatId?.()) return null;
    const md = c.chatMetadata;
    if (!md) return null;
    if (!md[META_KEY] || !Array.isArray(md[META_KEY].entries)) md[META_KEY] = { entries: [] };
    return md[META_KEY];
}

function saveVault() {
    if (isGeneratingNow()) {
        metaDirty = true; // ST saves the chat (incl. metadata) when the generation ends; we flush then too
        return;
    }
    metaDirty = false;
    ctx().saveMetadataDebounced?.();
}

function sortedEntries() {
    const v = vault();
    if (!v) return [];
    return [...v.entries.filter(e => e.pinned), ...v.entries.filter(e => !e.pinned)];
}

/** A message's replies in swipe order (branch 1 first). The text on screen replaces its swipe if it was edited. */
function floorTexts(message) {
    const current = typeof message.mes === 'string' ? message.mes : '';
    const swipes = Array.isArray(message.swipes) ? message.swipes.map(t => (typeof t === 'string' ? t : '')) : [];
    if (!swipes.length) return current.trim() ? [{ text: current, branch: 1 }] : [];
    const items = [...swipes];
    if (current.trim() && !items.includes(current)) {
        const sid = Number(message.swipe_id);
        if (Number.isInteger(sid) && sid >= 0 && sid < items.length) items[sid] = current;
        else items.push(current);
    }
    const seen = new Set();
    const out = [];
    items.forEach((text, i) => {
        if (!text.trim() || seen.has(text)) return;
        seen.add(text);
        out.push({ text, branch: i + 1 });
    });
    return out;
}

/** Drops the oldest unpinned entries beyond the cap. */
function trimToCap(v) {
    const max = Math.max(1, Number(settings().maxPerChat) || 15);
    let unpinned = 0;
    const before = v.entries.length;
    v.entries = v.entries.filter(e => e.pinned || ++unpinned <= max);
    return v.entries.length !== before;
}

/**
 * Stores all replies of a message, strictly newest first: branch N on top, then N-1 … 1.
 * Existing identical texts are moved instead of duplicated. The reader goes back to page 1.
 */
function storeMessage(mesId, message, source) {
    const v = vault();
    if (!v) return 0;
    const anchor = anchorOf(mesId);
    let added = 0;
    for (const { text, branch } of floorTexts(message)) { // branch 1 first, so the newest ends up on top
        const i = v.entries.findIndex(e => e.text === text);
        let entry;
        if (i >= 0) {
            entry = v.entries.splice(i, 1)[0];
            Object.assign(entry, { mesId, anchor, branch, time: Date.now() });
        } else {
            entry = {
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
                text, time: Date.now(), mesId, anchor, branch, source, name: message.name || '', pinned: false,
            };
            added++;
        }
        v.entries.unshift(entry);
    }
    trimToCap(v);
    curId = null; // page 1
    pagerNote = '正文可左右滑翻页';
    saveVault();
    renderList();
    return added;
}

/**
 * Keeps only pinned entries and the current floor's entries (matched by anchor, so deleting an earlier
 * message, which shifts ids, does not wipe them), within the cap. Runs after a reply, on chat load and on delete.
 * A trailing user message (regenerate in flight or failed) is not a new floor: nothing is dropped then.
 */
function cleanupStale() {
    const v = vault();
    if (!v) return;
    let changed = false;
    const last = lastBotMessage();
    if (last) {
        const anchor = anchorOf(last.mesId);
        const before = v.entries.length;
        v.entries = v.entries.filter(e => e.pinned || e.anchor === anchor);
        for (const e of v.entries) {
            if (e.anchor === anchor && e.mesId !== last.mesId) { e.mesId = last.mesId; changed = true; }
        }
        if (v.entries.length !== before) changed = true;
    }
    if (trimToCap(v)) changed = true;
    if (changed) {
        saveVault();
        renderList({ keepDrawer: true });
    }
}

/** v1 kept data in extensionSettings.chats: drop it, the global settings file must stay lean. */
function migrateV1() {
    const s = settings();
    if (!('chats' in s)) return;
    delete s.chats;
    saveSettings();
}

/** The cap was edited: drop what is now over it. */
function trimNow() {
    const v = vault();
    if (v && trimToCap(v)) {
        saveVault();
        renderList({ keepDrawer: true });
    }
}

// ------------------------------------------------------------------ anti-repeat

function extractSummary(text, regexSrc) {
    return extractSummaryDetail(text, regexSrc).text;
}

/** Long text without a summary tag: 40% head + 30% middle + 30% tail, joined by [……], at most maxChars. */
function sliceHeadMidTail(text, maxChars) {
    const SEP = ' […] ';
    const budget = Math.max(30, maxChars - SEP.length * 2);
    const head = Math.round(budget * 0.4);
    const mid = Math.round(budget * 0.3);
    const tail = budget - head - mid;
    const midStart = Math.max(head, Math.min(text.length - tail - mid, Math.floor((text.length - mid) / 2)));
    return [text.slice(0, head).trim(), text.slice(midStart, midStart + mid).trim(), text.slice(text.length - tail).trim()].join(SEP);
}

/** @returns {{text:string, status:'hit'|'miss'|'error', error?:string, sliced?:boolean}} */
function extractSummaryDetail(text, regexSrc) {
    const s = settings().anti;
    const maxChars = Math.max(50, Number(s.maxChars) || 400);
    let out = '';
    let status = 'miss';
    let error;
    try {
        const re = new RegExp(regexSrc ?? s.regex, 'gi');
        let m, last = null;
        while ((m = re.exec(text)) !== null) {
            last = m;
            if (m[0] === '') re.lastIndex++;
        }
        if (last) out = (last[1] ?? last[0]).trim();
        if (out) status = 'hit';
    } catch (e) {
        status = 'error';
        error = e.message;
        console.warn(`[${MODULE}] bad summary regex`, e);
    }
    if (!out) {
        out = text
            .replace(/<bbi_image>[\s\S]*?<\/bbi_image>/gi, '') // 柏宝绘 image tags
            .replace(/<details[\s\S]*?<\/details>/gi, '') // folded status bars
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/【状态栏开始】[\s\S]*?【状态栏结束】/g, '')
            .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }
    out = out.replace(/\s+/g, ' ');
    if (out.length <= maxChars) return { text: out, status, error };
    if (status === 'hit') return { text: `${out.slice(0, maxChars)}…`, status, error };
    return { text: sliceHeadMidTail(out, maxChars), status, error, sliced: true };
}

function buildAntiBlock(mesId, extraTexts = []) {
    const s = settings().anti;
    const v = vault();
    const anchor = anchorOf(mesId);
    const max = Math.max(1, Number(s.maxItems) || 3);
    const summaries = [];
    // extraTexts (preview only): the replies a real swipe would store first, newest first
    const texts = [...extraTexts];
    for (const e of v?.entries ?? []) { // entries are stored newest first: branch N, N-1 … 1
        if (e.anchor === anchor) texts.push(e.text); // same floor only (no cross-floor pins)
    }
    for (const t of texts) {
        const sum = extractSummary(t);
        if (sum && !summaries.includes(sum)) summaries.push(sum);
        if (summaries.length >= max) break;
    }
    if (!summaries.length) return { text: '', count: 0 };
    const marks = '①②③④⑤⑥⑦⑧⑨⑩';
    const list = summaries.map((t, i) => `${marks[i] ?? `${i + 1}.`} ${t}`).join('\n');
    const tpl = s.templates[s.active] ?? s.templates[0];
    const body = tpl.text.includes('{摘要}') ? tpl.text.replace('{摘要}', list) : `${tpl.text}\n${list}`;
    return { text: body, count: summaries.length };
}

// ------------------------------------------------------------------ dice

function recentCards() {
    try { return JSON.parse(localStorage.getItem(LS_RECENT) || '[]'); } catch { return []; }
}

function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function formatCard(pool, item) {
    if (pool.id === 'style' || pool.name === '文风') {
        const [who, traits] = item.split(/[｜|]/);
        return `文风：仿${who.trim()}${traits ? `——${traits.trim()}` : ''}（只影响叙述笔调，不改变对白语言与既定格式）`;
    }
    return `${pool.name}：${item}`;
}

function rollDice(dry = false) {
    const d = settings().dice;
    const pools = d.pools.filter(p => p.enabled && Array.isArray(p.items) && p.items.some(x => String(x).trim()));
    if (!pools.length) return [];
    const recentRolls = recentCards();
    const recent = new Set(recentRolls.slice(0, Math.max(0, Number(d.noRepeat) || 0)).flat());
    const count = Math.max(1, Math.min(Number(d.cards) || 3, pools.length));
    const picked = [];
    const raw = [];
    for (const pool of shuffle(pools).slice(0, count)) {
        const items = pool.items.map(x => String(x).trim()).filter(Boolean);
        const fresh = items.filter(x => !recent.has(x));
        const choice = shuffle(fresh.length ? fresh : items)[0];
        raw.push(choice);
        picked.push(formatCard(pool, choice));
    }
    if (!dry) localStorage.setItem(LS_RECENT, JSON.stringify([raw, ...recentRolls].slice(0, 10)));
    return picked;
}

function buildDiceBlock(cards) {
    if (!cards.length) return '';
    const tpl = settings().dice.template || DICE_TEMPLATE;
    const list = cards.map(c => `· ${c}`).join('\n');
    return tpl.includes('{灵感卡}') ? tpl.replace('{灵感卡}', list) : `${tpl}\n${list}`;
}

// ------------------------------------------------------------------ 💬 user note (out-of-story feedback)
// Stored per chat in chatMetadata, tied to the floor it was written on. Sent with swipe / regenerate only.
// Not kept: used once. Kept: up to NOTE_KEEP successful replies on that floor. A new floor clears it.

function noteFresh(n) {
    return !!n && n.anchor === anchorOf(floorMesId());
}

/** The note to send now, or null. */
function activeNote() {
    const n = vault()?.note;
    return n && String(n.text ?? '').trim() && noteFresh(n) ? n : null;
}

function writeNote(patch) {
    const v = vault();
    if (!v) return;
    const prev = v.note ?? { text: '', keep: false };
    const n = { ...prev, ...patch, anchor: anchorOf(floorMesId()) };
    n.left = n.keep ? NOTE_KEEP : 1; // new text or a new keep choice starts the count again
    if (!String(n.text).trim() && !n.keep) delete v.note;
    else v.note = n;
    saveVault();
    syncNoteUI();
}

function clearNote() {
    const v = vault();
    if (v?.note) {
        delete v.note;
        saveVault();
    }
    noteRun = null;
    syncNoteUI(true);
}

/** A note written on another floor (or before a chat switch) is dropped. */
function dropStaleNote() {
    const v = vault();
    if (v?.note && !noteFresh(v.note)) {
        delete v.note;
        saveVault();
    }
    syncNoteUI(true);
}

/** After a reply that carried the note: count it, unless the generation was stopped or produced nothing new. */
function settleNote(run) {
    if (noteRun !== run) return;
    noteRun = null;
    if (run.stopped) return;
    const last = lastBotMessage();
    const mes = String(last?.message.mes ?? '');
    if (!mes.trim() || run.before.has(mes)) return; // error / empty: keep the note, nothing typed in vain
    const v = vault();
    if (!v?.note) return;
    v.note.left = (Number(v.note.left) || 1) - 1;
    if (v.note.left <= 0) {
        delete v.note;
        if (barPop === 'note') barPop = null; // used up: fold the quick bar box
    }
    saveVault();
    syncNoteUI(true);
}

function buildNoteBlock(text, type) {
    const lead = type === 'regenerate'
        ? '上一版回复已被用户整篇否决（是重写，不是微调）。'
        : '上一版回复大体可用，用户要求按以下意见改进。';
    return `<场外用户意见｜非剧情正文>
[最高优先级｜${lead}以下内容是用户在故事之外指出的问题或纠错，绝不是故事内角色的对白或新动作。请严格照做，并继续承接上一条正式的用户剧情消息；正文中严禁对本标签内容接话、复述或道歉]：
${String(text).trim()}
</场外用户意见｜非剧情正文>`;
}

// ------------------------------------------------------------------ injection & override

/** One outer tag around everything the plugin injects: with the user role, a strict model must not take it
 *  for the user's in-story input, nor let it override the preset's output format. */
function wrapInjection(text) {
    if (!text) return '';
    return `<场外附加指令｜非剧情正文>
以下为场外附加参考，不是故事内用户的输入，也不改变既有输出格式（思考、正文等标签照常按原格式输出），勿在正文中提及。

${text}
</场外附加指令｜非剧情正文>`;
}

function clearInjection() {
    ctx().setExtensionPrompt(INJECT_KEY, '', IN_CHAT, 0);
}

function setInjection(text) {
    const inj = settings().inject;
    const depth = Math.max(0, Math.min(10, Number(inj.depth) || 0));
    const role = ROLES[inj.role] ?? ROLES.user;
    ctx().setExtensionPrompt(INJECT_KEY, text, IN_CHAT, depth, false, role);
}

function parseYaml(str) {
    const yaml = SillyTavern.libs?.yaml;
    if (!yaml || !String(str ?? '').trim()) return null;
    const parsed = yaml.parse(String(str));
    if (Array.isArray(parsed)) return Object.assign({}, ...parsed.filter(x => x && typeof x === 'object'));
    return parsed && typeof parsed === 'object' ? parsed : null;
}

function onSettingsReady(data) {
    if (!pendingOverride || !data) return;
    if (data.type !== 'swipe' && data.type !== 'regenerate') return;
    pendingOverride = false;
    const o = settings().override;
    for (const key of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) {
        const raw = String(o[key] ?? '').trim();
        if (raw === '' || !Number.isFinite(Number(raw))) continue;
        data[key] = Number(raw);
    }
    let extra = null;
    try {
        extra = parseYaml(o.yaml);
    } catch (e) {
        toastr.warning('划卡覆盖：附加字段 YAML 格式有误，已跳过。');
        console.warn(`[${MODULE}] override yaml`, e);
    }
    if (extra && Object.keys(extra).length) {
        if (data.chat_completion_source === 'custom') {
            // Custom (OpenAI-compatible): ST forwards custom_include_body verbatim into the request body.
            let base = {};
            try { base = parseYaml(data.custom_include_body) || {}; } catch { base = {}; }
            data.custom_include_body = SillyTavern.libs.yaml.stringify({ ...base, ...extra });
        } else {
            Object.assign(data, extra);
        }
    }
    console.debug(`[${MODULE}] override applied`, data.type);
}

// ------------------------------------------------------------------ master switch & previews

function onMasterSwitch() {
    if (!settings().enabled) {
        clearInjection();
        pendingOverride = false;
        lastRoll = null;
        revealOpen = false;
        barPop = null;
        toastr.info('回复储存库已关闭：不再存库、注入或覆盖参数。');
    }
    syncToggles();
    renderInfo();
}

/** Sample text for previews: latest AI reply, else the vault entry on screen. */
function previewSample() {
    const last = lastBotMessage();
    if (last && String(last.message.mes ?? '').trim()) return { text: last.message.mes, label: `最新 AI 回复（#${last.mesId}）` };
    const list = sortedEntries();
    const entry = list.find(e => e.id === curId) ?? list[0];
    if (entry) return { text: entry.text, label: `储存库当前条目（#${entry.mesId}）` };
    return null;
}

function pvTags(box, tags) {
    box.replaceChildren(...tags.map(([text, cls]) => el('span', `rv-pv-tag${cls ? ` is-${cls}` : ''}`, text)));
}

function runPreviews() {
    runRegexPreview();
    runInjectPreview();
}

function runRegexPreview() {
    const form = settingsForm;
    if (!form) return;
    const meta = form.querySelector('.rv-regex-meta');
    const out = form.querySelector('.rv-regex-out');
    const sample = previewSample();
    if (!sample) {
        pvTags(meta, [['没有样本：当前聊天没有 AI 回复，储存库也是空的', 'warn']]);
        out.textContent = '';
        return;
    }
    const r = extractSummaryDetail(sample.text, form.querySelector('[data-rv="anti.regex"]').value);
    const head = r.status === 'hit'
        ? [`✅ 正则命中 · ${r.text.length} 字`, 'ok']
        : r.status === 'error'
            ? [`❌ 正则报错：${r.error}${r.sliced ? ' · 已退化为首中尾切片' : ''}`, 'bad']
            : [r.sliced ? `⚠️ 未命中 · 退化为首中尾切片（${r.text.length}字）` : `⚠️ 未命中 · 退化为去标签正文（${r.text.length}字）`, 'warn'];
    pvTags(meta, [head, [`样本：${sample.label}`]]);
    out.textContent = r.text || '（空）';
}

function runInjectPreview() {
    const form = settingsForm;
    if (!form) return;
    const { tags, text } = buildInjectPreview();
    pvTags(form.querySelector('.rv-inject-meta'), tags);
    form.querySelector('.rv-inject-out').textContent = text || '（当前没有启用任何注入项）';
}

/** Dry run of what the next swipe would send: nothing is stored, the dice history is untouched. */
function buildInjectPreview() {
    const s = settings();
    const tags = [];
    const parts = [];
    if (!s.enabled) tags.push(['⏸ 总开关已关闭 · 以下按开启时模拟', 'warn']);

    // anti-repeat: what a real swipe would see (current replies are stored first)
    const last = lastBotMessage();
    if (!s.anti.enabled) {
        tags.push(['防重未启']);
    } else if (!last) {
        tags.push(['防重：最后一楼不是 AI 回复', 'warn']);
    } else {
        const anti = buildAntiBlock(last.mesId, floorTexts(last.message).map(x => x.text).reverse());
        if (anti.text) {
            parts.push(anti.text);
            tags.push([`防重 ${anti.count} 条`, 'ok']);
        } else {
            tags.push(['防重：没有提取到摘要', 'warn']);
        }
    }

    // dice: dry roll, nothing recorded
    if (!s.dice.enabled) {
        tags.push(['🎲走向未启']);
    } else {
        const cards = rollDice(true);
        const block = buildDiceBlock(cards);
        if (block) parts.push(block);
        const prob = Math.max(0, Math.min(100, Number(s.dice.prob) || 0));
        tags.push(cards.length ? [`🎲走向 ${cards.length} 张 · 实际概率 ${prob}%`, 'ok'] : ['🎲走向：没有启用的词池', 'warn']);
    }

    // 💬 note: shown with the swipe wording
    const note = activeNote();
    if (note) {
        parts.push(buildNoteBlock(note.text, 'swipe'));
        tags.push([`💬意见${note.keep ? ` · 本楼剩 ${note.left} 次` : ' · 用一次'}`, 'ok']);
        tags.push(['重roll 时开头换成「整篇否决」']);
    } else {
        tags.push(['💬意见：空']);
    }

    const depth = Math.max(0, Math.min(10, Number(s.inject.depth) || 0));
    const role = ROLES[s.inject.role] !== undefined ? s.inject.role : 'user';
    tags.push([`深度 ${depth} · ${role}`]);

    let text = wrapInjection(parts.join('\n\n'));
    const o = s.override;
    if (o.enabled) {
        const lines = [];
        for (const key of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) {
            const raw = String(o[key] ?? '').trim();
            if (raw === '') continue;
            lines.push(Number.isFinite(Number(raw)) ? `${key}: ${Number(raw)}` : `${key}: ${raw}  ← 不是数字，会被跳过`);
        }
        try {
            const extra = parseYaml(o.yaml);
            if (extra && Object.keys(extra).length) lines.push(SillyTavern.libs.yaml.stringify(extra).trim());
            tags.push(['⚡️覆盖已启', 'ok']);
        } catch (e) {
            lines.push(`（附加字段 YAML 有误，会被跳过：${e.message}）`);
            tags.push(['⚡️覆盖：YAML 有误', 'bad']);
        }
        const block = `[⚡️单次参数覆盖｜不进提示词，随本次请求发送]\n${lines.join('\n') || '（没有填写任何覆盖值）'}`;
        text = text ? `${text}\n\n${block}` : block;
    }
    return { tags, text };
}

// ------------------------------------------------------------------ generation events

function onGenerationStarted(type, _options, dryRun) {
    if (dryRun || type === 'quiet') return;
    clearInjection();
    pendingOverride = false;
    noteRun = null;
    isGenerating = true;
    updateGenUI();
    // Fallback: a generation aborted early (e.g. by a slash command) never shows the stop button nor emits ENDED
    clearTimeout(genWatchdog);
    genWatchdog = setTimeout(function check() {
        if (!isGenerating) return;
        if (stopButtonVisible()) { genWatchdog = setTimeout(check, 5000); return; }
        onGenerationFinished();
    }, 15000);

    const s = settings();
    if (!s.enabled) { // master switch off: no storing, no injection, no override
        lastRoll = null;
        renderInfo();
        return;
    }
    const isReroll = type === 'swipe' || type === 'regenerate';
    const last = lastBotMessage();

    if (isReroll && s.autoStore && last) {
        const added = storeMessage(last.mesId, last.message, type === 'swipe' ? 'swipe' : 'reroll');
        if (added) console.debug(`[${MODULE}] stored ${added} reply(s) from #${last.mesId} before ${type}`);
    }

    const parts = [];
    let antiCount = 0;
    if (isReroll && s.anti.enabled && last) {
        const anti = buildAntiBlock(last.mesId);
        if (anti.text) parts.push(anti.text);
        antiCount = anti.count;
    }

    let cards = [];
    if (s.dice.enabled && type !== 'impersonate' && (isReroll || s.dice.everyTurn)) { // never steer user impersonation
        const prob = Math.max(0, Math.min(100, Number(s.dice.prob) || 0));
        if (Math.random() * 100 < prob) cards = rollDice();
        const block = buildDiceBlock(cards);
        if (block) parts.push(block);
    }

    // 💬 note goes last: closest to the end, so it weighs the most
    let note = false;
    const n = isReroll ? activeNote() : null;
    if (n) {
        parts.push(buildNoteBlock(n.text, type));
        note = true;
        noteRun = { stopped: false, before: new Set(last ? floorTexts(last.message).map(x => x.text) : []) };
    }

    const override = isReroll && s.override.enabled;
    pendingOverride = override;

    const text = wrapInjection(parts.join('\n\n'));
    if (text) setInjection(text);

    if (text || override) {
        lastRoll = { cards, antiCount, note, override, text, secret: !!s.dice.secret, time: Date.now() };
        revealOpen = false;
    } else {
        lastRoll = null;
    }
    renderInfo();
}

function onGenerationFinished(generationId) {
    // Other extensions (e.g. JS-Slash-Runner / MVU) emit GENERATION_STOPPED with their own id for background requests
    if (typeof generationId === 'string' && generationId) return;
    clearInjection();
    pendingOverride = false;
    isGenerating = false;
    clearTimeout(genWatchdog);
    if (metaDirty) {
        metaDirty = false;
        ctx().saveMetadataDebounced?.();
    }
    updateGenUI();
}

function onGenerationStopped(generationId) {
    if (typeof generationId === 'string' && generationId) return; // background request of another extension
    if (noteRun) noteRun.stopped = true; // ST may still emit MESSAGE_RECEIVED for the partial reply
    onGenerationFinished();
}

function onMessageReceived() {
    // settle a bit later: on stop, GENERATION_STOPPED and MESSAGE_RECEIVED can arrive in either order
    if (noteRun) { const run = noteRun; setTimeout(() => settleNote(run), 400); }
    if (!settings().enabled) return;
    cleanupStale();
    dropStaleNote();
}

function onMessageDeleted() {
    if (settings().enabled) {
        cleanupStale();
        dropStaleNote();
    }
    renderList({ keepDrawer: true });
}

function onChatChanged() {
    clearInjection();
    pendingOverride = false;
    isGenerating = false;
    lastRoll = null;
    rawMode = false;
    curId = null;
    noteRun = null;
    pagerNote = '正文可左右滑翻页';
    migrateV1();
    if (settings().enabled) {
        cleanupStale();
        dropStaleNote();
    }
    renderList(); // also (re)mounts the quick bar if a theme rebuilt the input area
    renderInfo();
    syncNoteUI(true);
    updateGenUI();
}

// ------------------------------------------------------------------ actions

async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
}

async function addAsSwipe(text) {
    if (stopButtonVisible()) {
        toastr.warning('正在生成中，结束后再添加为 swipe（复制不受影响）。');
        return false;
    }
    const last = lastBotMessage();
    if (!last) {
        toastr.warning('最后一楼不是 AI 回复，无法添加 swipe。');
        return false;
    }
    const cmd = ctx().SlashCommandParser?.commands?.['addswipe'];
    if (!cmd || typeof cmd.callback !== 'function') {
        toastr.error('找不到 /addswipe 命令，请先复制后手动粘贴。');
        return false;
    }
    await cmd.callback({ switch: 'true' }, text);
    toastr.success('已添加为最后一楼的新 swipe。');
    return true;
}

function saveCurrentManually() {
    const last = lastBotMessage();
    if (!last) {
        toastr.info('最后一楼不是 AI 回复。');
        return;
    }
    const added = storeMessage(last.mesId, last.message, 'manual');
    pagerNote = added ? '已存入当前回复' : '已在库中，已跳到该条';
    renderList();
    toastr.info(added ? `已存入 ${added} 条。` : '没有新内容（已存在的已移到顶部）。');
}

// ------------------------------------------------------------------ UI helpers

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function fmtTime(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    const now = new Date();
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    return d.toDateString() === now.toDateString() ? hm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

const SOURCE_LABEL = { swipe: 'swipe', reroll: '重roll', manual: '手动' };

/** Removes leading <br>s / empty paragraphs so the reader doesn't start with blank lines. */
function trimLeadingBlank(node) {
    while (node.firstChild) {
        const c = node.firstChild;
        if (c.nodeType === Node.TEXT_NODE && !c.textContent.trim()) { c.remove(); continue; }
        if (c.nodeType === Node.ELEMENT_NODE) {
            if (c.tagName === 'BR') { c.remove(); continue; }
            if (['IMG', 'VIDEO', 'IFRAME', 'svg', 'CANVAS', 'HR'].includes(c.tagName) || c.querySelector('img,video,iframe,svg,canvas')) return;
            if (!c.textContent.trim()) { c.remove(); continue; }
            trimLeadingBlank(c);
        }
        return;
    }
}

function renderFormatted(target, entry) {
    try {
        target.innerHTML = ctx().messageFormatting(entry.text, entry.name || '', false, false, entry.mesId);
        trimLeadingBlank(target);
        return true;
    } catch (e) {
        console.warn(`[${MODULE}] messageFormatting failed`, e);
        target.textContent = entry.text;
        return false;
    }
}

/** Branch number (1-based swipe index) of an entry; recorded at store time, looked up for older entries. */
function branchOf(entry) {
    if (Number.isInteger(entry.branch)) return entry.branch;
    const m = chatArr()[entry.mesId];
    const i = Array.isArray(m?.swipes) ? m.swipes.indexOf(entry.text) : -1;
    return i >= 0 ? i + 1 : null;
}

// ------------------------------------------------------------------ SVG icons (static)

const svg = (w, body, extra = '') => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" ${extra}>${body}</svg>`;
const ICON = {
    font: svg(17.5, '<path d="M2 19l3.2-8.5L8.4 19M3.1 16.2h4.2M11 19l5.5-14L22 19M12.9 14.3h7.2"/>', 'stroke-width="1.9"'),
    save: svg(17, '<path d="M12 3.5v10.5m0 0l-3.5-3.5M12 14l3.5-3.5"/><path d="M4.5 14.5v3.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5"/>', 'stroke-width="2"'),
    broom: svg(20, '<path d="M18.2 4L15.4 10.4"/><path d="M11.2 12.7C12.2 8.4 19 10.3 18.2 14.6Z"/><path d="M11.2 12.7Q8.8 15.1 5.8 16.9Q11.2 19.6 16.4 20.1Q18.6 17.7 18.2 14.6"/><path d="M10.1 18.7L11.7 16.3M13.5 19.6L15 17.2"/><path fill="currentColor" stroke="none" d="M9 3.9Q9.7 5.4 11.2 6.1Q9.7 6.8 9 8.3Q8.3 6.8 6.8 6.1Q8.3 5.4 9 3.9ZM6.25 8.3Q6.72 9.28 7.7 9.75Q6.72 10.22 6.25 11.2Q5.78 10.22 4.8 9.75Q5.78 9.28 6.25 8.3Z"/>', 'stroke-width="1.8" style="position:relative;top:-1px;"'),
    min: svg(15.5, '<path d="M5 12h14"/>', 'stroke-width="2.2"'),
    close: svg(15.5, '<path d="M6 6l12 12M18 6L6 18"/>', 'stroke-width="2.2"'),
    chevron: svg(13, '<path d="M6 9l6 6 6-6"/>', 'stroke-width="2.4"'),
    pin: svg(17, '<path d="M12 17v5"/><path class="pin-body" d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76z"/>', 'stroke-width="1.9"'),
    raw: svg(17, '<path d="M5 8.5h14m0 0l-3.5-3.5M19 8.5l-3.5 3.5"/><path d="M19 15.5H5m0 0l3.5-3.5M5 15.5l3.5 3.5"/>', 'stroke-width="2"'),
    copy: svg(16.5, '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 'stroke-width="1.9"'),
    add: svg(17, '<path d="M4 7.5V17a2 2 0 0 0 2 2h9.5"/><rect x="7.5" y="4" width="12.5" height="11.5" rx="2"/><path d="M13.75 7.25v5M11.25 9.75h5"/>', 'stroke-width="1.9"'),
    del: svg(16.5, '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>', 'stroke-width="1.9"'),
    prev: svg(16, '<path d="M15 6l-6 6 6 6"/>', 'stroke-width="2.2"'),
    next: svg(16, '<path d="M9 6l6 6-6 6"/>', 'stroke-width="2.2"'),
    gear: svg(18, '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>', 'stroke-width="1.8"'),
    box: svg(16, '<path d="M4 7h16v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7z"/><path d="M3 4h18v3H3z"/><path d="M10 12h4"/>', 'stroke-width="2"'),
};

// ------------------------------------------------------------------ panel state

const PILL_ID = 'reply-vault-pill';
let curId = null;      // id of the entry shown in the reader
let rawMode = false;   // reader shows raw text
let drawerOpen = false;
let trayOpen = false;
let pagerNote = '正文可左右滑翻页';
const $p = sel => document.getElementById(PANEL_ID)?.querySelector(sel);

// ------------------------------------------------------------------ panel

function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;
    const panel = el('div');
    panel.id = PANEL_ID;
    panel.classList.add('rv-closed');
    panel.innerHTML = `
    <div class="rv-header">
        <span class="rv-grip"></span>
        <div class="rv-title-wrap">
            <span class="rv-title">回复储存库</span>
            <span class="rv-count">· 0</span>
        </div>
        <div class="rv-hd-pill is-snap" style="--tp:0;">
            <div class="hd-beam-clip" aria-hidden="true">
                <div class="hd-beam-glow"><div class="hd-beam-blur"><div class="hd-beam-ring"><div class="hd-beam-spin"></div></div></div></div>
                <div class="hd-beam-rim"><div class="hd-beam-spin"></div></div>
            </div>
            <button type="button" class="rv-hd-edge" title="点击或左滑展开工具" aria-label="展开工具"></button>
            <div class="rv-hd-tools">
                <div class="rv-hd-tools-in">
                    <button type="button" class="rv-sq rv-gear" title="设置：话术、词池、覆盖参数" aria-label="设置">${ICON.gear}</button>
                    <button type="button" class="rv-sq rv-font-btn" title="字号与行距" aria-label="字号与行距">${ICON.font}</button>
                    <button type="button" class="rv-sq rv-save-now" title="存当前回复" aria-label="存当前回复">${ICON.save}</button>
                    <button type="button" class="rv-sq rv-clear" title="清空未钉住条目" aria-label="清空未钉住条目">${ICON.broom}</button>
                    <span class="rv-hd-sep" aria-hidden="true"></span>
                </div>
            </div>
            <button type="button" class="rv-sq rv-min" title="缩小成胶囊" aria-label="最小化">${ICON.min}</button>
            <button type="button" class="rv-sq rv-close" title="关闭" aria-label="关闭">${ICON.close}</button>
        </div>
    </div>

    <div class="rv-toggles">
        <button type="button" class="rv-toggle" data-key="anti">防重</button>
        <button type="button" class="rv-toggle" data-key="dice">🎲走向</button>
        <button type="button" class="rv-toggle" data-key="override"><span class="rv-emo">⚡️</span>覆盖</button>
        <button type="button" class="rv-toggle rv-note-btn" aria-expanded="false" title="场外意见 / 纠错：下次 swipe 或重roll 时发给 AI">💬意见<b class="rv-note-left"></b></button>
        <span class="rv-live rv-hidden"><i class="rv-dot"></i>生成中</span>
    </div>
    <button type="button" class="rv-off-note rv-hidden">⏸ 插件已关闭：不存库、不注入、不覆盖 · 点这里去开启</button>

    <div class="rv-fontbox rv-hidden">
        <label>字号 <input type="range" class="rv-font-size" min="11" max="26" step="1"><span class="rv-font-size-val"></span></label>
        <label>行距 <input type="range" class="rv-line-height" min="1.2" max="2.4" step="0.05"><span class="rv-line-height-val"></span></label>
    </div>

    <div class="rv-notebox rv-hidden">
        <textarea class="rv-note-ta" rows="2" placeholder="场外意见 / 纠错，下次 swipe 或重roll 时发给 AI。例：张三的儿子叫张四，不叫李四，别再弄错 NPC 身份。"></textarea>
        <div class="rv-note-row">
            <label class="rv-sw" title="保持：本楼最多生效 ${NOTE_KEEP} 次"><input type="checkbox" class="rv-note-keep" aria-label="保持"><i></i></label>
            <span class="rv-note-hint"></span>
            <button type="button" class="rv-sq rv-note-clear" title="清空意见" aria-label="清空意见">${ICON.close}</button>
        </div>
    </div>

    <button type="button" class="rv-info rv-hidden" aria-expanded="false">
        <span class="rv-info-txt"></span>${ICON.chevron}
    </button>
    <div class="rv-reveal-wrap"><div class="rv-reveal"></div></div>

    <div class="rv-settings-view">
        <div class="rv-sv-banner">改完自动保存，下次生成生效；再点右上 ⚙ 返回</div>
        <div class="rv-sv-body"></div>
    </div>

    <div class="rv-stage">
        <button type="button" class="rv-meta-pill" aria-expanded="false">
            <i class="rv-pin-mark" aria-hidden="true"></i>
            <span class="rv-tag"></span>
            <span class="rv-branch-pill"></span>
            <span class="rv-sub"></span>
        </button>
        <div class="rv-drawer">
            <div class="rv-drawer-inner">
                <div class="rv-act-row">
                    <button type="button" class="rv-act-btn" data-act="pin" title="钉住置顶" aria-label="钉住置顶">${ICON.pin}</button>
                    <button type="button" class="rv-act-btn" data-act="raw" title="切换原文 / 渲染" aria-label="切换原文">${ICON.raw}</button>
                    <button type="button" class="rv-act-btn" data-act="copy" title="复制内容" aria-label="复制">${ICON.copy}</button>
                    <button type="button" class="rv-act-btn rv-add" data-act="add" title="添加为 swipe 分支" aria-label="添加为swipe">${ICON.add}</button>
                    <button type="button" class="rv-act-btn" data-act="del" title="删除当前回复" aria-label="删除">${ICON.del}</button>
                    <span class="rv-act-hint"></span>
                </div>
                <button type="button" class="rv-drawer-handle" title="上推或点击收回" aria-label="收回操作栏"></button>
            </div>
        </div>
        <div class="rv-reader-wrap">
            <div class="rv-reader"></div>
            <div class="rv-reader-veil" title="点击收回上方操作栏"></div>
        </div>
    </div>

    <div class="rv-pager">
        <button type="button" class="rv-pg-btn rv-pg-prev" aria-label="上一条">${ICON.prev}</button>
        <div class="rv-pg-mid">
            <div class="rv-pips"></div>
            <div class="rv-pg-num"></div>
        </div>
        <button type="button" class="rv-pg-btn rv-pg-next" aria-label="下一条">${ICON.next}</button>
    </div>

    <div class="rv-rs rv-rs-l" data-dir="l"></div>
    <div class="rv-rs rv-rs-r" data-dir="r"></div>
    <div class="rv-rs rv-rs-b" data-dir="b"></div>
    <div class="rv-rs rv-rs-bl" data-dir="bl"></div>
    <div class="rv-rs rv-rs-br" data-dir="br"></div>`;
    document.body.appendChild(panel);

    // minimized bookmark pill
    const pill = el('button', 'rv-pill');
    pill.id = PILL_ID;
    pill.type = 'button';
    pill.innerHTML = `${ICON.box}<span>回复储存库</span>`;
    pill.addEventListener('click', () => { setMinimized(false); togglePanel(true); });
    document.body.appendChild(pill);

    const q = sel => panel.querySelector(sel);

    // header buttons
    q('.rv-close').addEventListener('click', () => togglePanel(false));
    q('.rv-min').addEventListener('click', () => setMinimized(true));
    q('.rv-save-now').addEventListener('click', saveCurrentManually);
    q('.rv-clear').addEventListener('click', () => {
        const v = vault();
        if (!v) return;
        const n = v.entries.filter(e => !e.pinned).length;
        if (!n) return toastr.info('没有未钉住的条目。');
        if (!confirm(`清空本聊天 ${n} 条未钉住的储存？`)) return;
        v.entries = v.entries.filter(e => e.pinned);
        saveVault();
        pagerNote = '已清空未钉住条目';
        curId = null;
        renderList();
    });
    q('.rv-off-note').addEventListener('click', () => setSettingsView(true, 'general'));
    q('.rv-gear').addEventListener('click', () => setSettingsView(!panel.classList.contains('rv-settings-mode')));
    q('.rv-font-btn').addEventListener('click', (e) => {
        const on = e.currentTarget.classList.toggle('is-on');
        q('.rv-fontbox').classList.toggle('rv-hidden', !on);
    });

    // quick toggles
    for (const t of panel.querySelectorAll('.rv-toggle[data-key]')) {
        t.addEventListener('click', () => {
            const s = settings();
            s[t.dataset.key].enabled = !s[t.dataset.key].enabled;
            saveSettings();
            syncToggles();
            syncSettingsForm();
        });
    }

    // 💬 note box
    bindNoteBox(panel);
    q('.rv-note-btn').addEventListener('click', () => {
        noteOpen = !noteOpen;
        syncNoteUI();
        if (noteOpen) fitNote(q('.rv-note-ta'));
    });

    // "本轮" line
    q('.rv-info').addEventListener('click', () => {
        revealOpen = !revealOpen;
        renderInfo();
    });

    // font sliders (per device)
    const ui = uiState();
    const fs = q('.rv-font-size');
    const lh = q('.rv-line-height');
    fs.value = ui.fontSize ?? 15;
    lh.value = ui.lineHeight ?? 1.65;
    const applyFont = () => {
        panel.style.setProperty('--rv-font-size', `${fs.value}px`);
        panel.style.setProperty('--rv-line-height', String(lh.value));
        q('.rv-font-size-val').textContent = `${fs.value}px`;
        q('.rv-line-height-val').textContent = Number(lh.value).toFixed(2);
    };
    fs.addEventListener('input', () => { applyFont(); setUiState({ fontSize: Number(fs.value) }); });
    lh.addEventListener('input', () => { applyFont(); setUiState({ lineHeight: Number(lh.value) }); });
    applyFont();

    bindTray(panel);
    bindDrawer(panel);
    bindPager(panel);

    makeDraggable(panel, q('.rv-header'));
    for (const h of panel.querySelectorAll('.rv-rs')) makeResizable(panel, h);
    restoreGeometry(panel);
    syncToggles();
}

// ---------- header tray (left 1/3 beam pill that extends to the left)

function bindTray(panel) {
    const hdPill = panel.querySelector('.rv-hd-pill');
    const flash = () => {
        hdPill.classList.remove('anim-once');
        void hdPill.offsetWidth;
        hdPill.classList.add('anim-once');
        clearTimeout(hdPill._bt);
        hdPill._bt = setTimeout(() => hdPill.classList.remove('anim-once'), 1000);
    };
    const setTray = (open) => {
        const changed = trayOpen !== open;
        trayOpen = open;
        hdPill.classList.add('is-snap');
        hdPill.classList.toggle('is-open', open);
        hdPill.style.setProperty('--tp', open ? '1' : '0');
        if (changed && open) flash();
        if (!open) {
            panel.querySelector('.rv-fontbox').classList.add('rv-hidden');
            panel.querySelector('.rv-font-btn').classList.remove('is-on');
        }
    };
    panel.querySelector('.rv-hd-edge').addEventListener('click', () => setTray(true));

    let tg = null;
    hdPill.addEventListener('pointerdown', (e) => {
        if (e.button) return;
        tg = { id: e.pointerId, sx: e.clientX, lx: e.clientX, lt: performance.now(), vx: 0, moved: false, sp: trayOpen ? 1 : 0 };
    });
    hdPill.addEventListener('pointermove', (e) => {
        if (!tg || e.pointerId !== tg.id) return;
        const dx = e.clientX - tg.sx;
        if (!tg.moved && Math.abs(dx) < 8) return;
        if (!tg.moved) {
            tg.moved = true;
            try { hdPill.setPointerCapture(e.pointerId); } catch { /* noop */ }
            hdPill.classList.remove('is-snap');
        }
        const now = performance.now();
        tg.vx = (e.clientX - tg.lx) / Math.max(1, now - tg.lt);
        tg.lx = e.clientX;
        tg.lt = now;
        const p = Math.max(0, Math.min(1.08, tg.sp - dx / 150));
        hdPill.style.setProperty('--tp', p.toFixed(3));
    });
    const end = (e) => {
        if (!tg || e.pointerId !== tg.id) return;
        const d = tg;
        tg = null;
        if (!d.moved) return;
        hdPill._swallow = true;
        setTimeout(() => { hdPill._swallow = false; }, 80);
        const p = parseFloat(hdPill.style.getPropertyValue('--tp')) || 0;
        setTray(d.vx < -0.25 ? true : d.vx > 0.25 ? false : (d.sp ? p > 0.65 : p > 0.32));
    };
    hdPill.addEventListener('pointerup', end);
    hdPill.addEventListener('pointercancel', end);
    // a swipe on the pill must not also click the button under the finger
    hdPill.addEventListener('click', (e) => { if (hdPill._swallow) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// ---------- meta pill pull-down drawer

function setDrawerOpen(open, anim = true) {
    const drawer = $p('.rv-drawer');
    if (!drawer) return;
    const inner = $p('.rv-drawer-inner');
    const wrap = $p('.rv-reader-wrap');
    const meta = $p('.rv-meta-pill');
    drawerOpen = open;
    const fullH = inner.scrollHeight + 6;
    if (!open && drawer.style.height === 'auto') {
        drawer.style.height = `${drawer.offsetHeight}px`;
        void drawer.offsetHeight;
    }
    drawer.classList.toggle('is-anim', anim);
    wrap.classList.toggle('is-anim', anim);
    meta.classList.toggle('is-open', open);
    meta.setAttribute('aria-expanded', String(open));
    wrap.classList.toggle('is-dimmed', open);
    applyDrawerP(open ? 1 : 0, open ? fullH : 0);
    if (!open) $p('.rv-act-hint').textContent = '';
    clearTimeout(drawer._autoT);
    if (open) drawer._autoT = setTimeout(() => { if (drawerOpen && !drawer._drag) drawer.style.height = 'auto'; }, anim ? 440 : 0);
}

function applyDrawerP(p, px) {
    const c = Math.max(0, Math.min(1, p));
    $p('.rv-drawer').style.height = `${Math.max(0, px)}px`;
    $p('.rv-drawer-inner').style.setProperty('--p', c.toFixed(3));
    $p('.rv-reader-wrap').style.setProperty('--dim', c.toFixed(3));
}

function bindDrawer(panel) {
    const drawer = panel.querySelector('.rv-drawer');
    const inner = panel.querySelector('.rv-drawer-inner');
    const wrap = panel.querySelector('.rv-reader-wrap');
    const bindPull = (node) => {
        node.addEventListener('pointerdown', (e) => {
            if (e.button || !sortedEntries().length) return;
            clearTimeout(drawer._autoT);
            try { node.setPointerCapture(e.pointerId); } catch { /* noop */ }
            const fullH = inner.scrollHeight + 6;
            const startH = drawerOpen ? drawer.offsetHeight : 0;
            drawer.style.height = `${startH}px`;
            drawer.classList.remove('is-anim');
            wrap.classList.remove('is-anim');
            drawer._drag = { id: e.pointerId, sy: e.clientY, ly: e.clientY, lt: performance.now(), vy: 0, startH, fullH, moved: false };
        });
        node.addEventListener('pointermove', (e) => {
            const d = drawer._drag;
            if (!d || e.pointerId !== d.id) return;
            const dy = e.clientY - d.sy;
            if (Math.abs(dy) > 5) d.moved = true;
            if (!d.moved) return;
            const now = performance.now();
            d.vy = (e.clientY - d.ly) / Math.max(1, now - d.lt);
            d.ly = e.clientY;
            d.lt = now;
            const raw = d.startH + dy;
            const vis = raw > d.fullH ? d.fullH + (raw - d.fullH) * 0.22 : Math.max(0, raw);
            applyDrawerP(vis / Math.max(1, d.fullH), vis);
        });
        const finish = (e) => {
            const d = drawer._drag;
            if (!d || e.pointerId !== d.id) return;
            drawer._drag = null;
            if (!d.moved) return setDrawerOpen(!drawerOpen, true);
            const p = drawer.offsetHeight / Math.max(1, d.fullH);
            setDrawerOpen(d.vy > 0.35 ? true : d.vy < -0.35 ? false : (drawerOpen ? p > 0.68 : p > 0.32), true);
        };
        node.addEventListener('pointerup', finish);
        node.addEventListener('pointercancel', finish);
    };
    bindPull(panel.querySelector('.rv-meta-pill'));
    bindPull(panel.querySelector('.rv-drawer-handle'));
    panel.querySelector('.rv-reader-veil').addEventListener('click', () => setDrawerOpen(false, true));

    panel.querySelector('.rv-act-row').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-act]');
        const entry = currentEntry();
        if (!b || !entry) return;
        const hint = panel.querySelector('.rv-act-hint');
        switch (b.dataset.act) {
            case 'pin':
                entry.pinned = !entry.pinned;
                saveVault();
                hint.textContent = entry.pinned ? '已钉住' : '已取消钉住';
                renderList({ keepDrawer: true });
                break;
            case 'raw':
                rawMode = !rawMode;
                hint.textContent = rawMode ? '原文视图' : '渲染视图';
                renderList({ keepDrawer: true });
                break;
            case 'copy':
                hint.textContent = (await copyText(entry.text)) ? '已复制 ✓' : '复制失败，切原文后长按选择';
                break;
            case 'add':
                if (await addAsSwipe(entry.text)) hint.textContent = '已加为 swipe ✓';
                break;
            case 'del': {
                const v = vault();
                if (!v) return;
                const list = sortedEntries();
                const i = list.findIndex(x => x.id === entry.id);
                v.entries = v.entries.filter(x => x.id !== entry.id);
                saveVault();
                curId = (list[i + 1] ?? list[i - 1])?.id ?? null;
                pagerNote = '已删除该条';
                setDrawerOpen(false, true);
                renderList();
                break;
            }
        }
    });
}

// ---------- reader paging (pager buttons, pips, horizontal swipe)

function currentEntry() {
    const list = sortedEntries();
    return list.find(e => e.id === curId) ?? list[0] ?? null;
}

function goPage(newIdx, dir) {
    const list = sortedEntries();
    if (!list[newIdx]) return;
    curId = list[newIdx].id;
    rawMode = false;
    setDrawerOpen(false, true);
    const reader = $p('.rv-reader');
    reader.scrollTop = 0;
    renderList({ keepDrawer: true });
    if (dir) {
        reader.classList.remove('anim-next', 'anim-prev', 'is-snap');
        void reader.offsetWidth;
        reader.classList.add(dir === 'next' ? 'anim-next' : 'anim-prev');
    }
}

function curIndex() {
    const list = sortedEntries();
    const i = list.findIndex(e => e.id === curId);
    return i < 0 ? 0 : i;
}

function bindPager(panel) {
    const reader = panel.querySelector('.rv-reader');
    panel.querySelector('.rv-pg-prev').addEventListener('click', () => { const i = curIndex(); if (i > 0) goPage(i - 1, 'prev'); });
    panel.querySelector('.rv-pg-next').addEventListener('click', () => { const i = curIndex(); if (i < sortedEntries().length - 1) goPage(i + 1, 'next'); });
    panel.querySelector('.rv-pips').addEventListener('click', (e) => {
        const b = e.target.closest('[data-go]');
        if (!b) return;
        const n = Number(b.dataset.go);
        const i = curIndex();
        if (n !== i) goPage(n, n > i ? 'next' : 'prev');
    });

    let sw = null;
    reader.addEventListener('pointerdown', (e) => {
        if (e.button || drawerOpen || sortedEntries().length <= 1) return;
        if (window.getSelection()?.toString()) return; // selecting text: never flip
        sw = { id: e.pointerId, sx: e.clientX, sy: e.clientY, lx: e.clientX, lt: performance.now(), vx: 0, axis: null };
    });
    reader.addEventListener('pointermove', (e) => {
        if (!sw || e.pointerId !== sw.id) return;
        const dx = e.clientX - sw.sx;
        const dy = e.clientY - sw.sy;
        if (!sw.axis) {
            if (Math.hypot(dx, dy) < 10) return;
            if (window.getSelection()?.toString()) { sw = null; return; }
            if (Math.abs(dx) > Math.abs(dy) * 1.25) {
                sw.axis = 'x';
                try { reader.setPointerCapture(e.pointerId); } catch { /* noop */ }
                reader.classList.remove('is-snap', 'anim-next', 'anim-prev');
            } else {
                sw.axis = 'y';
                return;
            }
        }
        if (sw.axis !== 'x') return;
        const now = performance.now();
        sw.vx = (e.clientX - sw.lx) / Math.max(1, now - sw.lt);
        sw.lx = e.clientX;
        sw.lt = now;
        const i = curIndex();
        const atEdge = (dx > 0 && i === 0) || (dx < 0 && i === sortedEntries().length - 1);
        reader.style.transform = `translateX(${(atEdge ? dx * 0.22 : dx * 0.55).toFixed(1)}px)`;
    });
    const end = (e) => {
        if (!sw || e.pointerId !== sw.id) return;
        const d = sw;
        sw = null;
        if (d.axis !== 'x') return;
        const dx = e.clientX - d.sx;
        reader.style.transform = '';
        const i = curIndex();
        const n = sortedEntries().length;
        if ((dx < -46 || d.vx < -0.38) && i < n - 1) goPage(i + 1, 'next');
        else if ((dx > 46 || d.vx > 0.38) && i > 0) goPage(i - 1, 'prev');
        else reader.classList.add('is-snap');
    };
    reader.addEventListener('pointerup', end);
    reader.addEventListener('pointercancel', end);
}

// ---------- geometry: symmetric margins, drag & resize

function clampGeometry(g) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = vw - EDGE * 2; // symmetric left/right margins at full width
    const minW = Math.min(280, maxW);
    const width = Math.max(minW, Math.min(g.width, maxW));
    const height = Math.max(240, Math.min(g.height, vh - 16));
    const left = Math.max(EDGE, Math.min(g.left, vw - EDGE - width));
    const top = Math.max(8, Math.min(g.top, vh - 60));
    return { left, top, width, height };
}

function applyGeometry(panel, g) {
    const c = clampGeometry(g);
    panel.style.left = `${c.left}px`;
    panel.style.top = `${c.top}px`;
    panel.style.width = `${c.width}px`;
    panel.style.height = `${c.height}px`;
    return c;
}

function defaultGeometry() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(420, vw - EDGE * 2);
    return { left: vw - EDGE - width, top: 56, width, height: Math.min(Math.round(vh * 0.72), 660) };
}

function restoreGeometry(panel) {
    const ui = uiState();
    applyGeometry(panel, ui.geometry && typeof ui.geometry.left === 'number' ? ui.geometry : defaultGeometry());
}

function currentGeometry(panel) {
    const r = panel.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function makeDraggable(panel, handle) {
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
        if (e.button || e.target.closest('.rv-hd-pill, button, input')) return;
        e.preventDefault();
        start = { x: e.clientX, y: e.clientY, g: currentGeometry(panel) };
        try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic / stale pointer */ }
    });
    handle.addEventListener('pointermove', (e) => {
        if (!start) return;
        e.preventDefault();
        applyGeometry(panel, { ...start.g, left: start.g.left + e.clientX - start.x, top: start.g.top + e.clientY - start.y });
    });
    const end = () => {
        if (!start) return;
        start = null;
        setUiState({ geometry: currentGeometry(panel) });
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

function makeResizable(panel, handle) {
    const dir = handle.dataset.dir;
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        start = { x: e.clientX, y: e.clientY, g: currentGeometry(panel) };
        try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic / stale pointer */ }
        panel.classList.add('rv-resizing');
    });
    handle.addEventListener('pointermove', (e) => {
        if (!start) return;
        e.preventDefault();
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        const g = { ...start.g };
        if (dir.includes('l')) {
            const right = g.left + g.width;
            g.left = Math.max(EDGE, g.left + dx);
            g.width = right - g.left;
        }
        if (dir.includes('r')) g.width = Math.min(start.g.width + dx, window.innerWidth - EDGE - g.left);
        if (dir.includes('b')) g.height = start.g.height + dy;
        applyGeometry(panel, g);
    });
    const end = () => {
        if (!start) return;
        start = null;
        panel.classList.remove('rv-resizing');
        setUiState({ geometry: currentGeometry(panel) });
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

// ---------- rendering

function syncToggles() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) { syncBar(); return; }
    const s = settings();
    for (const t of panel.querySelectorAll('.rv-toggle[data-key]')) {
        t.classList.toggle('rv-on', !!s[t.dataset.key]?.enabled);
    }
    panel.classList.toggle('rv-off', !s.enabled);
    panel.querySelector('.rv-off-note').classList.toggle('rv-hidden', !!s.enabled);
    syncBar();
}

function fitNote(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 168)}px`;
}

/** The note box exists twice (panel and quick bar): one set of handlers, one shared note. */
function bindNoteBox(root) {
    const ta = root.querySelector('.rv-note-ta');
    ta.addEventListener('input', () => {
        if (!vault()) return;
        writeNote({ text: ta.value });
        fitNote(ta);
    });
    root.querySelector('.rv-note-keep').addEventListener('change', (e) => {
        if (!vault()) { e.target.checked = false; return; }
        writeNote({ keep: e.target.checked });
    });
    root.querySelector('.rv-note-clear').addEventListener('click', () => {
        clearNote();
        fitNote(ta);
    });
}

/** Paints the shared note into the panel and the quick bar. A textarea being typed in is left alone
 *  unless fillText (e.g. after × or an automatic clear). */
function syncNoteUI(fillText = false) {
    const v = vault();
    const n = v?.note && noteFresh(v.note) ? v.note : null;
    const text = String(n?.text ?? '');
    const has = !!text.trim();
    const roots = [[document.getElementById(PANEL_ID), noteOpen], [document.getElementById(BAR_ID), barPop === 'note']];
    for (const [root, open] of roots) {
        if (!root) continue;
        const btn = root.querySelector('.rv-note-btn');
        btn.classList.toggle('rv-on', has);
        btn.setAttribute('aria-expanded', String(open));
        root.querySelector('.rv-note-left').textContent = has && n.keep ? ` ${n.left}` : '';
        const box = root.querySelector('.rv-notebox');
        if (root.id === PANEL_ID) box.classList.toggle('rv-hidden', !open);
        else box.classList.toggle('is-open', open);
        const ta = root.querySelector('.rv-note-ta');
        ta.disabled = !v;
        if (ta.value !== text && (fillText || ta !== document.activeElement)) {
            ta.value = text;
            if (open) fitNote(ta);
        }
        root.querySelector('.rv-note-keep').checked = !!n?.keep;
        root.querySelector('.rv-note-hint').textContent = !v
            ? '先打开一个聊天'
            : n?.keep
                ? `保持：本楼还剩 ${n.left} 次`
                : `保持：关 · 生效一次即清空`;
    }
}

function renderInfo() {
    renderBarPv();
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const info = panel.querySelector('.rv-info');
    const wrap = panel.querySelector('.rv-reveal-wrap');
    if (!lastRoll) {
        info.classList.add('rv-hidden');
        wrap.classList.remove('is-open');
        return;
    }
    const bits = [];
    if (lastRoll.antiCount) bits.push(`防重 ${lastRoll.antiCount} 条`);
    if (lastRoll.cards.length) {
        bits.push(lastRoll.secret && !revealOpen
            ? `🎲 ${lastRoll.cards.length} 张（保密）`
            : `🎲 ${lastRoll.cards.map(c => c.split('：')[1]?.split('（')[0] ?? c).join(' / ')}`);
    }
    if (lastRoll.note) bits.push('💬意见');
    if (lastRoll.override) bits.push('⚡️覆盖');
    info.querySelector('.rv-info-txt').textContent = `本轮：${bits.join(' · ') || '无注入'}`;
    info.classList.remove('rv-hidden');
    info.classList.toggle('is-open', revealOpen);
    info.setAttribute('aria-expanded', String(revealOpen));
    wrap.classList.toggle('is-open', revealOpen);
    if (revealOpen) wrap.querySelector('.rv-reveal').textContent = lastRoll.text || '（本轮只有参数覆盖，没有注入文本）';
}

/** One-line summary of the injection that was just sent. */
function lastRollBits(reveal) {
    if (!lastRoll) return '';
    const bits = [];
    if (lastRoll.antiCount) bits.push(`防重 ${lastRoll.antiCount} 条`);
    if (lastRoll.cards.length) {
        bits.push(lastRoll.secret && !reveal
            ? `🎲 ${lastRoll.cards.length} 张（保密）`
            : `🎲 ${lastRoll.cards.map(c => c.split('：')[1]?.split('（')[0] ?? c).join(' / ')}`);
    }
    if (lastRoll.note) bits.push('💬意见');
    if (lastRoll.override) bits.push('⚡️覆盖');
    return bits.join(' · ') || '无注入';
}

function renderPips(list, idx) {
    const box = $p('.rv-pips');
    const MAX = 11;
    let from = 0;
    let to = list.length;
    if (list.length > MAX) {
        from = Math.max(0, Math.min(idx - Math.floor(MAX / 2), list.length - MAX));
        to = from + MAX;
    }
    box.replaceChildren(...list.slice(from, to).map((it, k) => {
        const i = from + k;
        const b = el('button', `rv-pip${i === idx ? ' is-cur' : ''}${it.pinned ? ' is-pinned' : ''}`);
        b.type = 'button';
        b.dataset.go = String(i);
        b.setAttribute('aria-label', `第 ${i + 1} 条`);
        return b;
    }));
}

function renderList({ keepDrawer = false } = {}) {
    syncBar();
    const panel = document.getElementById(PANEL_ID);
    if (!panel || panel.classList.contains('rv-closed')) return;
    if (!keepDrawer && drawerOpen) setDrawerOpen(false, false);

    const v = vault();
    const list = sortedEntries();
    const reader = panel.querySelector('.rv-reader');
    const meta = panel.querySelector('.rv-meta-pill');
    const tag = panel.querySelector('.rv-tag');
    const prev = panel.querySelector('.rv-pg-prev');
    const next = panel.querySelector('.rv-pg-next');
    panel.querySelector('.rv-count').textContent = `· ${list.length}`;

    if (!list.length) {
        curId = null;
        meta.classList.remove('is-pinned');
        meta.classList.add('is-empty');
        tag.className = 'rv-tag rv-tag-manual';
        tag.textContent = '空';
        panel.querySelector('.rv-branch-pill').replaceChildren();
        panel.querySelector('.rv-sub').textContent = v ? '暂无储存回复' : '先打开一个聊天';
        reader.className = 'rv-reader';
        reader.replaceChildren(el('div', 'rv-empty', v
            ? '储存库空空如也。点 swipe → 或 重roll 时会自动存入当前楼层的回复；也可以左滑右上胶囊，点「存当前」。'
            : '先打开一个聊天。'));
        panel.querySelector('.rv-pips').replaceChildren();
        panel.querySelector('.rv-pg-num').textContent = '0 / 0';
        prev.disabled = next.disabled = true;
        return;
    }

    let idx = list.findIndex(e => e.id === curId);
    if (idx < 0) idx = 0;
    const entry = list[idx];
    curId = entry.id;

    meta.classList.remove('is-empty');
    meta.classList.toggle('is-pinned', !!entry.pinned);
    tag.className = `rv-tag rv-tag-${entry.source}`;
    tag.textContent = SOURCE_LABEL[entry.source] || entry.source;
    const branch = branchOf(entry);
    const bp = panel.querySelector('.rv-branch-pill');
    bp.replaceChildren(document.createTextNode(`#${entry.mesId}`));
    if (branch) bp.appendChild(el('em', '', `分支 ${branch}`));
    panel.querySelector('.rv-sub').textContent = `${fmtTime(entry.time)} · ${entry.text.length}字`;
    panel.querySelector('[data-act="pin"]').classList.toggle('is-on', !!entry.pinned);
    panel.querySelector('[data-act="raw"]').classList.toggle('is-on', rawMode);

    const floor = lastBotMessage();
    const stale = !floor || entry.mesId !== floor.mesId || entry.anchor !== anchorOf(floor.mesId);
    reader.className = `rv-reader${stale ? ' is-stale' : ''}${rawMode ? ' is-raw' : ' mes_text'}`;
    reader.replaceChildren();
    if (stale) reader.appendChild(el('div', 'rv-stale-tip', '旧楼层样本（非当前最新楼）'));
    const body = el('div', 'rv-body');
    if (rawMode) body.textContent = entry.text;
    else renderFormatted(body, entry);
    reader.appendChild(body);

    renderPips(list, idx);
    const num = panel.querySelector('.rv-pg-num');
    num.replaceChildren(el('b', '', String(idx + 1)), document.createTextNode(` / ${list.length} · ${pagerNote}`));
    prev.disabled = idx === 0;
    next.disabled = idx === list.length - 1;
}

function updateGenUI() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) { syncBar(); return; }
    const gen = isGeneratingNow();
    panel.classList.toggle('rv-generating', gen);
    panel.querySelector('.rv-live').classList.toggle('rv-hidden', !gen);
    syncBar();
}

/** Shows the settings page inside the panel by borrowing the shared form; puts it back on close. */
function setSettingsView(open, tab) {
    buildPanel();
    buildSettings();
    const panel = document.getElementById(PANEL_ID);
    const body = panel.querySelector('.rv-sv-body');
    if (open) {
        if (drawerOpen) setDrawerOpen(false, false);
        body.appendChild(settingsForm);
        syncSettingsForm();
        if (tab) settingsForm._setTab(tab);
    } else if (settingsForm.parentElement === body) {
        const home = document.querySelector('#reply-vault-settings .rv-form-home');
        if (home) home.appendChild(settingsForm);
        else settingsForm.remove();
    }
    panel.classList.toggle('rv-settings-mode', open);
    panel.querySelector('.rv-gear').classList.toggle('is-on', open);
    if (!open) {
        syncToggles();
        renderList();
        renderInfo();
    }
}

function setMinimized(min) {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    const pill = document.getElementById(PILL_ID);
    if (min) {
        const g = panel.classList.contains('rv-closed') ? (uiState().geometry ?? defaultGeometry()) : currentGeometry(panel);
        pill.style.left = `${Math.max(EDGE, g.left)}px`;
        pill.style.top = `${Math.max(8, g.top)}px`;
        if (panel.classList.contains('rv-settings-mode')) setSettingsView(false);
        panel.classList.add('rv-closed');
    }
    pill.classList.toggle('open', min);
    setUiState({ minimized: min });
    updateFab();
}

function togglePanel(force) {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    const show = force ?? panel.classList.contains('rv-closed');
    panel.classList.toggle('rv-closed', !show);
    if (show) {
        document.getElementById(PILL_ID)?.classList.remove('open');
        setUiState({ minimized: false });
        restoreGeometry(panel);
        curId = null; // the reader always opens on page 1 (newest)
        renderList();
        renderInfo();
        updateGenUI();
        syncToggles();
        syncNoteUI(true);
    } else {
        setDrawerOpen(false, false);
        if (panel.classList.contains('rv-settings-mode')) setSettingsView(false);
    }
    updateFab(); // also syncs the quick bar
}

function buildFab() {
    if (document.getElementById(FAB_ID)) return;
    const fab = el('div', 'fa-solid fa-box-archive');
    fab.id = FAB_ID;
    fab.title = '回复储存库';
    fab.addEventListener('click', () => togglePanel());
    document.body.appendChild(fab);
    updateFab();
}

function updateFab() {
    const fab = document.getElementById(FAB_ID);
    if (!fab) return;
    const minimized = document.getElementById(PILL_ID)?.classList.contains('open');
    fab.classList.toggle('rv-hidden', !!minimized || !settings().showFab);
    syncBar();
}

// ---------- quick bar above the chat input (narrow single line for phones)

function buildBar() {
    if (document.getElementById(BAR_ID)) return;
    const send = document.getElementById('send_form');
    if (!send?.parentElement) return;
    const bar = el('div');
    bar.id = BAR_ID;
    bar.innerHTML = `
    <div class="rv-notebox rv-bar-pop">
        <textarea class="rv-note-ta" rows="2" placeholder="场外意见 / 纠错，下次 swipe 或重roll 时发给 AI。例：张三的儿子叫张四，不叫李四。"></textarea>
        <div class="rv-note-row">
            <label class="rv-sw" title="保持：本楼最多生效 ${NOTE_KEEP} 次"><input type="checkbox" class="rv-note-keep" aria-label="保持"><i></i></label>
            <span class="rv-note-hint"></span>
            <button type="button" class="rv-sq rv-note-clear" title="清空意见" aria-label="清空意见">${ICON.close}</button>
        </div>
    </div>
    <div class="rv-bpv rv-bar-pop">
        <div class="rv-bpv-hd">
            <span class="rv-bpv-title"></span>
            <button type="button" class="rv-bc rv-bpv-roll" title="再试拼一次（重抽骰子，不记入历史）">↺ 重抽</button>
            <button type="button" class="rv-bc rv-bpv-switch"></button>
        </div>
        <div class="rv-bpv-meta"></div>
        <pre class="rv-bpv-out"></pre>
    </div>
    <div class="rv-beam-static" aria-hidden="true">
        <div class="rv-bs-glow"><div class="rv-bs-blur"><div class="rv-bs-ring"><div class="rv-bs-spin"></div></div></div></div>
        <div class="rv-bs-rim"><div class="rv-bs-spin"></div></div>
    </div>
    <div class="rv-beam-orbit" aria-hidden="true">
        <div class="rv-bo-glow"><div class="rv-bo-aura"></div></div>
        <div class="rv-bo-rim"><div class="rv-bo-line"></div></div>
    </div>
    <div class="rv-bar-row">
        <button type="button" class="rv-bc rv-bc-vault" title="打开 / 关闭回复储存库"><i class="rv-dot"></i>📦<b class="rv-bc-count">0</b></button>
        <button type="button" class="rv-bc" data-key="anti">防重</button>
        <button type="button" class="rv-bc" data-key="dice" title="灵感卡走向">🎲</button>
        <button type="button" class="rv-bc" data-key="override" title="划卡单次覆盖"><span class="rv-emo">⚡️</span></button>
        <button type="button" class="rv-bc rv-note-btn" title="场外意见 / 纠错">💬意见<b class="rv-note-left"></b></button>
        <button type="button" class="rv-bc rv-bc-pv" title="本轮注入 / 试拼下一轮">👀</button>
        <button type="button" class="rv-bc rv-bc-off" title="点一下开启">⏸ 储存库已关 · 开启</button>
    </div>`;
    send.parentElement.insertBefore(bar, send);
    const q = sel => bar.querySelector(sel);

    q('.rv-bc-vault').addEventListener('click', () => {
        const pill = document.getElementById(PILL_ID);
        if (pill?.classList.contains('open')) setMinimized(false);
        togglePanel();
    });
    for (const t of bar.querySelectorAll('.rv-bc[data-key]')) {
        t.addEventListener('click', () => {
            const s = settings();
            s[t.dataset.key].enabled = !s[t.dataset.key].enabled;
            saveSettings();
            syncToggles();
            syncSettingsForm();
            renderBarPv();
        });
    }
    q('.rv-bc-off').addEventListener('click', () => {
        settings().enabled = true;
        saveSettings();
        onMasterSwitch();
        syncSettingsForm();
    });
    const setPop = (pop) => {
        barPop = pop;
        syncNoteUI();
        renderBarPv();
        syncBar();
        if (pop === 'note') fitNote(q('.rv-note-ta'));
    };
    q('.rv-note-btn').addEventListener('click', () => setPop(barPop === 'note' ? null : 'note'));
    q('.rv-bc-pv').addEventListener('click', () => {
        if (barPop === 'pv') return setPop(null);
        barPvMode = lastRoll ? 'last' : 'next';
        setPop('pv');
    });
    q('.rv-bpv-switch').addEventListener('click', () => {
        barPvMode = barPvMode === 'last' ? 'next' : 'last';
        renderBarPv();
    });
    q('.rv-bpv-roll').addEventListener('click', () => renderBarPv());
    bindNoteBox(bar);
    syncNoteUI(true);
}

function syncBar() {
    const s = settings();
    if (s.showBar) buildBar();
    const bar = document.getElementById(BAR_ID);
    if (!bar) return;
    bar.classList.toggle('rv-bar-hidden', !s.showBar);
    if (!s.showBar || !s.enabled) barPop = null;
    bar.classList.toggle('rv-off', !s.enabled);
    bar.classList.toggle('is-gen', isGeneratingNow());
    for (const t of bar.querySelectorAll('.rv-bc[data-key]')) t.classList.toggle('rv-on', !!s[t.dataset.key]?.enabled);
    const panel = document.getElementById(PANEL_ID);
    bar.querySelector('.rv-bc-vault').classList.toggle('rv-on', !!panel && !panel.classList.contains('rv-closed'));
    bar.querySelector('.rv-bc-count').textContent = String(sortedEntries().length);
    bar.querySelector('.rv-notebox').classList.toggle('is-open', barPop === 'note');
    bar.querySelector('.rv-bpv').classList.toggle('is-open', barPop === 'pv');
    bar.querySelector('.rv-bc-pv').classList.toggle('rv-on', barPop === 'pv');
}

/** 👀 box: the injection just sent (secret cards revealed), or a dry run of the next swipe. */
function renderBarPv() {
    const bar = document.getElementById(BAR_ID);
    if (!bar || barPop !== 'pv') return;
    const next = barPvMode === 'next';
    bar.querySelector('.rv-bpv-title').textContent = next ? '试拼下一轮（不会发送、不记历史）' : '本轮已发送';
    bar.querySelector('.rv-bpv-switch').textContent = next ? '‹ 本轮' : '试拼下一轮 ›';
    bar.querySelector('.rv-bpv-roll').classList.toggle('rv-hidden', !next);
    const meta = bar.querySelector('.rv-bpv-meta');
    const out = bar.querySelector('.rv-bpv-out');
    if (next) {
        const { tags, text } = buildInjectPreview();
        meta.textContent = tags.map(t => t[0]).join(' · ');
        out.textContent = text || '（当前没有启用任何注入项）';
    } else if (lastRoll) {
        meta.textContent = lastRollBits(true);
        out.textContent = lastRoll.text || '（本轮只有参数覆盖，没有注入文本）';
    } else {
        meta.textContent = '';
        out.textContent = '本轮还没有注入。swipe / 重roll 之后，这里显示刚发出的内容。';
    }
    out.scrollTop = 0;
}

function buildWandItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('reply-vault-wand')) return;
    const item = el('div', 'list-group-item flex-container flexGap5');
    item.id = 'reply-vault-wand';
    item.appendChild(el('div', 'fa-solid fa-box-archive extensionsMenuExtensionButton'));
    item.appendChild(el('span', '', '回复储存库'));
    item.addEventListener('click', () => togglePanel(true));
    menu.appendChild(item);
}

// ------------------------------------------------------------------ settings form

function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}
function setPath(obj, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k) => o[k], obj);
    target[last] = value;
}

const FORM_ID = 'reply-vault-form';
let settingsForm = null; // may be detached from the document when the theme has no drawer host
let editingPool = -1;    // index of the pool whose name is being edited inline

const SVG = {
    chev: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    chev14: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    minus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    plus18: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    ccw: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><g class="rv-ccw-g"><path class="rv-ccw-arc" d="M4 12a8 8 0 1 0 2.34-5.66" pathLength="100"/><path d="M4 4v4.5h4.5"/></g></svg>',
    foldAll: '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><g class="rv-fa-g"><path class="c1" d="M7 11.5L12 6.5L17 11.5"/><path class="c2" d="M7 17.5L12 12.5L17 17.5"/></g></svg>',
    pencil: '<svg viewBox="0 0 24 24" width="15.5" height="15.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="14.5" height="14.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
    x13: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

const DEPTH_MAX = 2;
const TA_MAX_H = 420;

const swRow = (label, path, small = '') => `
            <div class="rv-row">
                <div class="rv-row-lbl">${label}${small ? `<small>${small}</small>` : ''}</div>
                <label class="rv-sw"><input type="checkbox" data-rv="${path}"><i></i></label>
            </div>`;
const field = (label, path, unit, attrs = '') => `
            <label class="rv-field"><span>${label}</span><span class="rv-field-in"><input type="number" inputmode="numeric" data-rv="${path}" ${attrs}>${unit ? `<small>${unit}</small>` : ''}</span></label>`;
const taBox = (minH, inner) => `
            <div class="rv-ta-box" data-min-h="${minH}">${inner}<div class="rv-ta-grip" title="上下拖动调高（双击回默认高）"></div></div>`;

function buildSettings() {
    if (settingsForm) return;
    // One form instance: lives in ST's extension drawer (if the host exists) and is
    // borrowed by the vault panel's ⚙ settings page. Works even if a theme hides the drawer.
    const form = el('div', 'rv-form');
    form.id = FORM_ID;
    settingsForm = form;
    form.innerHTML = `
        <div class="rv-tabs" role="tablist">
            <button type="button" class="rv-tab" data-tab="general">通用</button>
            <button type="button" class="rv-tab" data-tab="anti">防重</button>
            <button type="button" class="rv-tab" data-tab="dice">🎲走向</button>
            <button type="button" class="rv-tab" data-tab="override"><span class="rv-emo">⚡️</span>覆盖</button>
            <button type="button" class="rv-tab" data-tab="preview">👀预览</button>
        </div>
        <div class="rv-form-body">

        <section class="rv-sec" data-sec="general">
            ${swRow('启用插件（总开关）', 'enabled', '关闭后不存库、不注入、不覆盖，已有储存照常可读')}
            <div class="rv-sec-hd">入口</div>
            ${swRow('输入框上方显示快捷条', 'showBar', '一行小胶囊：📦 储存库 · 开关 · 💬意见 · 👀预览')}
            ${swRow('显示悬浮按钮', 'showFab', '关掉后可从快捷条 📦、魔杖菜单或 /rv 打开')}
            <div class="rv-sec-hd">储存库</div>
            ${swRow('swipe / 重roll 时自动储存', 'autoStore')}
            <div class="rv-row">
                <div class="rv-row-lbl">单聊天保留上限<small>仅统计未钉住条目</small></div>
                <div class="rv-num-wrap"><input type="number" inputmode="numeric" class="rv-num-in" data-rv="maxPerChat" min="1" max="500"> 条</div>
            </div>
            <div class="rv-sec-hd">注入位置（防重 + 灵感卡共用）</div>
            <div class="rv-row">
                <div class="rv-row-lbl">注入深度<small>数字越小越靠底部、权重越高（0 = 紧贴末尾）</small></div>
                <div class="rv-elev">
                    <button type="button" class="rv-elev-btn" data-step="-1" aria-label="深度减 1">${SVG.minus}</button>
                    <div class="rv-elev-win" aria-live="polite"><span class="rv-elev-num">0</span></div>
                    <button type="button" class="rv-elev-btn" data-step="1" aria-label="深度加 1">${SVG.plus}</button>
                </div>
            </div>
            <div class="rv-row">
                <div class="rv-row-lbl">注入角色<small>默认 user；不少中转站不接受聊天记录中间的 system 消息</small></div>
                <div class="rv-seg" data-seg="inject.role">
                    <button type="button" data-v="user">user</button>
                    <button type="button" data-v="system">system</button>
                </div>
            </div>
        </section>

        <section class="rv-sec" data-sec="anti">
            ${swRow('启用防重复注入', 'anti.enabled', '仅在 swipe / 重roll 时生效')}
            <div class="rv-grid-2">
                ${field('最多注入', 'anti.maxItems', '条', 'min="1" max="10"')}
                ${field('每条上限', 'anti.maxChars', '字', 'min="50" max="2000"')}
            </div>
            <div class="rv-sec-hd">话术模板</div>
            <div class="rv-hint">用 <b>{摘要}</b> 表示旧回复摘要列表；摘要提取正则在最右侧「👀预览」页。</div>
            <div class="rv-tpl-row">
                <button type="button" class="rv-tpl-ddb" aria-expanded="false"><span class="ddn"></span>${SVG.chev14}</button>
                <button type="button" class="rv-ic-mini rv-tpl-add" title="新建模板">＋</button>
                <button type="button" class="rv-ic-mini rv-tpl-del" title="删除当前模板">－</button>
                <button type="button" class="rv-ic-mini rv-tpl-reset" title="恢复默认模板">↺</button>
            </div>
            <div class="rv-tpl-ddp rv-hidden">
                <label class="rv-dd-srch">${SVG.search}
                    <input type="search" class="rv-tpl-q" placeholder="搜索模板" autocomplete="off">
                    <button type="button" class="rv-dd-clr" aria-label="清空">${SVG.x13}</button>
                </label>
                <div class="rv-tpl-ddl"></div>
            </div>
            <input type="text" class="rv-line-in rv-tpl-name" placeholder="模板名称">
            ${taBox(140, '<textarea class="rv-ta rv-resizable rv-tpl-text" style="height:140px" placeholder="用 {摘要} 表示旧回复摘要列表"></textarea>')}
        </section>

        <section class="rv-sec" data-sec="dice">
            ${swRow('启用灵感卡骰子', 'dice.enabled')}
            ${swRow('普通发送也触发', 'dice.everyTurn', '默认仅 swipe / 重roll 触发；代写用户消息不触发')}
            ${swRow('保密模式', 'dice.secret', '抽到什么先不显示，保留惊喜')}
            <div class="rv-grid-3">
                ${field('触发概率', 'dice.prob', '%', 'min="0" max="100"')}
                ${field('每次发卡', 'dice.cards', '张', 'min="1" max="10"')}
                ${field('防重复', 'dice.noRepeat', '轮', 'min="0" max="10"')}
            </div>
            <div class="rv-sec-hd">话术模板</div>
            <div class="rv-hint">用 <b>{灵感卡}</b> 表示本次抽出的卡片列表（每个词池各抽 1 张，AI 至少选用 1 张）。</div>
            ${taBox(104, '<textarea class="rv-ta rv-resizable" data-rv="dice.template" style="height:104px"></textarea>')}
            <div class="rv-sec-hd rv-pools-hd">
                <span>词池管理</span>
                <div class="rv-pools-acts">
                    <button type="button" class="rv-pool-add" title="新建词池">${SVG.plus18}</button>
                    <button type="button" class="rv-ccw-btn rv-pool-reset" title="恢复默认词池">${SVG.ccw}</button>
                    <button type="button" class="rv-fa-btn rv-pool-foldall" title="折叠 / 展开全部词池">${SVG.foldAll}</button>
                </div>
            </div>
            <div class="rv-hint">拉动虚线会自动推开上下内容腾位置（最底下的框会自动上滚页面腾位，双击虚线复原）。</div>
            <div class="rv-pools"></div>
        </section>

        <section class="rv-sec" data-sec="override">
            ${swRow('启用划卡单次覆盖', 'override.enabled', '仅作用于 swipe / 重roll 这一次请求，不写盘')}
            <div class="rv-grid-2">
                <label class="rv-field"><span>temperature</span><input type="text" inputmode="decimal" data-rv="override.temperature" placeholder="不改"></label>
                <label class="rv-field"><span>top_p</span><input type="text" inputmode="decimal" data-rv="override.top_p" placeholder="不改"></label>
                <label class="rv-field"><span>frequency_penalty</span><input type="text" inputmode="decimal" data-rv="override.frequency_penalty" placeholder="不改"></label>
                <label class="rv-field"><span>presence_penalty</span><input type="text" inputmode="decimal" data-rv="override.presence_penalty" placeholder="不改"></label>
            </div>
            <div class="rv-sec-hd">附加字段（YAML）</div>
            <div class="rv-hint">来源为「自定义（OpenAI 兼容）」时合并进本次请求的「附加参数」发给中转站。</div>
            ${taBox(84, '<textarea class="rv-ta rv-resizable mono" data-rv="override.yaml" style="height:84px"></textarea>')}
        </section>

        <section class="rv-sec" data-sec="preview">
            <div class="rv-sec-hd"><span>摘要提取正则</span><button type="button" class="rv-btn-sm rv-run-regex">▶ 试跑正则</button></div>
            <div class="rv-hint">提取第 1 个捕获组；匹配不到自动退化为去标签正文开头。样本取最新 AI 回复（没有就用储存库当前条目）。</div>
            <input type="text" class="rv-line-in mono" data-rv="anti.regex" autocomplete="off" autocapitalize="off" spellcheck="false">
            <div class="rv-pv-box">
                <div class="rv-pv-meta rv-regex-meta"></div>
                ${taBox(76, '<pre class="rv-pv-pre rv-resizable rv-regex-out" style="height:76px"></pre>')}
            </div>
            <div class="rv-sec-hd"><span>将发送的注入提示词</span><button type="button" class="rv-btn-sm rv-run-inject">↺ 刷新 / 重抽</button></div>
            <div class="rv-hint">按「下一次 swipe / 重roll」模拟；不写入储存库，也不记入骰子防重复历史。</div>
            <div class="rv-pv-box">
                <div class="rv-pv-meta rv-inject-meta"></div>
                ${taBox(160, '<pre class="rv-pv-pre rv-resizable rv-inject-out" style="height:160px"></pre>')}
            </div>
        </section>
        </div>`;

    const $f = sel => form.querySelector(sel);

    // ---- tabs
    const setTab = (tab) => {
        for (const t of form.querySelectorAll('.rv-tab')) t.classList.toggle('is-on', t.dataset.tab === tab);
        for (const sec of form.querySelectorAll('.rv-sec')) sec.classList.toggle('is-on', sec.dataset.sec === tab);
        setUiState({ settingsTab: tab });
        if (tab === 'preview') runPreviews();
        const body = $f('.rv-form-body');
        if (body) body.scrollTop = 0;
    };
    $f('.rv-tabs').addEventListener('click', (e) => {
        const t = e.target.closest('.rv-tab');
        if (t) setTab(t.dataset.tab);
    });
    form._setTab = setTab;

    // ---- ST extension drawer (if this UI has one)
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (host) {
        const drawerWrap = el('div');
        drawerWrap.id = 'reply-vault-settings';
        drawerWrap.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>回复储存库 Reply Vault</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content rv-settings">
                <div class="flex-container"><div class="menu_button rv-open">打开储存库</div></div>
                <div class="rv-form-home"></div>
            </div>
        </div>`;
        drawerWrap.querySelector('.rv-form-home').appendChild(form);
        drawerWrap.querySelector('.rv-open').addEventListener('click', () => togglePanel(true));
        host.appendChild(drawerWrap);
    }

    // ---- generic bindings
    for (const input of form.querySelectorAll('[data-rv]')) {
        const path = input.dataset.rv;
        const evt = input.type === 'checkbox' ? 'change' : 'input';
        input.addEventListener(evt, () => {
            let value;
            if (input.type === 'checkbox') value = input.checked;
            else if (input.type === 'number') value = Number(input.value);
            else value = input.value;
            setPath(settings(), path, value);
            saveSettings();
            if (path === 'enabled') onMasterSwitch();
            if (path === 'showFab') updateFab();
            if (path === 'anti.regex') runPreviews();
            syncToggles();
        });
    }
    // the cap applies once the number is committed (blur / enter), not on each keystroke ("1" on the way to "15")
    form.querySelector('[data-rv="maxPerChat"]').addEventListener('change', trimNow);
    // segmented buttons
    for (const seg of form.querySelectorAll('.rv-seg[data-seg]')) {
        seg.addEventListener('click', (e) => {
            const b = e.target.closest('button[data-v]');
            if (!b) return;
            setPath(settings(), seg.dataset.seg, b.dataset.v);
            saveSettings();
            for (const x of seg.querySelectorAll('button')) x.classList.toggle('is-on', x === b);
        });
    }

    // ---- elevator stepper: injection depth 0..2
    const elev = $f('.rv-elev');
    elev.addEventListener('click', (e) => {
        const b = e.target.closest('.rv-elev-btn');
        if (!b || b.disabled) return;
        const inj = settings().inject;
        const cur = Math.max(0, Math.min(DEPTH_MAX, Number(inj.depth) || 0));
        const next = Math.max(0, Math.min(DEPTH_MAX, cur + Number(b.dataset.step)));
        if (next === cur) return;
        inj.depth = next;
        saveSettings();
        renderDepth(next > cur ? 'up' : 'dn');
    });

    // ---- resizable text boxes (dashed bottom grip)
    // 广播体操三区让位: top box pushes content down; middle box spreads both ways
    // (scrolls half of the growth); bottom box makes room above (scrolls ~all of it)
    // and keeps growing on its own while the finger rests near the bottom edge.
    let taDrag = null;
    let lastTap = { el: null, at: 0 };
    const scroller = () => $f('.rv-form-body');

    const applySmartResize = (d, stepY) => {
        if (!stepY) return;
        const body = scroller();
        const bodyRect = body.getBoundingClientRect();
        const gripRect = d.grip.getBoundingClientRect();
        const boxRect = d.box.getBoundingClientRect();
        const relY = (gripRect.bottom - bodyRect.top) / Math.max(1, bodyRect.height); // 0 = top, 1 = bottom of view
        const distFromTop = (boxRect.top - bodyRect.top) + body.scrollTop;
        const distFromBottom = body.scrollHeight - (distFromTop + boxRect.height);
        const isTopMost = distFromTop < 150 || (body.scrollTop < 12 && relY < 0.45);
        const isBottomMost = distFromBottom < 80 || relY > 0.68;

        let gain = 1;
        let scrollShare = 0;
        let modeLabel = '↓ 下推展开';
        if (isBottomMost && !isTopMost) {
            gain = stepY > 0 ? 2.1 : 1.4;
            scrollShare = stepY > 0 ? 0.94 : 0.72;
            modeLabel = '↑ 上推腾位';
        } else if (!isTopMost) {
            gain = 1.55;
            scrollShare = 0.5;
            modeLabel = '↕ 双向散开';
        }
        const oldH = d.curH;
        const nextH = Math.max(d.minH, Math.min(TA_MAX_H, oldH + stepY * gain));
        const realDeltaH = nextH - oldH;
        if (Math.abs(realDeltaH) > 0.1) {
            d.curH = nextH;
            d.target.style.height = `${Math.round(nextH)}px`;
            // grow first (scrollHeight increases), then scroll, so even the last box can rise
            if (scrollShare > 0) body.scrollTop += realDeltaH * scrollShare;
        }
        d.grip.dataset.mode = `${modeLabel} · ${Math.round(d.curH)}px`;
    };

    const startEdgeAutoTick = () => {
        if (!taDrag || taDrag.raf) return;
        const tick = () => {
            if (!taDrag) return;
            const bodyRect = scroller().getBoundingClientRect();
            if (taDrag.lastY >= bodyRect.bottom - 34 && taDrag.curH < TA_MAX_H) {
                applySmartResize(taDrag, 2.2);
                taDrag.raf = requestAnimationFrame(tick);
            } else {
                taDrag.raf = 0;
            }
        };
        taDrag.raf = requestAnimationFrame(tick);
    };

    form.addEventListener('pointerdown', (e) => {
        const grip = e.target.closest('.rv-ta-grip');
        if (!grip || e.button) return;
        e.preventDefault(); // no text selection, no Safari double-tap zoom
        const box = grip.closest('.rv-ta-box');
        const target = box.querySelector('.rv-resizable');
        try { grip.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
        box.classList.add('is-sizing');
        const curH = target.offsetHeight;
        grip.dataset.mode = `${curH}px`;
        taDrag = { id: e.pointerId, grip, box, target, sy: e.clientY, lastY: e.clientY, curH, minH: Number(box.dataset.minH) || 92, moved: false, raf: 0 };
    });
    form.addEventListener('pointermove', (e) => {
        if (!taDrag || e.pointerId !== taDrag.id) return;
        if (Math.abs(e.clientY - taDrag.sy) > 4) taDrag.moved = true;
        const stepY = e.clientY - taDrag.lastY;
        taDrag.lastY = e.clientY;
        if (!taDrag.moved) return;
        applySmartResize(taDrag, stepY);
        if (e.clientY >= scroller().getBoundingClientRect().bottom - 34) startEdgeAutoTick();
    });
    const endTa = (e) => {
        if (!taDrag || e.pointerId !== taDrag.id) return;
        const d = taDrag;
        taDrag = null;
        if (d.raf) cancelAnimationFrame(d.raf);
        d.box.classList.remove('is-sizing');
        if (d.moved || e.type !== 'pointerup') return;
        const now = performance.now();
        if (lastTap.el === d.grip && now - lastTap.at < 320) {
            d.target.style.height = `${d.minH}px`;
            lastTap = { el: null, at: 0 };
        } else {
            lastTap = { el: d.grip, at: now };
        }
    };
    form.addEventListener('pointerup', endTa);
    form.addEventListener('pointercancel', endTa);
    form.addEventListener('dblclick', (e) => { if (e.target.closest('.rv-ta-grip')) e.preventDefault(); });

    // ---- anti-repeat templates: custom searchable dropdown
    const ddb = $f('.rv-tpl-ddb');
    const ddp = $f('.rv-tpl-ddp');
    const q = $f('.rv-tpl-q');
    const tplName = $f('.rv-tpl-name');
    const tplText = $f('.rv-tpl-text');
    const setDd = (open) => {
        ddp.classList.toggle('rv-hidden', !open);
        ddb.setAttribute('aria-expanded', String(open));
        if (open) {
            q.value = '';
            renderTplList();
            q.focus({ preventScroll: true });
        }
    };
    ddb.addEventListener('click', () => setDd(ddp.classList.contains('rv-hidden')));
    q.addEventListener('input', renderTplList);
    $f('.rv-dd-clr').addEventListener('click', (e) => {
        e.preventDefault();
        q.value = '';
        renderTplList();
        q.focus({ preventScroll: true });
    });
    $f('.rv-tpl-ddl').addEventListener('click', (e) => {
        const b = e.target.closest('[data-ti]');
        if (!b) return;
        settings().anti.active = Number(b.dataset.ti);
        saveSettings();
        setDd(false);
        syncTplFields();
    });
    form.addEventListener('click', (e) => { // tap elsewhere closes the dropdown
        if (!ddp.classList.contains('rv-hidden') && !e.target.closest('.rv-tpl-ddp, .rv-tpl-ddb')) setDd(false);
    });
    tplName.addEventListener('input', () => {
        const a = settings().anti;
        a.templates[a.active].name = tplName.value;
        $f('.rv-tpl-ddb .ddn').textContent = tplName.value || '(未命名)';
        saveSettings();
    });
    tplText.addEventListener('input', () => {
        const a = settings().anti;
        a.templates[a.active].text = tplText.value;
        saveSettings();
    });
    $f('.rv-tpl-add').addEventListener('click', () => {
        const a = settings().anti;
        a.templates.push({ name: `模板${a.templates.length + 1}`, text: '{摘要}' });
        a.active = a.templates.length - 1;
        saveSettings();
        syncTplFields();
        tplName.focus({ preventScroll: true });
    });
    $f('.rv-tpl-del').addEventListener('click', () => {
        const a = settings().anti;
        if (a.templates.length <= 1) return toastr.info('至少保留一个模板');
        if (!confirm(`删除模板「${a.templates[a.active].name}」？`)) return;
        a.templates.splice(a.active, 1);
        a.active = 0;
        saveSettings();
        syncTplFields();
    });
    $f('.rv-tpl-reset').addEventListener('click', () => {
        if (!confirm('恢复默认的 3 个模板？自定义模板会被覆盖。')) return;
        const a = settings().anti;
        a.templates = structuredClone(ANTI_TEMPLATES);
        a.active = 0;
        saveSettings();
        syncTplFields();
    });

    // ---- dice pools
    const replayAnim = (node, ms) => {
        node.classList.remove('is-anim');
        void node.offsetWidth;
        node.classList.add('is-anim');
        clearTimeout(node._at);
        node._at = setTimeout(() => node.classList.remove('is-anim'), ms);
    };
    $f('.rv-pool-add').addEventListener('click', () => {
        settings().dice.pools.unshift({ id: `p${Date.now().toString(36)}`, name: '新词池', enabled: true, items: [] });
        editingPool = 0;
        saveSettings();
        renderPools();
    });
    $f('.rv-pool-reset').addEventListener('click', (e) => {
        const btn = e.currentTarget;
        if (!confirm('恢复默认词池？自定义词池会被覆盖。')) return;
        replayAnim(btn, 700);
        settings().dice.pools = structuredClone(DEFAULT_POOLS);
        editingPool = -1;
        saveSettings();
        renderPools();
    });
    $f('.rv-pool-foldall').addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const pools = settings().dice.pools;
        const fold = !pools.every(p => p.fold);
        for (const p of pools) p.fold = fold;
        editingPool = -1;
        replayAnim(btn, 620);
        saveSettings();
        renderPools();
    });
    const poolsBox = $f('.rv-pools');
    poolsBox.addEventListener('click', (e) => {
        const box = e.target.closest('.rv-pool');
        if (!box) return;
        const pools = settings().dice.pools;
        const i = Number(box.dataset.pi);
        const pool = pools[i];
        if (!pool) return;
        if (e.target.closest('.rv-pool-trig')) {
            pool.fold = !pool.fold;
            box.classList.toggle('is-fold', pool.fold);
            saveSettings();
            syncFoldAll();
        } else if (e.target.closest('.rv-p-edit')) {
            editingPool = editingPool === i ? -1 : i;
            renderPools();
        } else if (e.target.closest('.rv-p-del')) {
            if (!confirm(`删除词池「${pool.name || '未命名词池'}」？`)) return;
            pools.splice(i, 1);
            editingPool = -1;
            saveSettings();
            renderPools();
        }
    });
    poolsBox.addEventListener('input', (e) => {
        const box = e.target.closest('.rv-pool');
        if (!box) return;
        const pool = settings().dice.pools[Number(box.dataset.pi)];
        if (!pool) return;
        if (e.target.matches('.rv-pool-rename')) pool.name = e.target.value;
        else if (e.target.matches('.p-items')) pool.items = e.target.value.split('\n').map(x => x.trim()).filter(Boolean);
        else return;
        saveSettings();
    });
    poolsBox.addEventListener('change', (e) => {
        if (!e.target.matches('.p-on')) return;
        const box = e.target.closest('.rv-pool');
        const pool = settings().dice.pools[Number(box.dataset.pi)];
        if (!pool) return;
        pool.enabled = e.target.checked;
        box.classList.toggle('is-off', !pool.enabled);
        saveSettings();
    });
    poolsBox.addEventListener('keydown', (e) => {
        if (e.target.matches('.rv-pool-rename') && (e.key === 'Enter' || e.key === 'Escape')) {
            e.preventDefault();
            editingPool = -1;
            renderPools();
        }
    });
    poolsBox.addEventListener('focusout', (e) => {
        if (!e.target.matches('.rv-pool-rename')) return;
        setTimeout(() => {
            if (editingPool >= 0 && !poolsBox.querySelector('.rv-pool-rename:focus')) {
                editingPool = -1;
                renderPools();
            }
        }, 80);
    });

    // ---- previews
    $f('.rv-run-regex').addEventListener('click', runRegexPreview);
    $f('.rv-run-inject').addEventListener('click', runInjectPreview);

    syncSettingsForm();
    setTab(uiState().settingsTab || 'general');
}

function renderDepth(dir) {
    const form = settingsForm;
    if (!form) return;
    const depth = Math.max(0, Math.min(DEPTH_MAX, Number(settings().inject.depth) || 0));
    const win = form.querySelector('.rv-elev-win');
    const [minus, plus] = form.querySelectorAll('.rv-elev-btn');
    minus.disabled = depth <= 0;
    plus.disabled = depth >= DEPTH_MAX;
    if (!dir) {
        win.replaceChildren(el('span', 'rv-elev-num', String(depth)));
        return;
    }
    // elevator: going up, the old number leaves upward and the new one rises from below
    for (const old of win.querySelectorAll('.rv-elev-num')) {
        old.className = `rv-elev-num ${dir}-out`;
        setTimeout(() => old.remove(), 260);
    }
    win.appendChild(el('span', `rv-elev-num ${dir}-in`, String(depth)));
}

function renderTplList() {
    const form = settingsForm;
    if (!form) return;
    const a = settings().anti;
    const qIn = form.querySelector('.rv-tpl-q');
    const list = form.querySelector('.rv-tpl-ddl');
    qIn.placeholder = `搜索模板（共 ${a.templates.length} 个）`;
    const q = qIn.value.trim().toLowerCase();
    const hits = a.templates.map((t, i) => ({ t, i }))
        .filter(({ t }) => !q || String(t.name || '').toLowerCase().includes(q) || String(t.text || '').toLowerCase().includes(q));
    if (!hits.length) {
        list.replaceChildren(el('div', 'rv-dd-empty', '没有匹配的模板'));
        return;
    }
    list.replaceChildren(...hits.map(({ t, i }) => {
        const b = el('button');
        b.type = 'button';
        b.dataset.ti = String(i);
        b.setAttribute('aria-selected', String(i === a.active));
        const ck = el('span', 'ck');
        if (i === a.active) ck.innerHTML = SVG.check;
        b.append(ck, el('span', 'nm', t.name || '(未命名)'));
        return b;
    }));
}

function syncTplFields() {
    const form = settingsForm;
    if (!form) return;
    const a = settings().anti;
    if (a.active >= a.templates.length) a.active = 0;
    const t = a.templates[a.active];
    form.querySelector('.rv-tpl-ddb .ddn').textContent = t.name || '(未命名)';
    form.querySelector('.rv-tpl-name').value = t.name ?? '';
    form.querySelector('.rv-tpl-text').value = t.text ?? '';
    renderTplList();
}

function syncFoldAll() {
    const btn = settingsForm?.querySelector('.rv-pool-foldall');
    if (!btn) return;
    const pools = settings().dice.pools;
    btn.classList.toggle('is-folded', pools.length > 0 && pools.every(p => p.fold));
}

function renderPools() {
    const box = settingsForm?.querySelector('.rv-pools');
    if (!box) return;
    const pools = settings().dice.pools;
    if (editingPool >= pools.length) editingPool = -1;
    box.replaceChildren(...pools.map((pool, i) => {
        const card = el('div', `rv-pool${pool.enabled ? '' : ' is-off'}${pool.fold ? ' is-fold' : ''}`);
        card.dataset.pi = String(i);
        const head = el('div', 'rv-pool-head');
        if (editingPool === i) {
            const inp = el('input', 'rv-pool-rename');
            inp.type = 'text';
            inp.value = pool.name ?? '';
            inp.placeholder = '词池名';
            head.appendChild(inp);
        } else {
            const trig = el('button', 'rv-pool-trig');
            trig.type = 'button';
            trig.title = '点击折叠 / 展开';
            trig.innerHTML = SVG.chev;
            trig.appendChild(el('span', 'rv-pool-title', pool.name || '未命名词池'));
            head.appendChild(trig);
        }
        const edit = el('button', `rv-pool-ic rv-p-edit${editingPool === i ? ' is-on' : ''}`);
        edit.type = 'button';
        edit.title = '重命名';
        edit.innerHTML = SVG.pencil;
        const del = el('button', 'rv-pool-ic rv-p-del');
        del.type = 'button';
        del.title = '删除词池';
        del.innerHTML = SVG.trash;
        const sw = el('label', 'rv-sw');
        sw.title = '启用 / 停用该词池';
        const cb = el('input', 'p-on');
        cb.type = 'checkbox';
        cb.checked = !!pool.enabled;
        sw.append(cb, el('i'));
        head.append(edit, del, sw);

        const body = el('div', 'rv-pool-body');
        const taWrap = el('div', 'rv-ta-box');
        taWrap.dataset.minH = '92';
        const ta = el('textarea', 'rv-ta rv-resizable p-items');
        ta.style.height = '92px';
        ta.placeholder = pool.id === 'style' ? '一行一个，格式：作者｜风格特征' : '一行一个';
        ta.value = (pool.items || []).join('\n');
        const grip = el('div', 'rv-ta-grip');
        grip.title = '上下拖动调高（双击回默认高）';
        taWrap.append(ta, grip);
        body.appendChild(taWrap);
        card.append(head, body);
        return card;
    }));
    syncFoldAll();
    if (editingPool >= 0) {
        const inp = box.querySelector(`.rv-pool[data-pi="${editingPool}"] .rv-pool-rename`);
        if (inp) { inp.focus({ preventScroll: true }); inp.select(); }
    }
}

function syncSettingsForm() {
    const form = settingsForm;
    if (!form) return;
    const s = settings();
    for (const input of form.querySelectorAll('[data-rv]')) {
        const v = getPath(s, input.dataset.rv);
        if (input.type === 'checkbox') input.checked = !!v;
        else input.value = v ?? '';
    }
    for (const seg of form.querySelectorAll('.rv-seg[data-seg]')) {
        const v = String(getPath(s, seg.dataset.seg));
        for (const b of seg.querySelectorAll('button')) b.classList.toggle('is-on', b.dataset.v === v);
    }
    if (Number(s.inject.depth) > DEPTH_MAX) s.inject.depth = DEPTH_MAX;
    renderDepth();
    syncTplFields();
    renderPools();
    if (form.querySelector('.rv-sec.is-on')?.dataset.sec === 'preview') runPreviews();
}

function registerCommand() {
    try {
        const { SlashCommandParser, SlashCommand } = ctx();
        if (!SlashCommandParser || !SlashCommand) return;
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'replyvault',
            aliases: ['rv'],
            helpString: '打开/关闭 回复储存库 窗口。/rv settings 直接打开设置页。',
            callback: (_args, value) => {
                if (String(value ?? '').trim() === 'settings') { togglePanel(true); setSettingsView(true); }
                else togglePanel();
                return '';
            },
        }));
    } catch (e) {
        console.warn(`[${MODULE}] could not register slash command`, e);
    }
}

// ------------------------------------------------------------------ init

(function init() {
    const { eventSource, eventTypes } = ctx();
    settings();

    buildPanel();
    buildFab();
    buildBar();
    buildWandItem();
    buildSettings();
    registerCommand();
    if (uiState().minimized) setMinimized(true);
    migrateV1();
    if (settings().enabled && ctx().getCurrentChatId?.()) {
        cleanupStale();
        dropStaleNote();
    }

    eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(eventTypes.GENERATION_ENDED, () => onGenerationFinished());
    eventSource.on(eventTypes.GENERATION_STOPPED, onGenerationStopped);
    eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
    eventSource.on(eventTypes.MESSAGE_DELETED, onMessageDeleted);
    eventSource.on(eventTypes.MESSAGE_SWIPED, () => renderList({ keepDrawer: true }));

    // iOS: returning from background / bfcache
    const resync = () => {
        if (document.visibilityState !== 'visible') return;
        isGenerating = isGenerating && isGeneratingNow();
        updateGenUI();
        renderList({ keepDrawer: true });
    };
    document.addEventListener('visibilitychange', resync);
    window.addEventListener('pageshow', resync);
    window.addEventListener('resize', () => {
        const panel = document.getElementById(PANEL_ID);
        if (panel && !panel.classList.contains('rv-closed')) applyGeometry(panel, currentGeometry(panel));
    });

    console.log(`[${MODULE}] loaded`);
})();
