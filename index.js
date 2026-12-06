// Reply Vault (回复储存库) — SillyTavern third-party extension
// 在点击 重roll(regenerate) / swipe 生成新回复之前，把当前楼层已有的回复存进储存库。
// 浮动窗口可以在流式输出时打开查看，不会打断生成；条目可一键复制或添加为 swipe。

const MODULE = 'reply_vault';
const PANEL_ID = 'reply-vault-panel';
const FAB_ID = 'reply-vault-fab';

const defaultSettings = Object.freeze({
    enabled: true,
    showFab: true,
    maxPerChat: 100,
    minLength: 1,
    panelPos: null, // {left, top}
});

/** @type {ReturnType<typeof SillyTavern.getContext>} */
let ctx;
let isGenerating = false;

function generatingNow() {
    const stop = document.getElementById('mes_stop');
    return !!stop && getComputedStyle(stop).display !== 'none';
}

function settings() {
    const store = ctx.extensionSettings;
    if (!store[MODULE]) store[MODULE] = {};
    const s = store[MODULE];
    for (const [k, v] of Object.entries(defaultSettings)) {
        if (s[k] === undefined) s[k] = v;
    }
    if (!s.chats || typeof s.chats !== 'object') s.chats = {};
    return s;
}

function save() {
    ctx.saveSettingsDebounced();
}

function currentChatId() {
    try {
        return ctx.getCurrentChatId() || null;
    } catch {
        return null;
    }
}

function entriesFor(chatId = currentChatId()) {
    if (!chatId) return [];
    const s = settings();
    if (!Array.isArray(s.chats[chatId])) s.chats[chatId] = [];
    return s.chats[chatId];
}

/**
 * Stores texts in the vault for the current chat. Duplicates (same text) are skipped.
 * @param {string[]} texts
 * @param {{mesId:number, source:string, name?:string}} meta
 * @returns {number} how many new entries were added
 */
function storeTexts(texts, meta) {
    const chatId = currentChatId();
    if (!chatId) return 0;
    const s = settings();
    const list = entriesFor(chatId);
    const known = new Set(list.map(e => e.text));
    let added = 0;
    for (const raw of texts) {
        const text = String(raw ?? '');
        if (text.trim().length < Math.max(1, Number(s.minLength) || 1)) continue;
        if (known.has(text)) continue;
        known.add(text);
        list.unshift({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            text,
            time: Date.now(),
            mesId: meta.mesId,
            source: meta.source,
            name: meta.name || '',
        });
        added++;
    }
    const max = Math.max(1, Number(s.maxPerChat) || defaultSettings.maxPerChat);
    if (list.length > max) list.length = max;
    if (added) {
        save();
        renderList();
    }
    return added;
}

/**
 * Collects every non-empty reply that currently exists on a message (all swipes + visible text).
 * @param {object} message
 */
function collectMessageTexts(message) {
    if (!message) return [];
    const texts = [];
    if (Array.isArray(message.swipes)) texts.push(...message.swipes);
    if (typeof message.mes === 'string') texts.push(message.mes);
    return texts.filter(t => typeof t === 'string' && t.trim());
}

function lastBotMessage() {
    const chat = ctx.chat;
    if (!Array.isArray(chat) || !chat.length) return null;
    const mesId = chat.length - 1;
    const message = chat[mesId];
    if (!message || message.is_user || message.is_system) return null;
    return { mesId, message };
}

// ---------------------------------------------------------------- events

function onGenerationStarted(type, _options, dryRun) {
    if (dryRun) return;
    if (type === 'quiet') return;
    isGenerating = true;
    updateLive();

    if (!settings().enabled) return;
    if (type !== 'regenerate' && type !== 'swipe') return;

    // GENERATION_STARTED fires before ST deletes the message (regenerate)
    // and after it opened an empty swipe slot (swipe). Old swipes are still there.
    const last = lastBotMessage();
    if (!last) return;
    const added = storeTexts(collectMessageTexts(last.message), {
        mesId: last.mesId,
        source: type === 'swipe' ? 'swipe' : 'reroll',
        name: last.message.name,
    });
    if (added) console.debug(`[${MODULE}] stored ${added} reply(s) from #${last.mesId} before ${type}`);
}

function onGenerationFinished() {
    isGenerating = false;
    updateLive();
}

// ---------------------------------------------------------------- actions

async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fall through */ }
    // Fallback for plain-http (LAN / mobile) setups
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
}

async function addAsSwipe(text) {
    if (generatingNow()) {
        toastr.warning('正在生成中，结束后再添加为 swipe（复制不受影响）。');
        return;
    }
    const last = lastBotMessage();
    if (!last) {
        toastr.warning('最后一楼不是 AI 回复，无法添加 swipe。');
        return;
    }
    const cmd = ctx.SlashCommandParser?.commands?.['addswipe'];
    if (cmd && typeof cmd.callback === 'function') {
        await cmd.callback({ switch: 'true' }, text);
    } else {
        // Fallback: do what /addswipe does
        const m = last.message;
        if (!Array.isArray(m.swipes)) {
            m.swipes = [m.mes];
            m.swipe_info = [{}];
            m.swipe_id = 0;
        }
        if (!Array.isArray(m.swipe_info)) m.swipe_info = m.swipes.map(() => ({}));
        m.swipes.push(text);
        m.swipe_info.push({ send_date: new Date().toISOString(), extra: { api: 'manual', model: 'reply vault' } });
        await ctx.saveChat();
        await ctx.reloadCurrentChat?.();
    }
    toastr.success('已添加为最后一楼的新 swipe。');
}

function saveCurrentManually() {
    const last = lastBotMessage();
    if (!last) {
        toastr.info('最后一楼不是 AI 回复。');
        return;
    }
    const added = storeTexts(collectMessageTexts(last.message), {
        mesId: last.mesId,
        source: 'manual',
        name: last.message.name,
    });
    toastr.info(added ? `已存入 ${added} 条。` : '没有新内容（已存在或为空）。');
}

// ---------------------------------------------------------------- UI

function fmtTime(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const SOURCE_LABEL = { swipe: 'swipe', reroll: '重roll', manual: '手动' };

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;
    const panel = el('div');
    panel.id = PANEL_ID;
    panel.classList.add('rv-hidden');
    panel.innerHTML = `
        <div class="rv-header">
            <span class="rv-title">回复储存库</span>
            <span class="rv-count"></span>
            <div class="rv-header-btns">
                <div class="rv-btn rv-save-now menu_button" title="把最后一楼现有的回复存进来">存当前</div>
                <div class="rv-btn rv-clear menu_button" title="清空本聊天的储存">清空</div>
                <div class="rv-btn rv-close fa-solid fa-xmark" title="关闭"></div>
            </div>
        </div>
        <div class="rv-live rv-hidden">
            <div class="rv-live-head"><span class="rv-dot"></span> 正在生成…（储存库可照常查看/复制）</div>
        </div>
        <div class="rv-list"></div>
    `;
    document.body.appendChild(panel);

    panel.querySelector('.rv-close').addEventListener('click', () => togglePanel(false));
    panel.querySelector('.rv-save-now').addEventListener('click', saveCurrentManually);
    panel.querySelector('.rv-clear').addEventListener('click', () => {
        const list = entriesFor();
        if (!list.length) return;
        if (!confirm(`清空本聊天的 ${list.length} 条储存？`)) return;
        list.length = 0;
        save();
        renderList();
    });

    makeDraggable(panel, panel.querySelector('.rv-header'));
    const pos = settings().panelPos;
    if (pos) applyPos(panel, pos.left, pos.top);
}

function applyPos(panel, left, top) {
    const maxL = Math.max(0, window.innerWidth - 80);
    const maxT = Math.max(0, window.innerHeight - 40);
    panel.style.left = `${Math.min(Math.max(0, left), maxL)}px`;
    panel.style.top = `${Math.min(Math.max(0, top), maxT)}px`;
    panel.style.right = 'auto';
}

function makeDraggable(panel, handle) {
    let sx = 0, sy = 0, sl = 0, st = 0, dragging = false;
    handle.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.rv-btn')) return;
        dragging = true;
        const r = panel.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; sl = r.left; st = r.top;
        handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        applyPos(panel, sl + e.clientX - sx, st + e.clientY - sy);
    });
    const end = () => {
        if (!dragging) return;
        dragging = false;
        const r = panel.getBoundingClientRect();
        settings().panelPos = { left: Math.round(r.left), top: Math.round(r.top) };
        save();
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

function renderList() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const listEl = panel.querySelector('.rv-list');
    const list = currentChatId() ? entriesFor() : [];
    panel.querySelector('.rv-count').textContent = `(${list.length})`;
    listEl.replaceChildren();

    if (!currentChatId()) {
        listEl.appendChild(el('div', 'rv-empty', '先打开一个聊天。'));
        return;
    }
    if (!list.length) {
        listEl.appendChild(el('div', 'rv-empty', '还没有储存。点击 swipe → 或 重roll 时，当前楼层的回复会自动存到这里。'));
        return;
    }

    for (const entry of list) {
        const item = el('div', 'rv-item');
        const meta = el('div', 'rv-meta');
        meta.appendChild(el('span', `rv-tag rv-tag-${entry.source}`, SOURCE_LABEL[entry.source] || entry.source));
        meta.appendChild(el('span', 'rv-sub', `#${entry.mesId} · ${fmtTime(entry.time)} · ${entry.text.length}字`));
        const btns = el('div', 'rv-item-btns');
        const bCopy = el('div', 'rv-btn menu_button', '复制');
        const bAdd = el('div', 'rv-btn menu_button', '添加为swipe');
        const bDel = el('div', 'rv-btn rv-del fa-solid fa-trash-can');
        bDel.title = '删除';
        btns.append(bCopy, bAdd, bDel);
        meta.appendChild(btns);

        const body = el('div', 'rv-text', entry.text);
        body.addEventListener('click', () => item.classList.toggle('rv-expanded'));

        bCopy.addEventListener('click', async () => {
            const ok = await copyText(entry.text);
            ok ? toastr.success('已复制') : toastr.error('复制失败，请展开后手动选择文本');
        });
        bAdd.addEventListener('click', () => addAsSwipe(entry.text));
        bDel.addEventListener('click', () => {
            const arr = entriesFor();
            const i = arr.findIndex(e => e.id === entry.id);
            if (i >= 0) arr.splice(i, 1);
            save();
            renderList();
        });

        item.append(meta, body);
        listEl.appendChild(item);
    }
}

function updateLive() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    panel.querySelector('.rv-live').classList.toggle('rv-hidden', !isGenerating);
}

function togglePanel(force) {
    buildPanel();
    const panel = document.getElementById(PANEL_ID);
    const show = force ?? panel.classList.contains('rv-hidden');
    panel.classList.toggle('rv-hidden', !show);
    if (show) {
        renderList();
        updateLive();
    }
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
    if (fab) fab.classList.toggle('rv-hidden', !settings().showFab);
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

function buildSettings() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('reply-vault-settings')) return;
    const s = settings();
    const wrap = el('div');
    wrap.id = 'reply-vault-settings';
    wrap.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>回复储存库 Reply Vault</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label"><input type="checkbox" class="rv-opt-enabled"> swipe / 重roll 时自动储存</label>
                <label class="checkbox_label"><input type="checkbox" class="rv-opt-fab"> 显示悬浮按钮</label>
                <label>每个聊天最多保留 <input type="number" class="text_pole rv-opt-max" min="1" max="1000" style="width:6em"> 条</label>
                <div class="flex-container">
                    <div class="menu_button rv-open">打开储存库</div>
                    <div class="menu_button rv-wipe-all">清空所有聊天的储存</div>
                </div>
            </div>
        </div>`;
    host.appendChild(wrap);
    const q = sel => wrap.querySelector(sel);
    q('.rv-opt-enabled').checked = !!s.enabled;
    q('.rv-opt-fab').checked = !!s.showFab;
    q('.rv-opt-max').value = s.maxPerChat;
    q('.rv-opt-enabled').addEventListener('change', e => { s.enabled = e.target.checked; save(); });
    q('.rv-opt-fab').addEventListener('change', e => { s.showFab = e.target.checked; save(); updateFab(); });
    q('.rv-opt-max').addEventListener('change', e => { s.maxPerChat = Math.max(1, Number(e.target.value) || 100); save(); });
    q('.rv-open').addEventListener('click', () => togglePanel(true));
    q('.rv-wipe-all').addEventListener('click', () => {
        if (!confirm('清空所有聊天的回复储存？此操作不可撤销。')) return;
        s.chats = {};
        save();
        renderList();
    });
}

function registerCommand() {
    try {
        const { SlashCommandParser, SlashCommand } = ctx;
        if (!SlashCommandParser || !SlashCommand) return;
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'replyvault',
            aliases: ['rv'],
            helpString: '打开/关闭 回复储存库 窗口。',
            callback: () => { togglePanel(); return ''; },
        }));
    } catch (e) {
        console.warn(`[${MODULE}] could not register slash command`, e);
    }
}

// ---------------------------------------------------------------- init

(function init() {
    ctx = SillyTavern.getContext();
    const { eventSource, eventTypes } = ctx;
    settings();

    buildPanel();
    buildFab();
    buildWandItem();
    buildSettings();
    registerCommand();

    eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(eventTypes.GENERATION_ENDED, onGenerationFinished);
    eventSource.on(eventTypes.GENERATION_STOPPED, onGenerationFinished);
    eventSource.on(eventTypes.CHAT_CHANGED, () => { isGenerating = false; renderList(); updateLive(); });

    console.log(`[${MODULE}] loaded`);
})();
