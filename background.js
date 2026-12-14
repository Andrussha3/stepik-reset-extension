// Stepik Progress Resetter - Background Service Worker (Manifest V3)

const STORAGE_STATE_KEY = 'spr_state';
const STORAGE_SETTINGS_KEY = 'spr_settings';
const MAX_LOGS = 200;

const DEFAULT_SETTINGS = {
  mode: 'dom',                 // 'dom' | 'api'
  scope: 'course_from_here',   // 'course_from_here' | 'course_all' | 'lesson_only' | 'limit'
  maxSteps: 50,
  stepDelayMs: 1500,
  retryButtonTimeoutMs: 2500,
  nextRetries: 3,
  apiDelayMs: 400,
  apiOnlySolved: true,
  apiSkipRestricted: true,
  showHud: true
};

function createInitialState() {
  return {
    status: 'idle',            // 'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error'
    mode: 'dom',
    scope: 'course_from_here',
    tabId: null,
    startUrl: '',
    currentUrl: '',
    startLessonId: null,
    currentLessonId: null,
    currentStepPos: null,
    courseTitle: '',
    totalSteps: 0,
    processedSteps: 0,
    resetCount: 0,
    skippedCount: 0,
    errorCount: 0,
    startedAt: null,
    finishedAt: null,
    lastMessage: '',
    logs: []
  };
}

let cachedState = null;
let cachedSettings = null;

async function getSettings() {
  if (cachedSettings) return cachedSettings;
  const data = await chrome.storage.local.get(STORAGE_SETTINGS_KEY);
  cachedSettings = { ...DEFAULT_SETTINGS, ...(data[STORAGE_SETTINGS_KEY] || {}) };
  return cachedSettings;
}

async function saveSettings(partial) {
  const current = await getSettings();
  cachedSettings = { ...current, ...partial };
  await chrome.storage.local.set({ [STORAGE_SETTINGS_KEY]: cachedSettings });
  return cachedSettings;
}

async function getState() {
  if (cachedState) return cachedState;
  const data = await chrome.storage.local.get(STORAGE_STATE_KEY);
  cachedState = { ...createInitialState(), ...(data[STORAGE_STATE_KEY] || {}) };
  return cachedState;
}

async function setState(nextState) {
  cachedState = nextState;
  await chrome.storage.local.set({ [STORAGE_STATE_KEY]: cachedState });
  updateBadge(cachedState);
  broadcastState(cachedState);
  return cachedState;
}

function appendLog(logs, level, text) {
  const entry = {
    ts: Date.now(),
    level: level || 'info',
    text: String(text || '')
  };
  const updated = [...(logs || []), entry];
  if (updated.length > MAX_LOGS) {
    return updated.slice(updated.length - MAX_LOGS);
  }
  return updated;
}

function updateBadge(state) {
  if (!state) return;
  try {
    if (state.status === 'running') {
      const text = state.resetCount > 0 ? String(state.resetCount) : '...';
      chrome.action.setBadgeText({ text });
      chrome.action.setBadgeBackgroundColor({ color: '#2ea043' });
    } else if (state.status === 'paused') {
      chrome.action.setBadgeText({ text: 'II' });
      chrome.action.setBadgeBackgroundColor({ color: '#d97706' });
    } else if (state.status === 'completed') {
      chrome.action.setBadgeText({ text: 'OK' });
      chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    } else if (state.status === 'error') {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) {
    // Ignore badge errors
  }
}

function broadcastState(state) {
  chrome.runtime.sendMessage({ type: 'STATE_UPDATED', state }).catch(() => {
    // Popup might not be open
  });
}

function isStepikUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && (parsed.hostname === 'stepik.org' || parsed.hostname.endsWith('.stepik.org'));
  } catch {
    return false;
  }
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve(); // Proceed even if a background resource kept loading
      }
    }, timeoutMs);

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          setTimeout(resolve, 400);
        }
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          reject(new Error('Вкладка недоступна'));
        }
        return;
      }
      if (tab && tab.status === 'complete') {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          setTimeout(resolve, 250);
        }
      }
    });
  });
}

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    if (res && res.pong) return true;
  } catch (_) {
    // Not injected yet
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js']
  });

  // Brief delay for script initialization
  await new Promise((r) => setTimeout(r, 200));
  return true;
}

async function resolveTargetTab(explicitTabId, customUrl) {
  let tab = null;

  if (explicitTabId) {
    try {
      tab = await chrome.tabs.get(explicitTabId);
    } catch (_) {
      tab = null;
    }
  }

  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active || null;
  }

  const trimmedUrl = (customUrl || '').trim();

  if (trimmedUrl) {
    if (!isStepikUrl(trimmedUrl)) {
      throw new Error('Ссылка должна вести на https://stepik.org/...');
    }
    if (tab && isStepikUrl(tab.url)) {
      if (tab.url !== trimmedUrl) {
        await chrome.tabs.update(tab.id, { url: trimmedUrl, active: true });
        await waitForTabComplete(tab.id);
        tab = await chrome.tabs.get(tab.id);
      }
    } else {
      tab = await chrome.tabs.create({ url: trimmedUrl, active: true });
      await waitForTabComplete(tab.id);
      tab = await chrome.tabs.get(tab.id);
    }
    return tab;
  }

  if (!tab || !isStepikUrl(tab.url)) {
    throw new Error('Откройте страницу курса или урока на stepik.org, либо вставьте ссылку на курс/урок.');
  }

  return tab;
}

async function handleStartReset(payload) {
  const settings = await saveSettings(payload.settings || {});
  const tab = await resolveTargetTab(payload.tabId, payload.customUrl);

  await ensureContentScript(tab.id);

  const initial = createInitialState();
  initial.status = 'running';
  initial.mode = settings.mode;
  initial.scope = settings.scope;
  initial.tabId = tab.id;
  initial.startUrl = tab.url;
  initial.currentUrl = tab.url;
  initial.startedAt = Date.now();
  initial.lastMessage = 'Запуск сброса прогресса...';
  initial.logs = appendLog(
    [],
    'info',
    `Старт (${settings.mode === 'api' ? 'Турбо API' : 'Визуальный DOM'}) на ${tab.url}`
  );

  const saved = await setState(initial);

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: 'CONTENT_START',
      state: saved,
      settings
    });
  } catch (err) {
    const failed = {
      ...saved,
      status: 'error',
      finishedAt: Date.now(),
      lastMessage: 'Не удалось связаться со страницей Stepik. Обновите вкладку и попробуйте снова.',
      logs: appendLog(saved.logs, 'error', err.message || 'Ошибка связи с content script')
    };
    await setState(failed);
    throw new Error(failed.lastMessage);
  }

  return saved;
}

async function handlePauseReset() {
  const state = await getState();
  if (state.status !== 'running') return state;

  const updated = {
    ...state,
    status: 'paused',
    lastMessage: 'Пауза',
    logs: appendLog(state.logs, 'warn', 'Процесс поставлен на паузу')
  };
  await setState(updated);

  if (updated.tabId) {
    chrome.tabs.sendMessage(updated.tabId, { type: 'CONTENT_PAUSE', state: updated }).catch(() => {});
  }
  return updated;
}

async function handleResumeReset() {
  const state = await getState();
  if (state.status !== 'paused') return state;

  const settings = await getSettings();
  if (!state.tabId) {
    throw new Error('Рабочая вкладка Stepik не найдена.');
  }

  try {
    await chrome.tabs.get(state.tabId);
  } catch {
    const stopped = {
      ...state,
      status: 'stopped',
      finishedAt: Date.now(),
      lastMessage: 'Рабочая вкладка была закрыта.',
      logs: appendLog(state.logs, 'error', 'Невозможно продолжить: вкладка закрыта')
    };
    await setState(stopped);
    throw new Error(stopped.lastMessage);
  }

  await ensureContentScript(state.tabId);

  const updated = {
    ...state,
    status: 'running',
    lastMessage: 'Продолжение работы...',
    logs: appendLog(state.logs, 'info', 'Процесс возобновлён')
  };
  await setState(updated);

  await chrome.tabs.sendMessage(updated.tabId, {
    type: 'CONTENT_RESUME',
    state: updated,
    settings
  });
  return updated;
}

async function handleStopReset(reason) {
  const state = await getState();
  if (state.status !== 'running' && state.status !== 'paused') return state;

  const msg = reason || 'Остановлено пользователем';
  const updated = {
    ...state,
    status: 'stopped',
    finishedAt: Date.now(),
    lastMessage: msg,
    logs: appendLog(state.logs, 'warn', msg)
  };
  await setState(updated);

  if (updated.tabId) {
    chrome.tabs.sendMessage(updated.tabId, { type: 'CONTENT_STOP', state: updated }).catch(() => {});
  }
  return updated;
}

async function handleContentUpdate(payload, senderTabId) {
  const state = await getState();
  if (state.tabId && senderTabId && state.tabId !== senderTabId) {
    return state;
  }

  // Prevent stale updates from overwriting a user-initiated stop/pause unless it's a terminal ack
  let nextStatus = payload.status || state.status;
  if (state.status === 'stopped' && nextStatus === 'running') {
    nextStatus = 'stopped';
  }
  if (state.status === 'paused' && nextStatus === 'running') {
    nextStatus = 'paused';
  }

  let nextLogs = state.logs;
  if (payload.log) {
    nextLogs = appendLog(nextLogs, payload.log.level, payload.log.text);
  }

  const nextState = {
    ...state,
    status: nextStatus,
    currentUrl: payload.currentUrl !== undefined ? payload.currentUrl : state.currentUrl,
    startLessonId: payload.startLessonId !== undefined ? payload.startLessonId : state.startLessonId,
    currentLessonId: payload.currentLessonId !== undefined ? payload.currentLessonId : state.currentLessonId,
    currentStepPos: payload.currentStepPos !== undefined ? payload.currentStepPos : state.currentStepPos,
    courseTitle: payload.courseTitle !== undefined ? payload.courseTitle : state.courseTitle,
    totalSteps: payload.totalSteps !== undefined ? payload.totalSteps : state.totalSteps,
    processedSteps: payload.processedSteps !== undefined ? payload.processedSteps : state.processedSteps,
    resetCount: payload.resetCount !== undefined ? payload.resetCount : state.resetCount,
    skippedCount: payload.skippedCount !== undefined ? payload.skippedCount : state.skippedCount,
    errorCount: payload.errorCount !== undefined ? payload.errorCount : state.errorCount,
    lastMessage: payload.lastMessage !== undefined ? payload.lastMessage : state.lastMessage,
    finishedAt:
      nextStatus === 'completed' || nextStatus === 'stopped' || nextStatus === 'error'
        ? payload.finishedAt || state.finishedAt || Date.now()
        : state.finishedAt,
    logs: nextLogs
  };

  return setState(nextState);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state.tabId === tabId && (state.status === 'running' || state.status === 'paused')) {
    await handleStopReset('Вкладка Stepik закрыта — сброс остановлен.');
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await getSettings();
  const state = await getState();
  if (state.status === 'running') {
    await setState({ ...state, status: 'paused', lastMessage: 'Расширение обновлено — процесс на паузе' });
  } else {
    updateBadge(state);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {
        case 'GET_STATE': {
          const [state, settings] = await Promise.all([getState(), getSettings()]);
          sendResponse({ ok: true, state, settings });
          break;
        }
        case 'SAVE_SETTINGS': {
          const settings = await saveSettings(message.settings || {});
          const state = await getState();
          if (state.tabId) {
            chrome.tabs.sendMessage(state.tabId, { type: 'SETTINGS_UPDATED', settings }).catch(() => {});
          }
          sendResponse({ ok: true, settings });
          break;
        }
        case 'START_RESET': {
          const state = await handleStartReset(message);
          sendResponse({ ok: true, state });
          break;
        }
        case 'PAUSE_RESET': {
          const state = await handlePauseReset();
          sendResponse({ ok: true, state });
          break;
        }
        case 'RESUME_RESET': {
          const state = await handleResumeReset();
          sendResponse({ ok: true, state });
          break;
        }
        case 'STOP_RESET': {
          const state = await handleStopReset(message.reason);
          sendResponse({ ok: true, state });
          break;
        }
        case 'CLEAR_LOGS': {
          const state = await getState();
          const updated = await setState({ ...state, logs: [] });
          sendResponse({ ok: true, state: updated });
          break;
        }
        case 'RESET_IDLE': {
          const updated = await setState(createInitialState());
          sendResponse({ ok: true, state: updated });
          break;
        }
        case 'CONTENT_UPDATE': {
          const updated = await handleContentUpdate(message.payload || {}, sender.tab?.id);
          sendResponse({ ok: true, state: updated });
          break;
        }
        case 'CONTENT_READY': {
          const [state, settings] = await Promise.all([getState(), getSettings()]);
          const shouldResume =
            state.status === 'running' &&
            state.mode === 'dom' &&
            sender.tab &&
            state.tabId === sender.tab.id;
          const isSameTab = Boolean(sender.tab && state.tabId === sender.tab.id);
          sendResponse({ ok: true, shouldResume, isSameTab, state, settings });
          break;
        }
        case 'FOCUS_WORK_TAB': {
          const state = await getState();
          if (state.tabId) {
            const tab = await chrome.tabs.update(state.tabId, { active: true });
            if (tab?.windowId) {
              await chrome.windows.update(tab.windowId, { focused: true });
            }
          }
          sendResponse({ ok: true });
          break;
        }
        case 'GET_ACTIVE_TAB_INFO': {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (!tab) {
            sendResponse({ ok: true, tab: null });
            break;
          }
          const isStepik = isStepikUrl(tab.url);
          let pageInfo = null;
          if (isStepik) {
            try {
              await ensureContentScript(tab.id);
              pageInfo = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_INFO' });
            } catch (_) {
              pageInfo = null;
            }
          }
          sendResponse({
            ok: true,
            tab: {
              id: tab.id,
              url: tab.url || '',
              title: tab.title || '',
              isStepik
            },
            pageInfo
          });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
