function loadStoredTransCfg() {
  try {
    const saved = JSON.parse(localStorage.getItem('nai_studio_trans') || '{}') || {};
    const { apiKey, ...settings } = saved;
    if (apiKey) localStorage.setItem('nai_studio_trans', JSON.stringify(settings));
    return saved;
  } catch {
    return {};
  }
}

const legacyApiKey = localStorage.getItem('nai_studio_key') || '';
localStorage.removeItem('nai_studio_key');

const state = {
  mode: localStorage.getItem('studio_mode') === 'video' ? 'video' : 'image',
  configs: { presets: {}, artists: {}, characters: {}, defaultNegativePrompt: '' },
  editingArtistName: null,
  profiles: [],
  activeProfileId: '',
  activeVideoProfileId: '',
  editingProfileId: null,
  storePath: '',
  hasLocalNovelAIKey: false,
  envKeyStatus: {},
  history: [],
  historyFilter: 'all',
  selectedHistory: new Set(),
  managingHistory: false,
  deletingHistory: false,
  currentItem: null,
  count: 1,
  i2iBase64: '',
  videoRefImages: [],
  maskBase64: '',
  characters: [],
  panels: [
    { desc: '' },
    { desc: '' },
    { desc: '' },
    { desc: '' },
  ],
  generating: false,
  videoTasks: [],
  videoPollTimer: null,
  notifiedVideoDone: new Set(),
  legacyApiKey,
  transCfg: loadStoredTransCfg(),
};

const NO_TEXT_POS = 'silent comic, wordless, no text, visual storytelling';
const NO_TEXT_NEG = 'text, speech bubble, thought bubble, dialogue, english text, chinese text, japanese text, sound effects, sfx, caption, subtitle, lettering, speech_bubble, comic text, signature, watermark';

const UC_PRESETS = {
  heavy: 'lowres, {bad}, error, fewer, extra, missing, worst quality, jpeg artifacts, bad quality, watermark, unfinished, displeasing, chromatic aberration, signature, extra digits, artistic error, username, scan, [abstract]',
  light: 'lowres, jpeg artifacts, worst quality, watermark, blurry, very displeasing',
  none: '',
};

const PROFILE_TEMPLATES = {
  custom: {
    name: '自定义视频',
    type: 'openai-video',
    requestStyle: 'auto',
    videoProtocol: 'custom-videos',
    baseUrl: '',
    apiKey: '',
    apiKeyEnv: 'VIDEO_API_KEY',
    models: ['custom-video'],
    translatePrompt: false,
    notes: '通过环境变量 VIDEO_API_KEY 读取密钥，支持 1–60s、16:9 / 9:16、首帧与参考图（合计最多 4 张）',
  },
  imageApi: {
    name: '兼容图像 API（中转站）',
    type: 'openai-image',
    requestStyle: 'openai',
    videoProtocol: 'auto',
    baseUrl: '',
    apiKey: '',
    apiKeyEnv: '',
    models: ['gpt-image-example', 'gpt-image-example-alt'],
    translatePrompt: false,
    notes: '填入中转站 Base URL 与 Key，支持 自定义图像模型',
  },
  grok: {
    name: 'Grok Imagine（中转站）',
    type: 'openai-image',
    requestStyle: 'grok',
    videoProtocol: 'auto',
    baseUrl: '',
    apiKey: '',
    apiKeyEnv: '',
    models: ['grok-imagine-image-2.0', 'grok-imagine-image'],
    translatePrompt: false,
    notes: '填入中转站或 xAI Base URL 与 Key',
  },
  video: {
    name: '视频生成中转站',
    type: 'openai-video',
    requestStyle: 'auto',
    videoProtocol: 'auto',
    baseUrl: '',
    apiKey: '',
    apiKeyEnv: '',
    models: ['grok-imagine-video', 'grok-imagine-video-1.5', 'veo-3.1', 'kling-v2', 'seedance-1-pro'],
    translatePrompt: false,
    notes: '填入视频中转站 Base URL 与 Key，支持 自定义 / Grok / OpenAI / Unified 异步视频接口',
  },
  novelai: {
    name: 'NovelAI 账号',
    type: 'novelai',
    requestStyle: 'auto',
    videoProtocol: 'auto',
    baseUrl: 'https://image.novelai.net',
    apiKey: '',
    apiKeyEnv: '',
    models: ['nai-diffusion-5-full', 'nai-diffusion-4-5-full', 'nai-diffusion-4-full'],
    translatePrompt: true,
    notes: '留空 Key 时自动读取本机 NovelAI 凭据',
  },
};

const $ = id => document.getElementById(id);

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function getProfilesForCurrentMode() {
  if (state.mode === 'video') {
    const vids = state.profiles.filter(p => p.type === 'openai-video');
    return vids.length ? vids : state.profiles;
  }
  const imgs = state.profiles.filter(p => p.type !== 'openai-video');
  return imgs.length ? imgs : state.profiles;
}

function getActiveProfile() {
  const targetId = state.mode === 'video' ? state.activeVideoProfileId : state.activeProfileId;
  const list = getProfilesForCurrentMode();
  return list.find(p => p.id === targetId)
    || state.profiles.find(p => p.id === targetId)
    || list[0]
    || state.profiles[0]
    || null;
}

function getSelectedModel() {
  const sel = $('modelSelect').value;
  if (sel === '__custom__') {
    return $('customModelInput').value.trim();
  }
  return sel || getActiveProfile()?.model || '';
}

function isProfileKeyReady(profile) {
  if (!profile) return false;
  if (profile.apiKey) return true;
  if (profile.apiKeyEnv && state.envKeyStatus?.[profile.id]) return true;
  if (profile.type === 'novelai' && state.hasLocalNovelAIKey) return true;
  return false;
}

function getEffectiveVideoProtocol(profile, model) {
  const explicit = String(profile?.videoProtocol || 'auto').toLowerCase();
  if (['custom-videos', 'grok-videos', 'openai-videos', 'unified-video'].includes(explicit)) {
    return explicit;
  }
  const m = String(model || profile?.model || '').toLowerCase();
  const url = String(profile?.baseUrl || '').toLowerCase();
  if (m.includes('custom')) return 'custom-videos';
  if (m.includes('grok') || url.includes('api.x.ai')) return 'grok-videos';
  return 'openai-videos';
}

function getEffectiveRequestStyle(profile, model) {
  if (!profile || profile.type === 'novelai') return 'novelai';
  if (profile.type === 'openai-video') return 'video';
  if (profile.requestStyle === 'grok' || profile.requestStyle === 'openai') {
    return profile.requestStyle;
  }
  return String(model || '').toLowerCase().includes('grok') ? 'grok' : 'openai';
}

function apiHeaders(extra = {}) {
  const headers = { ...extra };
  const active = getActiveProfile();
  if (active?.id) headers['x-profile-id'] = active.id;
  if (active?.type === 'novelai' && !active.apiKey && state.legacyApiKey) {
    headers['x-novelai-key'] = state.legacyApiKey;
  }
  if (state.transCfg?.baseUrl) headers['x-trans-url'] = state.transCfg.baseUrl;
  if (state.transCfg?.apiKey) headers['x-trans-key'] = state.transCfg.apiKey;
  if (state.transCfg?.model) headers['x-trans-model'] = state.transCfg.model;
  return headers;
}

async function fetchConfigs() {
  const res = await fetch('/api/configs');
  const data = await res.json();
  state.configs = data;

  const presetSel = $('presetSelect');
  presetSel.innerHTML = '<option value="">无预设</option>';
  for (const name of Object.keys(data.presets || {})) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    presetSel.appendChild(opt);
  }

  renderArtistSelector();

  if (!$('negInput').value) {
    $('negInput').value = data.defaultNegativePrompt || '';
  }
}

function renderArtistSelector(selected = $('artistSelect').value) {
  const select = $('artistSelect');
  select.innerHTML = '<option value="">无画师串</option>';
  for (const name of Object.keys(state.configs.artists || {})) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  }
  select.value = selected;
  updateArtistPreview();
}

async function saveArtist(event) {
  event.preventDefault();
  const button = $('btnSaveArtist');
  const message = $('artistSaveMsg');
  if (button.disabled) return;
  button.disabled = true;
  message.textContent = '';
  try {
    const editing = state.editingArtistName;
    const res = await fetch(editing ? `/api/artists/${encodeURIComponent(editing)}` : '/api/artists', {
      method: editing ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('artistNameInput').value,
        artist_tags: $('artistTagsInput').value,
        negative_tags: $('artistNegativeInput').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '画师串保存失败');
    state.configs.artists = data.artists;
    renderArtistSelector(data.name);
    $('artistModal').hidden = true;
    toast(editing ? `已保存「${data.name}」的专属负面词` : `已添加并选用画师串：${data.name}`, 'ok');
    $(editing ? 'btnEditArtist' : 'btnAddArtist').focus();
  } catch (err) {
    message.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

function openArtistModal(name = null) {
  const artist = name ? state.configs.artists?.[name] : null;
  state.editingArtistName = artist ? name : null;
  $('artistForm').reset();
  $('artistModalTitle').textContent = artist ? '编辑画师串专属负面词' : '添加画师串';
  $('artistNameInput').value = artist ? name : '';
  $('artistNameInput').readOnly = Boolean(artist);
  $('artistTagsInput').value = artist?.artist_tags || '';
  $('artistTagsInput').readOnly = Boolean(artist);
  $('artistNegativeInput').value = artist?.negative_tags || '';
  $('artistSaveMsg').textContent = '';
  $('artistModal').hidden = false;
  $(artist ? 'artistNegativeInput' : 'artistNameInput').focus();
}

async function fetchProfiles() {
  const res = await fetch('/api/profiles');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '密钥配置加载失败');
  applyProfilesData(data);
}

function applyProfilesData(data) {
  state.profiles = Array.isArray(data.profiles) ? data.profiles : [];
  state.activeProfileId = data.activeProfileId || state.profiles[0]?.id || '';
  state.activeVideoProfileId = data.activeVideoProfileId || state.profiles.find(p => p.type === 'openai-video')?.id || state.activeProfileId;
  state.storePath = data.storePath || '';
  state.hasLocalNovelAIKey = Boolean(data.hasLocalNovelAIKey);
  state.envKeyStatus = data.envKeyStatus && typeof data.envKeyStatus === 'object' ? data.envKeyStatus : {};
  if (state.storePath) {
    $('storePathHint').textContent = `配置保存在：${state.storePath}（密钥单独保存）`;
  }
  renderModeSwitch();
  renderProfileSelector();
  applyActiveProfileToUI();
  if (!$('keyModal').hidden) {
    renderProfileList();
  }
}

function renderModeSwitch() {
  $('modeSwitch').querySelectorAll('.mode-btn').forEach(btn => {
    const active = btn.dataset.mode === state.mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}

function setMode(nextMode, preferredModel = '') {
  if (!['image', 'video'].includes(nextMode)) return;
  state.mode = nextMode;
  localStorage.setItem('studio_mode', nextMode);
  renderModeSwitch();
  renderProfileSelector();
  applyActiveProfileToUI(preferredModel);
  checkStatus();
  if (nextMode === 'video') {
    refreshVideoTasks();
  }
}

function renderProfileSelector() {
  const sel = $('profileSelect');
  sel.innerHTML = '';
  const list = getProfilesForCurrentMode();
  for (const p of list) {
    const opt = document.createElement('option');
    opt.value = p.id;
    const keyMark = isProfileKeyReady(p) ? '' : ' [未填Key]';
    opt.textContent = `${p.name}${keyMark}`;
    sel.appendChild(opt);
  }
  const active = getActiveProfile();
  if (active) sel.value = active.id;
}

function populateModelSelect(profile, preferredModel = '') {
  const sel = $('modelSelect');
  sel.innerHTML = '';
  const models = Array.isArray(profile?.models) && profile.models.length
    ? [...profile.models]
    : (profile?.model ? [profile.model] : []);

  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  }
  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '手动输入其他模型 ID...';
  sel.appendChild(customOpt);

  const target = preferredModel || profile?.model || models[0] || '__custom__';
  if (models.includes(target)) {
    sel.value = target;
    $('customModelRow').hidden = true;
  } else if (target && target !== '__custom__') {
    sel.value = '__custom__';
    $('customModelInput').value = target;
    $('customModelRow').hidden = false;
  } else {
    sel.value = models[0] || '__custom__';
    $('customModelRow').hidden = sel.value !== '__custom__';
  }
}

function updateGenerateButtonText() {
  if (state.mode === 'video') {
    const hasImg = Boolean(state.i2iBase64) || state.videoRefImages.length > 0;
    $('genBtnText').textContent = hasImg ? '提交图生视频任务' : '提交视频生成任务';
  } else {
    $('genBtnText').textContent = `生成 ${state.count} 张图片`;
  }
}

function updateVideoProtocolUI() {
  const profile = getActiveProfile();
  if (!profile || state.mode !== 'video') return;
  const model = getSelectedModel();
  const proto = getEffectiveVideoProtocol(profile, model);
  const isCustom = proto === 'custom-videos';

  const aspectSel = $('videoAspectSelect');
  for (const opt of aspectSel.options) {
    const allowed = !isCustom || opt.value === '16:9' || opt.value === '9:16';
    opt.hidden = !allowed;
    opt.disabled = !allowed;
  }
  if (isCustom && aspectSel.value !== '16:9' && aspectSel.value !== '9:16') {
    aspectSel.value = '16:9';
  }

  $('videoDurationSelectRow').hidden = isCustom;
  $('customDurationRow').hidden = !isCustom;
  $('videoResolutionRow').hidden = isCustom;
  $('customSpecHint').hidden = !isCustom;
  $('videoRefBlock').hidden = !isCustom;

  const protoLabels = {
    'custom-videos': '自定义视频',
    'grok-videos': 'Grok 视频',
    'openai-videos': 'OpenAI /videos',
    'unified-video': 'Unified 视频',
  };
  $('providerTypeBadge').textContent = protoLabels[proto] || '视频接口';
  renderVideoRefImages();
}

function applyActiveProfileToUI(preferredModel = '') {
  const profile = getActiveProfile();
  if (!profile) return;

  populateModelSelect(profile, preferredModel);
  const isVideo = state.mode === 'video';
  const isNai = !isVideo && profile.type === 'novelai';
  const isOpenAIImage = !isVideo && profile.type !== 'novelai';

  document.querySelectorAll('.image-only').forEach(el => { el.hidden = isVideo; });
  document.querySelectorAll('.video-only').forEach(el => { el.hidden = !isVideo; });
  document.querySelectorAll('.nai-only').forEach(el => { el.hidden = !isNai; });
  document.querySelectorAll('.openai-only').forEach(el => { el.hidden = !isOpenAIImage; });
  document.querySelectorAll('.non-nai-only').forEach(el => { el.hidden = isNai; });

  $('openaiTranslateCheck').checked = Boolean(profile.translatePrompt);
  if (isVideo) {
    $('i2iCardTitle').textContent = '首帧参考图（图生视频 · 可选）';
    $('i2iEmptyText').textContent = '点击或拖拽图片到此作为首帧（留空则为文生视频）';
    $('promptInput').placeholder = '描述镜头运动、场景变化与动作（支持中英文），按 Ctrl+Enter 提交视频任务...';
  } else if (isNai) {
    $('i2iCardTitle').textContent = '图生图 Image2Image';
    $('i2iEmptyText').textContent = '点击或拖拽图片到此作为底图';
    $('promptInput').placeholder = '输入英文 tag 或中文描述，按 Ctrl+Enter 快速生成...';
  } else {
    $('i2iCardTitle').textContent = '图生图 / 图像编辑 (Edits)';
    $('i2iEmptyText').textContent = '点击或拖拽图片到此作为参考图 / 编辑原图';
    $('promptInput').placeholder = '输入自然语言描述（支持中英文），按 Ctrl+Enter 快速生成...';
  }

  let hostHint = '';
  try {
    hostHint = profile.baseUrl ? new URL(profile.baseUrl).host : '未填地址';
  } catch {
    hostHint = profile.baseUrl || '未填地址';
  }
  const keyDesc = profile.apiKey
    ? '已配置密钥'
    : profile.apiKeyEnv
      ? (state.envKeyStatus?.[profile.id] ? `环境变量 ${profile.apiKeyEnv}` : `未检测到环境变量 ${profile.apiKeyEnv}`)
      : '未配置密钥';
  $('profileSummaryHint').textContent = isNai
    ? `NovelAI · ${profile.apiKey ? '独立密钥' : (state.hasLocalNovelAIKey ? '本机默认凭据' : '未配置密钥')}`
    : `${hostHint} · ${keyDesc}`;

  $('statusPillLabel').textContent = isNai ? 'Anlas' : (isVideo ? '视频渠道' : '图像渠道');

  if (isVideo) {
    updateVideoProtocolUI();
  } else if (isNai) {
    $('providerTypeBadge').textContent = 'NovelAI';
  } else {
    updateOpenAIStyleVisibility();
  }

  updateGenerateButtonText();
  updateArtistPreview();
}

function updateOpenAIStyleVisibility() {
  const profile = getActiveProfile();
  if (!profile || state.mode === 'video' || profile.type === 'novelai') return;
  const model = getSelectedModel();
  const style = getEffectiveRequestStyle(profile, model);
  const isGrok = style === 'grok';

  $('openaiSizeRow').hidden = isGrok;
  $('openaiCustomSizeRow').hidden = isGrok || $('openaiSizeSelect').value !== 'custom';
  $('grokAspectBlock').hidden = !isGrok;
  $('openaiComplexityRow').hidden = isGrok;
  $('openaiBackgroundRow').hidden = isGrok;
  $('providerTypeBadge').textContent = isGrok ? 'Grok 风格' : 'OpenAI 兼容';
}

async function checkStatus() {
  const dot = $('keyStatusDot');
  const text = $('keyStatusText');
  const pillVal = $('anlasValue');
  const active = getActiveProfile();
  try {
    const params = new URLSearchParams();
    if (active?.id) params.set('profileId', active.id);
    params.set('mode', state.mode);
    const res = await fetch(`/api/status?${params.toString()}`, { headers: apiHeaders() });
    const data = await res.json();
    if (data.ok) {
      dot.className = 'status-dot ok';
      if (data.providerType === 'novelai') {
        text.textContent = active ? active.name : (data.opus ? 'Opus 已连接' : '密钥有效');
        pillVal.textContent = data.anlas ?? '--';
      } else {
        text.textContent = active?.name || '已连接';
        pillVal.textContent = data.label || '已连接';
      }
      return { ok: true, data };
    }
    dot.className = 'status-dot err';
    text.textContent = active ? `${active.name} · 未就绪` : '密钥未就绪';
    pillVal.textContent = '未连接';
    return { ok: false, error: data.error };
  } catch (err) {
    dot.className = 'status-dot err';
    text.textContent = '连接失败';
    pillVal.textContent = '--';
    return { ok: false, error: err.message };
  }
}

/* ─── 历史画廊（同时支持图片与视频） ─── */
function getFilteredHistory() {
  if (state.historyFilter === 'all') return state.history;
  return state.history.filter(item => (item.mediaType || 'image') === state.historyFilter);
}

async function loadHistory(selectFirst = false) {
  const res = await fetch('/api/history');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '历史作品加载失败');
  state.history = data.items || [];
  const existing = new Set(state.history.map(item => item.id));
  state.selectedHistory = new Set([...state.selectedHistory].filter(id => existing.has(id)));
  if (state.currentItem && !existing.has(state.currentItem.id)) clearCurrentItem();
  renderHistory();
  if (selectFirst && state.history.length && !state.currentItem) {
    selectItem(state.history[0]);
  }
}

function clearCurrentItem() {
  state.currentItem = null;
  $('mainImage').hidden = true;
  $('mainImage').removeAttribute('src');
  const vid = $('mainVideo');
  vid.pause();
  vid.hidden = true;
  vid.removeAttribute('src');
  vid.load();
  $('canvasToolbar').hidden = true;
  $('emptyState').hidden = false;
}

function updateHistoryControls() {
  const visible = getFilteredHistory();
  const count = state.selectedHistory.size;
  $('historyCount').textContent = state.history.length;
  $('historyEmpty').hidden = visible.length > 0;
  $('historySelection').hidden = !state.managingHistory;
  $('btnManageHistory').textContent = state.managingHistory ? '取消选择' : '选择';
  $('btnManageHistory').setAttribute('aria-pressed', String(state.managingHistory));
  $('btnManageHistory').disabled = state.deletingHistory || !visible.length;
  $('btnRefreshHistory').disabled = state.deletingHistory;
  $('historySelectedCount').textContent = `已选 ${count} 项`;
  $('historySelectAll').checked = count > 0 && count === visible.length;
  $('historySelectAll').indeterminate = count > 0 && count < visible.length;
  $('historySelectAll').disabled = state.deletingHistory || !visible.length;
  $('btnDeleteSelected').disabled = state.deletingHistory || !count;
  $('btnDeleteSelected').textContent = state.deletingHistory ? '正在删除…' : `删除所选${count ? `（${count}）` : ''}`;
  $('btnDeleteCurrent').disabled = state.deletingHistory;
}

function renderHistory() {
  const grid = $('historyGrid');
  const scrollTop = grid.scrollTop;
  grid.innerHTML = '';
  const items = getFilteredHistory();
  for (const item of items) {
    const isVideo = (item.mediaType || 'image') === 'video';
    const selected = state.selectedHistory.has(item.id);
    const div = document.createElement('div');
    div.className = 'history-item' + (state.currentItem?.id === item.id ? ' active' : '')
      + (state.managingHistory && selected ? ' selected' : '');
    div.dataset.historyId = item.id;
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'history-preview';
    preview.setAttribute('aria-label', `预览 ${item.filename}`);
    if (isVideo) {
      const vid = document.createElement('video');
      vid.src = item.url;
      vid.muted = true;
      vid.preload = 'metadata';
      preview.appendChild(vid);
      const badge = document.createElement('span');
      badge.className = 'history-video-badge';
      badge.textContent = `▶ ${item.meta?.duration ? `${item.meta.duration}s` : '视频'}`;
      div.appendChild(badge);
    } else {
      const img = document.createElement('img');
      img.src = item.url;
      img.loading = 'lazy';
      img.alt = item.filename;
      preview.appendChild(img);
    }
    preview.addEventListener('click', () => selectItem(item));
    div.appendChild(preview);
    if (state.managingHistory) {
      const label = document.createElement('label');
      label.className = 'history-check';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected;
      checkbox.disabled = state.deletingHistory;
      checkbox.setAttribute('aria-label', `选择 ${item.filename}`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.selectedHistory.add(item.id);
        else state.selectedHistory.delete(item.id);
        div.classList.toggle('selected', checkbox.checked);
        updateHistoryControls();
      });
      label.appendChild(checkbox);
      div.appendChild(label);
    }
    grid.appendChild(div);
  }
  grid.scrollTop = scrollTop;
  updateHistoryControls();
}

async function deleteHistoryItems(ids) {
  if (state.deletingHistory || !ids.length) return;
  if (!window.confirm(`确定删除这 ${ids.length} 个历史作品吗？\n本地文件也会被永久删除，无法撤销。`)) return;
  state.deletingHistory = true;
  renderHistory();
  let deletedCount = 0;
  const failed = [];
  try {
    for (let offset = 0; offset < ids.length; offset += 500) {
      const res = await fetch('/api/history', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids.slice(offset, offset + 500) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '删除失败');
      const deleted = new Set(data.deleted || []);
      deletedCount += deleted.size;
      state.history = state.history.filter(item => !deleted.has(item.id));
      for (const id of deleted) state.selectedHistory.delete(id);
      if (deleted.has(state.currentItem?.id)) {
        clearCurrentItem();
        if (state.history.length) selectItem(state.history[0]);
      }
      failed.push(...(data.failed || []));
    }
    if (failed.length) toast(`已删除 ${deletedCount} 项，${failed.length} 项失败：${failed[0].error}。可重试。`, 'err');
    else toast(`已删除 ${deletedCount} 个作品`, 'ok');
  } catch (err) {
    toast(`已删除 ${deletedCount} 项；${err.message || '删除失败'}，其余可重试`, 'err');
  } finally {
    state.deletingHistory = false;
    renderHistory();
  }
}

function selectItem(item) {
  state.currentItem = item;
  const isVideo = (item.mediaType || item.meta?.mediaType || 'image') === 'video';
  $('emptyState').hidden = true;

  const imgEl = $('mainImage');
  const vidEl = $('mainVideo');
  if (isVideo) {
    imgEl.hidden = true;
    imgEl.removeAttribute('src');
    vidEl.hidden = false;
    vidEl.src = item.url;
    vidEl.load();
    vidEl.play().catch(() => {});
  } else {
    vidEl.pause();
    vidEl.hidden = true;
    vidEl.removeAttribute('src');
    imgEl.hidden = false;
    imgEl.src = item.url;
  }

  $('canvasToolbar').hidden = false;
  const m = item.meta;
  $('metaModel').textContent = m?.model || '--';
  const sizeText = isVideo
    ? [m?.aspect_ratio, m?.resolution, m?.duration ? `${m.duration}s` : ''].filter(Boolean).join(' · ') || 'Video'
    : m?.aspect_ratio
      ? `${m.aspect_ratio}${m.resolution ? ` · ${m.resolution}` : ''}`
      : m?.size
        ? m.size
        : `${m?.width || '--'} × ${m?.height || '--'}`;
  $('metaSize').textContent = sizeText;
  $('metaSeed').textContent = `Seed: ${item.seed ?? '--'}`;
  $('metaSeed').hidden = isVideo || item.seed == null;
  $('btnReuseSeed').hidden = isVideo || item.seed == null;
  $('btnUseAsI2i').hidden = isVideo;
  $('btnSendToVideo').hidden = isVideo;
  $('btnDownload').href = item.url;
  $('btnDownload').download = item.filename;
  for (const tile of $('historyGrid').children) {
    tile.classList.toggle('active', tile.dataset.historyId === item.id);
  }
}

async function applyMetaToForm(item) {
  const m = item?.meta;
  if (!m) {
    toast('该作品没有可回填的元数据', 'err');
    return;
  }
  const targetMode = (item.mediaType === 'video' || m.mediaType === 'video' || m.providerType === 'openai-video')
    ? 'video'
    : 'image';

  if (targetMode !== state.mode) {
    setMode(targetMode, m.model || '');
  }

  const currentId = targetMode === 'video' ? state.activeVideoProfileId : state.activeProfileId;
  if (m.profileId && state.profiles.some(p => p.id === m.profileId) && m.profileId !== currentId) {
    await switchActiveProfile(m.profileId, m.model || '');
  } else {
    populateModelSelect(getActiveProfile(), m.model || '');
    updateOpenAIStyleVisibility();
  }

  $('promptInput').value = m.prompt || '';
  if (targetMode === 'video') {
    if (m.aspect_ratio) $('videoAspectSelect').value = m.aspect_ratio;
    if (m.duration) {
      $('videoDurationSelect').value = String(m.duration);
      $('customDurationInput').value = String(m.duration);
    }
    if (m.resolution && ['480p', '720p', '1080p'].includes(m.resolution)) {
      $('videoResolutionSelect').value = m.resolution;
    }
    updateVideoProtocolUI();
    toast('已回填视频提示词与参数', 'ok');
    return;
  }

  if (m.negative_prompt != null) $('negInput').value = m.negative_prompt;
  // 历史记录已保存合并后的提示词，回填时不再次附加画师负面词。
  $('artistSelect').value = '';
  updateArtistPreview();
  if (m.width) $('widthInput').value = m.width;
  if (m.height) $('heightInput').value = m.height;
  syncSizePreset();
  if (m.size) {
    const exists = [...$('openaiSizeSelect').options].some(o => o.value === m.size);
    if (exists) {
      $('openaiSizeSelect').value = m.size;
      $('openaiCustomSizeRow').hidden = true;
    } else {
      $('openaiSizeSelect').value = 'custom';
      $('openaiCustomSizeInput').value = m.size;
      $('openaiCustomSizeRow').hidden = false;
    }
  }
  if (m.aspect_ratio) $('grokAspectSelect').value = m.aspect_ratio;
  if (m.resolution) $('grokResolutionSelect').value = m.resolution;
  if (m.quality) $('openaiQualitySelect').value = m.quality;
  if (m.complexity) $('openaiComplexitySelect').value = m.complexity;
  if (m.background) $('openaiBackgroundSelect').value = m.background;

  if (m.steps) { $('stepsRange').value = m.steps; $('stepsVal').textContent = m.steps; }
  if (m.scale != null) { $('scaleRange').value = m.scale; $('scaleVal').textContent = Number(m.scale).toFixed(1); }
  if (m.cfg_rescale != null) $('rescaleInput').value = m.cfg_rescale;
  if (m.sampler) $('samplerSelect').value = m.sampler;
  if (m.noise_schedule) $('scheduleSelect').value = m.noise_schedule;
  $('varietyCheck').checked = Boolean(m.variety);
  if (item.seed != null) $('seedInput').value = item.seed;
  if (Array.isArray(m.characterPrompts)) {
    state.characters = m.characterPrompts.map(c => ({
      prompt: c.prompt || '',
      uc: c.uc || '',
      center: c.center || { x: 0.5, y: 0.5 },
    }));
    $('useCoordsCheck').checked = Boolean(m.use_coords);
    renderCharacters();
  }
  toast('已回填提示词与参数', 'ok');
}

function syncSizePreset() {
  const key = `${$('widthInput').value}x${$('heightInput').value}`;
  const sel = $('sizePresetSelect');
  const exists = [...sel.options].some(o => o.value === key);
  sel.value = exists ? key : 'custom';
}

function updateArtistPreview() {
  const active = getActiveProfile();
  const selected = $('artistSelect').value;
  const selectedArtist = state.configs.artists?.[selected];
  $('btnEditArtist').disabled = !selectedArtist;
  $('artistNegativeToggle').disabled = !selectedArtist;
  $('artistNegativeLabel').textContent = selectedArtist
    ? `「${selected}」${selectedArtist.negative_tags?.trim() ? '已保存专属负面词' : '尚未设置专属负面词'}，可在“编辑画师负面词”中修改。`
    : '专属负面词请在画师串中编辑保存。';
  $('negativeProviderHint').textContent = active?.type === 'novelai'
    ? '生成时合并通用负面词与已启用的画师专属负面词；可关闭专属负面词，以当前填写内容为准。'
    : '负面词会作为“避免出现的内容”附加到生成指令中，与正向要求冲突时优先遵循正向要求。';
  if (state.mode === 'video' || active?.type !== 'novelai') {
    $('artistPreview').textContent = '';
    return;
  }
  const name = $('artistSelect').value;
  const artist = state.configs.artists?.[name];
  if (!artist) {
    $('artistPreview').textContent = '';
    return;
  }
  $('artistPreview').textContent = `已选画师串: ${name}`;
}

function buildFinalNegativePrompt() {
  const common = $('negInput').value.trim();
  const active = getActiveProfile();
  const artist = state.configs.artists?.[$('artistSelect').value];
  const useArtist = state.mode === 'image' && active?.type === 'novelai'
    && artist && $('artistNegativeToggle').checked;
  return [common, useArtist ? artist.negative_tags?.trim() : ''].filter(Boolean).join(', ');
}

function buildFinalPrompt() {
  const userPrompt = $('promptInput').value.trim();
  if (!userPrompt) return '';
  const active = getActiveProfile();
  if (state.mode === 'video' || active?.type !== 'novelai') {
    return userPrompt;
  }
  const parts = [];
  const artistName = $('artistSelect').value;
  const artist = state.configs.artists?.[artistName];
  if (artist?.artist_tags) parts.push(artist.artist_tags.trim());
  if ($('qualityToggle').checked) {
    parts.push(artist?.quality_tags?.trim() || 'masterpiece, best quality, very aesthetic, absurdres');
  }
  parts.push(userPrompt);
  return parts.filter(Boolean).join(', ');
}

function renderCharacters() {
  $('charCount').textContent = state.characters.length;
  const list = $('charList');
  list.innerHTML = '';
  const showCoords = $('useCoordsCheck').checked;
  state.characters.forEach((ch, idx) => {
    const div = document.createElement('div');
    div.className = 'char-item';
    div.innerHTML = `
      <div class="char-item-head">
        <span class="label-xs">角色 #${idx + 1}</span>
        <button class="btn btn-sm btn-danger" data-del="${idx}">移除</button>
      </div>
      <textarea class="textarea" rows="2" placeholder="角色正向提示词..." data-pos="${idx}">${ch.prompt}</textarea>
      <textarea class="textarea mt-4" rows="1" placeholder="角色负面提示词（可选）..." data-neg="${idx}">${ch.uc}</textarea>
      ${showCoords ? `
        <div class="char-coords">
          <span class="label-xs">X</span>
          <input type="number" class="input input-xs" min="0" max="1" step="0.05" value="${ch.center.x}" data-cx="${idx}" />
          <span class="label-xs">Y</span>
          <input type="number" class="input input-xs" min="0" max="1" step="0.05" value="${ch.center.y}" data-cy="${idx}" />
        </div>
      ` : ''}
    `;
    list.appendChild(div);
  });

  list.querySelectorAll('[data-del]').forEach(btn => {
    btn.onclick = () => {
      state.characters.splice(Number(btn.dataset.del), 1);
      renderCharacters();
    };
  });
  list.querySelectorAll('[data-pos]').forEach(el => {
    el.oninput = () => { state.characters[Number(el.dataset.pos)].prompt = el.value; };
  });
  list.querySelectorAll('[data-neg]').forEach(el => {
    el.oninput = () => { state.characters[Number(el.dataset.neg)].uc = el.value; };
  });
  list.querySelectorAll('[data-cx]').forEach(el => {
    el.oninput = () => { state.characters[Number(el.dataset.cx)].center.x = Number(el.value) || 0.5; };
  });
  list.querySelectorAll('[data-cy]').forEach(el => {
    el.oninput = () => { state.characters[Number(el.dataset.cy)].center.y = Number(el.value) || 0.5; };
  });
}

function renderVideoRefImages() {
  const list = $('videoRefList');
  if (!list) return;
  list.innerHTML = '';
  const maxTotal = 4;
  const maxRefs = state.i2iBase64 ? maxTotal - 1 : maxTotal;
  if (state.videoRefImages.length > maxRefs) {
    state.videoRefImages = state.videoRefImages.slice(0, maxRefs);
  }
  state.videoRefImages.forEach((dataUrl, idx) => {
    const item = document.createElement('div');
    item.className = 'video-ref-item';
    const img = document.createElement('img');
    img.src = dataUrl;
    img.alt = `参考图 ${idx + 1}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'video-ref-remove';
    rm.textContent = '×';
    rm.title = '移除参考图';
    rm.onclick = () => {
      state.videoRefImages.splice(idx, 1);
      renderVideoRefImages();
      updateGenerateButtonText();
    };
    item.appendChild(img);
    item.appendChild(rm);
    list.appendChild(item);
  });
  const totalCount = (state.i2iBase64 ? 1 : 0) + state.videoRefImages.length;
  if (state.mode === 'video') {
    $('i2iBadge').hidden = totalCount === 0;
    $('i2iBadge').textContent = state.i2iBase64
      ? (state.videoRefImages.length ? `首帧 + ${state.videoRefImages.length} 参考图` : '首帧已加载')
      : `${state.videoRefImages.length} 参考图`;
  }
}

async function addVideoRefFiles(files) {
  const maxBytes = 10 * 1024 * 1024;
  const maxTotal = 4;
  for (const file of files) {
    const total = (state.i2iBase64 ? 1 : 0) + state.videoRefImages.length;
    if (total >= maxTotal) {
      toast('首帧与参考图合计最多 4 张', 'err');
      break;
    }
    if (file.size > maxBytes) {
      toast(`${file.name} 超过 10 MiB 限制，已跳过`, 'err');
      continue;
    }
    state.videoRefImages.push(await readFileAsDataUrl(file));
  }
  renderVideoRefImages();
  updateGenerateButtonText();
}

function setI2iImage(dataUrl) {
  state.i2iBase64 = dataUrl;
  state.maskBase64 = '';
  $('i2iEmpty').hidden = true;
  $('i2iPreviewWrap').hidden = false;
  $('i2iPreviewImg').src = dataUrl;
  $('i2iBadge').hidden = false;
  $('i2iBadge').textContent = state.mode === 'video' ? '首帧已加载' : '已加载底图';
  $('maskStatusText').textContent = '';
  $('secImg2Img').classList.remove('collapsed');
  renderVideoRefImages();
  updateGenerateButtonText();
}

function clearI2iImage() {
  state.i2iBase64 = '';
  state.maskBase64 = '';
  $('i2iEmpty').hidden = false;
  $('i2iPreviewWrap').hidden = true;
  $('i2iBadge').hidden = true;
  $('maskStatusText').textContent = '';
  renderVideoRefImages();
  updateGenerateButtonText();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function buildGenerateRequestPayload(promptOverride = null, extra = {}) {
  const active = getActiveProfile();
  const model = getSelectedModel();
  const isNai = active?.type === 'novelai';
  const seedVal = $('seedInput').value.trim();

  const payload = {
    profileId: active?.id || '',
    prompt: promptOverride ?? buildFinalPrompt(),
    negative_prompt: buildFinalNegativePrompt(),
    model,
    count: state.count,
    image_base64: state.i2iBase64 || undefined,
    mask_base64: state.maskBase64 || undefined,
  };

  if (isNai) {
    Object.assign(payload, {
      translatePrompt: Boolean(active?.translatePrompt ?? true),
      width: Number($('widthInput').value) || 832,
      height: Number($('heightInput').value) || 1216,
      steps: Number($('stepsRange').value) || 28,
      scale: Number($('scaleRange').value) || 7,
      cfg_rescale: Number($('rescaleInput').value) || 0,
      sampler: $('samplerSelect').value,
      noise_schedule: $('scheduleSelect').value,
      variety: $('varietyCheck').checked,
      seed: seedVal === '' ? null : Number(seedVal),
      characterPrompts: state.characters,
      use_coords: $('useCoordsCheck').checked,
      strength: Number($('strengthRange').value),
      noise: Number($('noiseRange').value),
    });
  } else {
    const style = getEffectiveRequestStyle(active, model);
    const sizeVal = $('openaiSizeSelect').value === 'custom'
      ? $('openaiCustomSizeInput').value.trim()
      : $('openaiSizeSelect').value;
    Object.assign(payload, {
      translatePrompt: $('openaiTranslateCheck').checked,
      size: style === 'grok' ? '' : sizeVal,
      aspect_ratio: style === 'grok' ? $('grokAspectSelect').value : '',
      resolution: style === 'grok' ? $('grokResolutionSelect').value : '',
      quality: $('openaiQualitySelect').value,
      complexity: style === 'grok' ? '' : $('openaiComplexitySelect').value,
      background: style === 'grok' ? '' : $('openaiBackgroundSelect').value,
    });
  }

  return Object.assign(payload, extra);
}

async function generateImages() {
  if (state.generating) return;
  const prompt = buildFinalPrompt();
  if (!prompt) {
    toast('请先输入提示词', 'err');
    return;
  }
  const model = getSelectedModel();
  if (!model) {
    toast('请先选择或填写模型 ID', 'err');
    return;
  }

  const active = getActiveProfile();
  state.generating = true;
  $('btnGenerate').disabled = true;
  $('loadingOverlay').hidden = false;
  $('loadingText').textContent = `正在使用 ${model} 生成 ${state.count} 张图片...`;

  try {
    const payload = buildGenerateRequestPayload(prompt);
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || '生成失败');
    }
    if (data.images?.length) {
      await loadHistory(false);
      const latest = data.images[data.images.length - 1];
      selectItem(latest);
      toast(`生成完成（${data.images.length} 张 · ${active?.name || model}）`, 'ok');
      if (active?.type === 'novelai') checkStatus();
    }
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.generating = false;
    $('btnGenerate').disabled = false;
    $('loadingOverlay').hidden = true;
  }
}

/* ─── 视频生成提交与后台任务轮询 ─── */
function renderVideoTasks() {
  const list = $('videoTaskList');
  const runningCount = state.videoTasks.filter(t => ['queued', 'running', 'downloading'].includes(t.status)).length;
  $('videoTaskCount').textContent = state.videoTasks.length;
  $('videoRunningBadge').hidden = runningCount === 0;
  $('videoRunningBadge').textContent = runningCount;

  if (!state.videoTasks.length) {
    list.innerHTML = '<p class="hint-text">提交后自动后台轮询进度，完成后保存到本地并展示在画廊。</p>';
    return;
  }

  list.innerHTML = '';
  for (const t of state.videoTasks) {
    const div = document.createElement('div');
    const done = t.status === 'completed' && t.item;
    div.className = `video-task-item${done ? ' clickable' : ''}`;
    const stateLabels = {
      queued: '排队中',
      running: `生成中${t.progress != null ? ` ${t.progress}%` : ''}`,
      downloading: '正在保存视频…',
      timeout_unverified: '创建超时 · 请先核对原任务',
      completed: '已完成 · 点击播放',
      failed: '失败',
    };
    const stateCls = t.status === 'completed'
      ? 'completed'
      : (t.status === 'failed' || t.status === 'timeout_unverified' ? 'failed' : 'running');

    const top = document.createElement('div');
    top.className = 'video-task-top';
    const modelEl = document.createElement('span');
    modelEl.className = 'video-task-model';
    modelEl.textContent = `${t.model} · ${t.aspect_ratio || '--'}${t.duration ? ` · ${t.duration}s` : ''}`;
    const stEl = document.createElement('span');
    stEl.className = `video-task-state ${stateCls}`;
    stEl.textContent = stateLabels[t.status] || t.status;
    top.appendChild(modelEl);
    top.appendChild(stEl);
    div.appendChild(top);

    const promptEl = document.createElement('div');
    promptEl.className = 'video-task-prompt';
    promptEl.textContent = t.prompt;
    div.appendChild(promptEl);

    if (t.remoteTaskId || t.mediaSource) {
      const metaEl = document.createElement('div');
      metaEl.className = 'video-task-meta';
      const parts = [];
      if (t.remoteTaskId) parts.push(`ID: ${t.remoteTaskId}`);
      if (t.taskMode === 'native-sync') parts.push('同步返回');
      if (t.mediaSource) parts.push(t.mediaSource);
      metaEl.textContent = parts.join(' · ');
      div.appendChild(metaEl);
    }

    if (['queued', 'running', 'downloading'].includes(t.status)) {
      const bar = document.createElement('div');
      bar.className = 'video-progress-bar';
      const fill = document.createElement('div');
      fill.className = 'video-progress-fill';
      fill.style.width = `${Math.max(8, Number(t.progress) || 12)}%`;
      bar.appendChild(fill);
      div.appendChild(bar);
    }
    if ((t.status === 'failed' || t.status === 'timeout_unverified') && t.error) {
      const errEl = document.createElement('div');
      errEl.className = 'video-task-err';
      errEl.textContent = t.error;
      div.appendChild(errEl);
    }

    const actions = document.createElement('div');
    actions.className = 'video-task-actions';
    if (t.remoteTaskId && t.status !== 'completed') {
      const btnPoll = document.createElement('button');
      btnPoll.type = 'button';
      btnPoll.className = 'chip';
      btnPoll.textContent = '立即查询状态';
      btnPoll.onclick = async e => {
        e.stopPropagation();
        await manualPollVideoTask(t.id);
      };
      actions.appendChild(btnPoll);
    }
    if (t.status === 'timeout_unverified') {
      const btnDismiss = document.createElement('button');
      btnDismiss.type = 'button';
      btnDismiss.className = 'chip';
      btnDismiss.textContent = '已核对无任务，解除防重';
      btnDismiss.onclick = async e => {
        e.stopPropagation();
        await dismissTimeoutVideoTask(t.id);
      };
      actions.appendChild(btnDismiss);
    }
    if (actions.childNodes.length) {
      div.appendChild(actions);
    }
    if (done) {
      div.onclick = () => selectItem(t.item);
    }
    list.appendChild(div);
  }
}

async function manualPollVideoTask(taskId) {
  try {
    const res = await fetch(`/api/video/tasks/${encodeURIComponent(taskId)}/poll`, {
      method: 'POST',
      headers: apiHeaders(),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '查询失败');
    await refreshVideoTasks();
    toast(`已刷新状态：${data.task?.rawStatus || data.task?.status || 'ok'}`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function dismissTimeoutVideoTask(taskId) {
  try {
    const res = await fetch(`/api/video/tasks/${encodeURIComponent(taskId)}/dismiss`, {
      method: 'POST',
      headers: apiHeaders(),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '操作失败');
    await refreshVideoTasks();
    toast('已解除超时防重标记，可重新提交', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function attachRemoteVideoTask() {
  const rid = $('attachTaskIdInput').value.trim();
  if (!rid) {
    toast('请输入要查询的 request_id', 'err');
    return;
  }
  const active = getActiveProfile();
  $('btnAttachVideoTask').disabled = true;
  try {
    const res = await fetch('/api/video/tasks/attach', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        profileId: active?.id || '',
        remoteTaskId: rid,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '查询任务失败');
    $('attachTaskIdInput').value = '';
    await refreshVideoTasks();
    if (data.task?.status === 'completed' && data.task?.item) {
      await loadHistory(false);
      selectItem(data.task.item);
      toast(`原任务已完成并下载（${rid}）`, 'ok');
    } else {
      toast(`已接管任务 ${rid}，状态：${data.task?.rawStatus || data.task?.status}`, 'ok');
      scheduleVideoPolling();
    }
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    $('btnAttachVideoTask').disabled = false;
  }
}

function scheduleVideoPolling() {
  const hasActive = state.videoTasks.some(t => ['queued', 'running', 'downloading'].includes(t.status));
  if (!hasActive) {
    if (state.videoPollTimer) {
      clearInterval(state.videoPollTimer);
      state.videoPollTimer = null;
    }
    return;
  }
  if (!state.videoPollTimer) {
    state.videoPollTimer = setInterval(refreshVideoTasks, 3000);
  }
}

async function refreshVideoTasks() {
  try {
    const res = await fetch('/api/video/tasks');
    const data = await res.json();
    if (!res.ok) return;
    const prevMap = new Map(state.videoTasks.map(t => [t.id, t]));
    state.videoTasks = data.tasks || [];

    let newlyCompleted = null;
    for (const t of state.videoTasks) {
      const prev = prevMap.get(t.id);
      if (t.status === 'completed' && t.item && !state.notifiedVideoDone.has(t.id)) {
        state.notifiedVideoDone.add(t.id);
        if (prev && prev.status !== 'completed') {
          newlyCompleted = t;
        }
      } else if (t.status === 'failed' && prev && prev.status !== 'failed') {
        toast(`视频任务失败：${t.error || t.model}`, 'err');
      }
    }

    renderVideoTasks();
    scheduleVideoPolling();

    if (newlyCompleted) {
      await loadHistory(false);
      selectItem(newlyCompleted.item);
      toast(`视频生成完成（${newlyCompleted.model}）`, 'ok');
    }
  } catch { /* ignore polling network hiccup */ }
}

async function submitVideoTask() {
  const prompt = $('promptInput').value.trim();
  if (!prompt) {
    toast('请先输入视频提示词', 'err');
    return;
  }
  const model = getSelectedModel();
  if (!model) {
    toast('请先选择或填写视频模型 ID', 'err');
    return;
  }
  const active = getActiveProfile();
  const proto = getEffectiveVideoProtocol(active, model);
  const isCustom = proto === 'custom-videos';
  const duration = isCustom
    ? Number($('customDurationInput').value)
    : (Number($('videoDurationSelect').value) || 5);
  const aspectRatio = $('videoAspectSelect').value;

  if (isCustom) {
    if (!Number.isInteger(duration) || duration < 1 || duration > 60) {
      toast('自定义视频时长必须为 1–60 的整数秒', 'err');
      return;
    }
    if (aspectRatio !== '16:9' && aspectRatio !== '9:16') {
      toast('此协议仅支持 16:9 或 9:16 比例', 'err');
      return;
    }
    const totalImages = (state.i2iBase64 ? 1 : 0) + state.videoRefImages.length;
    if (totalImages > 4) {
      toast('此协议首帧与参考图合计最多 4 张', 'err');
      return;
    }
  }

  $('btnGenerate').disabled = true;
  try {
    const reqBody = {
      profileId: active?.id || '',
      model,
      prompt,
      aspect_ratio: aspectRatio,
      duration,
      translatePrompt: $('openaiTranslateCheck').checked,
      image_base64: state.i2iBase64 || undefined,
    };
    if (isCustom) {
      if (state.videoRefImages.length) {
        reqBody.reference_images = state.videoRefImages.map(url => ({ url }));
      }
    } else {
      reqBody.resolution = $('videoResolutionSelect').value;
    }

    const res = await fetch('/api/video/generate', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(reqBody),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.task) {
        state.videoTasks = [data.task, ...state.videoTasks.filter(t => t.id !== data.task.id)];
        renderVideoTasks();
      }
      throw new Error(data.error || '提交视频任务失败');
    }
    const task = data.task;
    if (task) {
      state.videoTasks = [task, ...state.videoTasks.filter(t => t.id !== task.id)];
      renderVideoTasks();
      if (task.status === 'completed' && task.item) {
        state.notifiedVideoDone.add(task.id);
        await loadHistory(false);
        selectItem(task.item);
        toast(`视频已生成并保存（${task.model}）`, 'ok');
      } else if (task.status === 'failed') {
        toast(`视频任务失败：${task.error}`, 'err');
      } else {
        toast('视频任务已提交并持久化，后台自动轮询进度中（期间可自由切换生图）', 'ok');
        scheduleVideoPolling();
      }
    }
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    $('btnGenerate').disabled = false;
  }
}

/* ─── 多密钥库管理弹窗逻辑 ─── */
function renderProfileList() {
  const list = $('profileList');
  list.innerHTML = '';
  for (const p of state.profiles) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile-item' + (p.id === state.editingProfileId ? ' editing' : '');
    const isActive = p.id === state.activeProfileId || p.id === state.activeVideoProfileId;
    const hasKey = isProfileKeyReady(p);
    const top = document.createElement('div');
    top.className = 'profile-item-top';
    const nameEl = document.createElement('span');
    nameEl.className = 'profile-item-name';
    nameEl.textContent = p.name;
    top.appendChild(nameEl);
    if (isActive) {
      const badge = document.createElement('span');
      badge.className = 'badge-active';
      badge.textContent = p.type === 'openai-video' ? '视频默认' : '图像默认';
      top.appendChild(badge);
    }
    btn.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'profile-item-meta';
    const typeLabel = p.type === 'novelai' ? 'NovelAI' : (p.type === 'openai-video' ? '🎬 视频' : '🎨 图像');
    const keyBadge = document.createElement('span');
    keyBadge.className = `badge-key-state${hasKey ? ' has-key' : ''}`;
    keyBadge.textContent = hasKey ? (p.apiKey ? '已有Key' : (p.apiKeyEnv?.startsWith('STUDIO_VAULT_') ? '本机加密Key' : (p.apiKeyEnv ? '环境变量Key' : '本机Key'))) : '未填Key';
    meta.appendChild(keyBadge);
    meta.append(` ${typeLabel} · ${p.model || '未填模型'}`);
    btn.appendChild(meta);

    btn.onclick = () => loadProfileIntoEditor(p);
    list.appendChild(btn);
  }
}

function updateProfileEditorFieldsByType() {
  const type = $('profType').value;
  $('profStyleWrap').hidden = type !== 'openai-image';
  $('profVideoProtoWrap').hidden = type !== 'openai-video';
  $('btnFetchModels').hidden = type === 'novelai';
}

function loadProfileIntoEditor(profile) {
  state.editingProfileId = profile?.id || null;
  $('profName').value = profile?.name || '';
  $('profType').value = profile?.type || 'openai-image';
  $('profStyle').value = profile?.requestStyle || 'auto';
  $('profVideoProto').value = profile?.videoProtocol || 'auto';
  $('profBaseUrl').value = profile?.baseUrl || (profile?.type === 'novelai' ? 'https://image.novelai.net' : '');
  $('profApiKeyEnv').value = profile?.apiKeyEnv || '';
  $('profApiKey').value = profile?.apiKey || '';
  $('profApiKey').type = 'password';
  $('btnToggleKeyVis').textContent = '显示明文';
  const models = Array.isArray(profile?.models) && profile.models.length
    ? [...profile.models]
    : (profile?.model ? [profile.model] : []);
  if (profile?.model && models.includes(profile.model)) {
    models.splice(models.indexOf(profile.model), 1);
    models.unshift(profile.model);
  }
  $('profModels').value = models.join('\n');
  $('profTranslate').checked = Boolean(profile?.translatePrompt);
  $('profNotes').value = profile?.notes || '';
  $('keyCheckMsg').textContent = '';
  $('keyCheckMsg').className = 'status-msg mt-10';
  $('btnDeleteProfile').disabled = !state.editingProfileId || state.profiles.length <= 1;
  updateProfileEditorFieldsByType();
  renderProfileList();
}

function collectEditorDraft() {
  const models = $('profModels').value
    .split(/[\r\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return {
    id: state.editingProfileId || undefined,
    name: $('profName').value.trim(),
    type: $('profType').value,
    requestStyle: $('profStyle').value,
    videoProtocol: $('profVideoProto').value,
    baseUrl: $('profBaseUrl').value.trim(),
    apiKeyEnv: $('profApiKeyEnv').value.trim(),
    apiKey: $('profApiKey').value.trim(),
    model: models[0] || '',
    models,
    translatePrompt: $('profTranslate').checked,
    notes: $('profNotes').value.trim(),
  };
}

function openKeyModal() {
  const current = getActiveProfile();
  loadProfileIntoEditor(current);
  $('keyModal').hidden = false;
}

async function switchActiveProfile(id, preferredModel = '') {
  const res = await fetch('/api/profiles/active', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, mode: state.mode }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '切换失败');
  applyProfilesData(data);
  if (preferredModel) {
    populateModelSelect(getActiveProfile(), preferredModel);
    updateOpenAIStyleVisibility();
  }
  await checkStatus();
}

async function saveEditorProfile() {
  const draft = collectEditorDraft();
  if (!draft.name) {
    $('keyCheckMsg').className = 'status-msg mt-10 err';
    $('keyCheckMsg').textContent = '请先填写配置名称';
    return;
  }
  const res = await fetch('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...draft, activate: true }),
  });
  const data = await res.json();
  if (!res.ok) {
    $('keyCheckMsg').className = 'status-msg mt-10 err';
    $('keyCheckMsg').textContent = data.error || '保存失败';
    return;
  }
  if (data.profile.type === 'openai-video' && state.mode !== 'video') {
    state.mode = 'video';
    localStorage.setItem('studio_mode', 'video');
  } else if (data.profile.type !== 'openai-video' && state.mode !== 'image') {
    state.mode = 'image';
    localStorage.setItem('studio_mode', 'image');
  }
  applyProfilesData(data);
  loadProfileIntoEditor(data.profile);
  $('keyCheckMsg').className = 'status-msg mt-10 ok';
  $('keyCheckMsg').textContent = `已保存并切换到「${data.profile.name}」`;
  toast(`已保存配置：${data.profile.name}`, 'ok');
  checkStatus();
}

async function testEditorProfile(fillModels = false) {
  const draft = collectEditorDraft();
  const isCurrentDraft = () => {
    const current = collectEditorDraft();
    return ['id', 'type', 'baseUrl', 'apiKey', 'apiKeyEnv'].every(key => current[key] === draft[key])
      && (!fillModels || current.models.join('\n') === draft.models.join('\n'));
  };
  $('keyCheckMsg').className = 'status-msg mt-10';
  $('keyCheckMsg').textContent = fillModels ? '正在从接口拉取模型列表...' : '正在测试连接...';
  try {
    const res = await fetch('/api/profiles/test', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ...draft, draft: true }),
    });
    const data = await res.json();
    if (!isCurrentDraft()) return;
    if (data.ok) {
      $('keyCheckMsg').className = 'status-msg mt-10 ok';
      let msg = data.label || '连接成功！';
      if (data.note) msg += `（${data.note}）`;
      if (fillModels && draft.type === 'openai-image') {
        const legacy = !Array.isArray(data.availableImageModels) && Array.isArray(data.availableModels);
        const latest = legacy ? data.availableModels : data.availableImageModels;
        const latestModels = Array.isArray(latest)
          ? [...new Set(latest
            .filter(model => typeof model === 'string')
            .map(model => model.trim())
            .filter(model => model && model.length <= 200 && !/[\s,\u0000-\u001f\u007f]/.test(model) && model !== '__custom__'))]
          : [];
        if (latestModels.length) {
          const currentModel = draft.model;
          const orderedModels = latestModels.includes(currentModel)
            ? [currentModel, ...latestModels.filter(model => model !== currentModel)]
            : latestModels;
          $('profModels').value = orderedModels.join('\n');
          msg = legacy
            ? `已拉取 ${orderedModels.length} 个模型。旧版服务未区分图像模型，请确认列表后保存。`
            : `已同步 ${orderedModels.length} 个图像模型。点击「保存并启用」更新下拉框。`;
        } else {
          msg = data.note || (data.availableModels?.length
            ? `接口返回 ${data.availableModels.length} 个模型，未识别到适用的图像模型。已保留当前列表。`
            : '接口未返回可用模型列表，已保留当前列表。');
        }
      } else if (fillModels && Array.isArray(data.availableModels) && data.availableModels.length) {
        const regex = /video|veo|sora|kling|runway|luma|pika|seedance|hailuo|minimax|wan|vidu|grok/i;
        const matched = data.availableModels.filter(m => regex.test(m));
        const pick = matched.length ? matched : data.availableModels.slice(0, 30);
        const merged = [...new Set([...draft.models, ...pick])];
        $('profModels').value = merged.join('\n');
        msg = `已追加 ${pick.length} 个模型。点击「保存并启用」更新下拉框。`;
      } else if (fillModels) {
        msg = '该站点未返回可用模型列表，请手动填写模型 ID。';
      }
      $('keyCheckMsg').textContent = msg;
    } else {
      $('keyCheckMsg').className = 'status-msg mt-10 err';
      $('keyCheckMsg').textContent = data.error || '连接失败';
    }
  } catch (err) {
    if (!isCurrentDraft()) return;
    $('keyCheckMsg').className = 'status-msg mt-10 err';
    $('keyCheckMsg').textContent = err.message || '测试失败';
  }
}

/* 局部重绘遮罩画板 */
let inpaintTool = 'brush';
let isDrawing = false;

function openInpaintModal() {
  if (!state.i2iBase64) return;
  const img = new Image();
  img.onload = () => {
    const bg = $('inpaintBgCanvas');
    const mask = $('inpaintMaskCanvas');
    bg.width = mask.width = img.width;
    bg.height = mask.height = img.height;
    bg.getContext('2d').drawImage(img, 0, 0);
    const mctx = mask.getContext('2d');
    mctx.clearRect(0, 0, mask.width, mask.height);
    if (state.maskBase64) {
      const mImg = new Image();
      mImg.onload = () => mctx.drawImage(mImg, 0, 0);
      mImg.src = state.maskBase64;
    }
    $('inpaintModal').hidden = false;
  };
  img.src = state.i2iBase64;
}

function setupInpaintCanvas() {
  const mask = $('inpaintMaskCanvas');
  const ctx = mask.getContext('2d');

  function getPos(e) {
    const rect = mask.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (mask.width / rect.width),
      y: (e.clientY - rect.top) * (mask.height / rect.height),
    };
  }

  function draw(e) {
    if (!isDrawing) return;
    const { x, y } = getPos(e);
    const r = Number($('brushSizeRange').value) * (mask.width / mask.getBoundingClientRect().width);
    ctx.save();
    ctx.globalCompositeOperation = inpaintTool === 'erase' ? 'destination-out' : 'source-over';
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, r / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  mask.addEventListener('pointerdown', e => { isDrawing = true; mask.setPointerCapture(e.pointerId); draw(e); });
  mask.addEventListener('pointermove', draw);
  mask.addEventListener('pointerup', () => { isDrawing = false; });

  $('toolBrush').onclick = () => {
    inpaintTool = 'brush';
    $('toolBrush').classList.add('active');
    $('toolErase').classList.remove('active');
  };
  $('toolErase').onclick = () => {
    inpaintTool = 'erase';
    $('toolErase').classList.add('active');
    $('toolBrush').classList.remove('active');
  };
  $('btnClearMask').onclick = () => ctx.clearRect(0, 0, mask.width, mask.height);
  $('btnCloseInpaint').onclick = $('btnCancelInpaint').onclick = () => { $('inpaintModal').hidden = true; };
  $('btnSaveInpaint').onclick = () => {
    const out = document.createElement('canvas');
    out.width = mask.width;
    out.height = mask.height;
    const octx = out.getContext('2d');
    octx.fillStyle = '#000000';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(mask, 0, 0);
    state.maskBase64 = out.toDataURL('image/png');
    $('maskStatusText').textContent = '已设置局部重绘遮罩';
    $('inpaintModal').hidden = true;
    toast('遮罩已保存', 'ok');
  };
}

function renderPanels() {
  const list = $('sbPanelList');
  list.innerHTML = '';
  const activeCount = state.panels.filter(p => p.desc.trim()).length;
  $('sbBadge').hidden = activeCount === 0;
  $('sbBadge').textContent = `${activeCount} 格`;

  state.panels.forEach((p, idx) => {
    const div = document.createElement('div');
    div.className = 'char-item';
    div.innerHTML = `
      <div class="char-item-head">
        <span class="sb-panel-num">第 ${idx + 1} 格</span>
        <button class="btn btn-sm btn-danger" data-del-panel="${idx}">删除</button>
      </div>
      <textarea class="textarea" rows="2" placeholder="描述这一格的动作、表情、镜头（如 close-up, surprised, rain）..." data-panel="${idx}">${p.desc}</textarea>
    `;
    list.appendChild(div);
  });

  list.querySelectorAll('[data-panel]').forEach(el => {
    el.oninput = () => {
      state.panels[Number(el.dataset.panel)].desc = el.value;
      const cnt = state.panels.filter(p => p.desc.trim()).length;
      $('sbBadge').hidden = cnt === 0;
      $('sbBadge').textContent = `${cnt} 格`;
    };
  });
  list.querySelectorAll('[data-del-panel]').forEach(btn => {
    btn.onclick = () => {
      if (state.panels.length <= 2) {
        toast('连环漫至少保留 2 格', 'err');
        return;
      }
      state.panels.splice(Number(btn.dataset.delPanel), 1);
      renderPanels();
    };
  });
}

function loadImageEl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

async function stitchPanels(urls, layout) {
  const imgs = await Promise.all(urls.map(loadImageEl));
  const w = imgs[0].width;
  const h = imgs[0].height;
  const gap = Math.round(Math.min(w, h) * 0.03);
  const pad = Math.round(Math.min(w, h) * 0.04);

  let cols = 1;
  let rows = imgs.length;
  if (layout === 'grid-2x2' || layout === 'grid-2x3') { cols = 2; rows = Math.ceil(imgs.length / 2); }
  else if (layout === 'strip-h') { cols = imgs.length; rows = 1; }

  const canvas = document.createElement('canvas');
  canvas.width = pad * 2 + cols * w + (cols - 1) * gap;
  canvas.height = pad * 2 + rows * h + (rows - 1) * gap;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0e0f13';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  imgs.forEach((img, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = pad + c * (w + gap);
    const y = pad + r * (h + gap);
    ctx.drawImage(img, x, y, w, h);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(3, Math.round(gap * 0.18));
    ctx.strokeRect(x, y, w, h);
  });

  return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
}

async function generateStoryboard() {
  if (state.generating) return;
  const validPanels = state.panels.map(p => p.desc.trim()).filter(Boolean);
  if (validPanels.length < 2) {
    toast('请至少填写 2 个分镜格子的画面描述', 'err');
    return;
  }

  const active = getActiveProfile();
  const isNai = active?.type === 'novelai';
  const mode = $('sbModeSelect').value;
  const layout = $('sbLayoutSelect').value;
  const globalAnchor = $('sbGlobalInput').value.trim();
  const noText = $('sbNoTextCheck').checked;
  const artistName = $('artistSelect').value;
  const artist = isNai ? state.configs.artists?.[artistName] : null;
  const baseNeg = [buildFinalNegativePrompt(), noText ? NO_TEXT_NEG : ''].filter(Boolean).join(', ');
  const seedVal = $('seedInput').value.trim();
  const baseSeed = seedVal === '' ? Math.floor(Math.random() * 0xffffffff) : Number(seedVal);

  state.generating = true;
  $('btnGenerate').disabled = true;
  $('btnGenStoryboard').disabled = true;
  $('loadingOverlay').hidden = false;

  try {
    if (mode === 'single') {
      $('loadingText').textContent = '正在单图直出无字连环漫...';
      const layoutTag = validPanels.length === 4 ? '4koma, comic, 4 panels, panel layout' : `comic, ${validPanels.length} panels, multiple panels, manga page`;
      const parts = [
        artist?.artist_tags?.trim(),
        (isNai && $('qualityToggle').checked) ? (artist?.quality_tags?.trim() || 'masterpiece, best quality, very aesthetic, absurdres') : '',
        layoutTag,
        noText ? NO_TEXT_POS : '',
        globalAnchor,
        validPanels.map((d, i) => `panel ${i + 1}: ${d}`).join(', '),
      ].filter(Boolean);

      const payload = buildGenerateRequestPayload(parts.join(', '), {
        negative_prompt: baseNeg,
        count: 1,
        seed: baseSeed,
        image_base64: undefined,
        mask_base64: undefined,
      });

      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '生成失败');
      await loadHistory(false);
      if (data.images?.[0]) selectItem(data.images[0]);
      toast('无字连环漫生成完成', 'ok');
      if (isNai) checkStatus();
      return;
    }

    const urls = [];
    for (let i = 0; i < validPanels.length; i++) {
      $('loadingText').textContent = `正在绘制第 ${i + 1} / ${validPanels.length} 格...`;
      const parts = [
        artist?.artist_tags?.trim(),
        (isNai && $('qualityToggle').checked) ? (artist?.quality_tags?.trim() || 'masterpiece, best quality, very aesthetic, absurdres') : '',
        noText ? NO_TEXT_POS : '',
        globalAnchor,
        validPanels[i],
      ].filter(Boolean);

      const payload = buildGenerateRequestPayload(parts.join(', '), {
        negative_prompt: baseNeg,
        count: 1,
        seed: (baseSeed + i) >>> 0,
        image_base64: undefined,
        mask_base64: undefined,
      });

      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`第 ${i + 1} 格失败: ${data.error || '生成失败'}`);
      urls.push(data.images[0].url);
    }

    $('loadingText').textContent = '正在拼接无字连环漫整页...';
    const stitched = await stitchPanels(urls, layout);
    const saveRes = await fetch('/api/save-composite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image_base64: stitched.dataUrl,
        seed: baseSeed,
        meta: {
          profileId: active?.id || '',
          profileName: active?.name || '',
          providerType: active?.type || 'novelai',
          prompt: `[无字连环漫 ${validPanels.length}格] ${globalAnchor} | ${validPanels.join(' / ')}`,
          negative_prompt: baseNeg,
          model: getSelectedModel(),
          width: stitched.width,
          height: stitched.height,
          steps: Number($('stepsRange').value) || 28,
          scale: Number($('scaleRange').value) || 7,
          sampler: $('samplerSelect').value,
          action: 'storyboard',
        },
      }),
    });
    const saved = await saveRes.json();
    if (!saveRes.ok) throw new Error(saved.error || '拼页保存失败');
    await loadHistory(false);
    selectItem(saved);
    toast(`无字连环漫（${validPanels.length} 格）已拼页并保存`, 'ok');
    if (isNai) checkStatus();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.generating = false;
    $('btnGenerate').disabled = false;
    $('btnGenStoryboard').disabled = false;
    $('loadingOverlay').hidden = true;
  }
}

function bindEvents() {
  // 顶部模式切换
  $('modeSwitch').querySelectorAll('.mode-btn').forEach(btn => {
    btn.onclick = () => setMode(btn.dataset.mode);
  });

  // 折叠面板
  document.querySelectorAll('[data-toggle]').forEach(header => {
    header.onclick = () => $(header.dataset.toggle).classList.toggle('collapsed');
  });

  // 渠道切换 & 模型切换
  $('profileSelect').onchange = async e => {
    try {
      await switchActiveProfile(e.target.value);
      const p = getActiveProfile();
      toast(`已切换到「${p?.name}」`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  $('btnQuickManageProfiles').onclick = openKeyModal;
  $('modelSelect').onchange = () => {
    $('customModelRow').hidden = $('modelSelect').value !== '__custom__';
    updateOpenAIStyleVisibility();
    updateVideoProtocolUI();
  };
  $('customModelInput').oninput = () => {
    updateOpenAIStyleVisibility();
    updateVideoProtocolUI();
  };
  $('openaiSizeSelect').onchange = () => {
    $('openaiCustomSizeRow').hidden = $('openaiSizeSelect').value !== 'custom';
  };
  document.querySelectorAll('[data-custom-sec]').forEach(btn => {
    btn.onclick = () => {
      $('customDurationInput').value = btn.dataset.customSec;
    };
  });
  $('btnAddVideoRef').onclick = () => $('videoRefFileInput').click();
  $('videoRefFileInput').onchange = async e => {
    const files = [...(e.target.files || [])];
    if (files.length) await addVideoRefFiles(files);
    e.target.value = '';
  };
  $('btnClearVideoRefs').onclick = () => {
    state.videoRefImages = [];
    renderVideoRefImages();
    updateGenerateButtonText();
  };
  $('btnAttachVideoTask').onclick = attachRemoteVideoTask;
  $('attachTaskIdInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      attachRemoteVideoTask();
    }
  });

  bindPromptBundlePaste({
    root: document,
    positiveInput: $('promptInput'),
    negativeInput: $('negInput'),
    isEnabled: () => state.mode === 'image',
    onPaste: () => toast('已分别填入正面和负面提示词', 'ok'),
  });

  // 提示词 Tabs
  document.querySelectorAll('.tab').forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      $(`pane-${tab.dataset.tab}`).classList.add('active');
    };
  });

  // 负面预设
  document.querySelectorAll('[data-uc]').forEach(btn => {
    btn.onclick = () => {
      const k = btn.dataset.uc;
      $('negInput').value = k === 'default' ? (state.configs.defaultNegativePrompt || '') : UC_PRESETS[k];
    };
  });

  // 预设 / 画师联动
  $('presetSelect').onchange = () => {
    const p = state.configs.presets?.[$('presetSelect').value];
    if (!p) return;
    if (p.artist) $('artistSelect').value = p.artist;
    if (p.orientation === 'portrait') { $('widthInput').value = 832; $('heightInput').value = 1216; }
    if (p.orientation === 'landscape') { $('widthInput').value = 1216; $('heightInput').value = 832; }
    if (p.orientation === 'square') { $('widthInput').value = 1024; $('heightInput').value = 1024; }
    if (p.width) $('widthInput').value = p.width;
    if (p.height) $('heightInput').value = p.height;
    if (p.scale != null) { $('scaleRange').value = p.scale; $('scaleVal').textContent = Number(p.scale).toFixed(1); }
    if (p.cfg_rescale != null) $('rescaleInput').value = p.cfg_rescale;
    if (p.sampler) $('samplerSelect').value = p.sampler;
    syncSizePreset();
    updateArtistPreview();
  };
  $('artistSelect').onchange = updateArtistPreview;
  $('btnAddArtist').onclick = () => openArtistModal();
  $('btnEditArtist').onclick = () => openArtistModal($('artistSelect').value);
  const closeArtistModal = () => {
    if ($('btnSaveArtist').disabled) return;
    $('artistModal').hidden = true;
    $(state.editingArtistName ? 'btnEditArtist' : 'btnAddArtist').focus();
  };
  $('btnCloseArtist').onclick = closeArtistModal;
  $('btnCancelArtist').onclick = closeArtistModal;
  $('artistForm').onsubmit = saveArtist;
  $('artistModal').addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape') closeArtistModal();
  });

  // 尺寸
  $('sizePresetSelect').onchange = () => {
    const val = $('sizePresetSelect').value;
    if (val === 'custom') return;
    const [w, h] = val.split('x');
    $('widthInput').value = w;
    $('heightInput').value = h;
  };
  $('widthInput').oninput = $('heightInput').oninput = syncSizePreset;
  $('btnSwapSize').onclick = () => {
    const w = $('widthInput').value;
    $('widthInput').value = $('heightInput').value;
    $('heightInput').value = w;
    syncSizePreset();
  };

  // 数量
  $('countSegmented').querySelectorAll('.seg').forEach(btn => {
    btn.onclick = () => {
      $('countSegmented').querySelectorAll('.seg').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.count = Number(btn.dataset.count);
      updateGenerateButtonText();
    };
  });

  // 滑块
  $('stepsRange').oninput = e => { $('stepsVal').textContent = e.target.value; };
  $('scaleRange').oninput = e => { $('scaleVal').textContent = Number(e.target.value).toFixed(1); };
  $('strengthRange').oninput = e => { $('strengthVal').textContent = Number(e.target.value).toFixed(2); };
  $('noiseRange').oninput = e => { $('noiseVal').textContent = Number(e.target.value).toFixed(2); };
  $('btnRandomSeed').onclick = () => { $('seedInput').value = ''; };

  // 角色
  $('btnAddChar').onclick = () => {
    state.characters.push({ prompt: '', uc: '', center: { x: 0.5, y: 0.5 } });
    renderCharacters();
  };
  $('useCoordsCheck').onchange = renderCharacters;

  // 无字连环漫分镜
  $('btnAddPanel').onclick = () => {
    if (state.panels.length >= 6) {
      toast('单页最多支持 6 格', 'err');
      return;
    }
    state.panels.push({ desc: '' });
    renderPanels();
  };
  $('btnGenStoryboard').onclick = generateStoryboard;

  // 图生图 / 首帧上传
  $('i2iDropzone').onclick = e => {
    if (e.target.closest('button')) return;
    $('i2iFileInput').click();
  };
  $('i2iFileInput').onchange = async e => {
    const file = e.target.files?.[0];
    if (file) setI2iImage(await readFileAsDataUrl(file));
    e.target.value = '';
  };
  $('i2iDropzone').ondragover = e => { e.preventDefault(); $('i2iDropzone').classList.add('dragover'); };
  $('i2iDropzone').ondragleave = () => $('i2iDropzone').classList.remove('dragover');
  $('i2iDropzone').ondrop = async e => {
    e.preventDefault();
    $('i2iDropzone').classList.remove('dragover');
    const file = e.dataTransfer.files?.[0];
    if (file) setI2iImage(await readFileAsDataUrl(file));
  };
  $('btnClearI2i').onclick = clearI2iImage;
  $('btnOpenInpaint').onclick = openInpaintModal;

  // 顶部导入图片
  $('btnImportImg').onclick = () => $('importFileInput').click();
  $('importFileInput').onchange = async e => {
    const file = e.target.files?.[0];
    if (file) {
      setI2iImage(await readFileAsDataUrl(file));
      toast(state.mode === 'video' ? '已导入为视频首帧参考图' : '已导入为底图', 'ok');
    }
    e.target.value = '';
  };

  // 重置
  $('btnReset').onclick = () => {
    $('promptInput').value = '';
    $('negInput').value = state.configs.defaultNegativePrompt || '';
    $('presetSelect').value = '';
    $('artistSelect').value = '';
    $('artistNegativeToggle').checked = true;
    $('seedInput').value = '';
    state.characters = [];
    state.videoRefImages = [];
    renderCharacters();
    clearI2iImage();
    updateArtistPreview();
    toast('已重置工作台');
  };

  // 生成按钮（按模式分发）
  $('btnGenerate').onclick = () => {
    if (state.mode === 'video') {
      submitVideoTask();
      return;
    }
    const sbOpen = !$('secStoryboard').classList.contains('collapsed');
    const sbHasPanels = state.panels.filter(p => p.desc.trim()).length >= 2;
    if (sbOpen && sbHasPanels && !$('promptInput').value.trim()) {
      generateStoryboard();
      return;
    }
    generateImages();
  };
  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      $('btnGenerate').click();
    }
  });

  // 画布工具栏
  $('btnReuseSeed').onclick = $('metaSeed').onclick = () => {
    if (state.currentItem?.seed != null) {
      $('seedInput').value = state.currentItem.seed;
      toast(`已复用种子: ${state.currentItem.seed}`, 'ok');
    }
  };
  $('btnApplyForm').onclick = () => applyMetaToForm(state.currentItem);
  $('btnUseAsI2i').onclick = async () => {
    if (!state.currentItem || state.currentItem.mediaType === 'video') return;
    const res = await fetch(state.currentItem.url);
    const blob = await res.blob();
    setI2iImage(await readFileAsDataUrl(blob));
    toast(state.mode === 'video' ? '已设为视频首帧参考图' : '已设为图生图底图', 'ok');
  };
  $('btnSendToVideo').onclick = async () => {
    if (!state.currentItem || state.currentItem.mediaType === 'video') return;
    const res = await fetch(state.currentItem.url);
    const blob = await res.blob();
    setMode('video');
    setI2iImage(await readFileAsDataUrl(blob));
    toast('已切换到视频模式，并载入该图片作为首帧参考', 'ok');
  };
  $('btnDeleteCurrent').onclick = () => {
    if (state.currentItem) deleteHistoryItems([state.currentItem.id]);
  };

  // 历史筛选与管理
  $('historyFilter').querySelectorAll('.filter-chip').forEach(btn => {
    btn.onclick = () => {
      state.historyFilter = btn.dataset.filter;
      $('historyFilter').querySelectorAll('.filter-chip').forEach(b => b.classList.toggle('active', b === btn));
      state.selectedHistory.clear();
      renderHistory();
    };
  });
  $('btnManageHistory').onclick = () => {
    if (state.deletingHistory) return;
    state.managingHistory = !state.managingHistory;
    state.selectedHistory.clear();
    renderHistory();
  };
  $('historySelectAll').onchange = e => {
    const visible = getFilteredHistory();
    state.selectedHistory = new Set(e.target.checked ? visible.map(item => item.id) : []);
    renderHistory();
  };
  $('btnDeleteSelected').onclick = () => deleteHistoryItems([...state.selectedHistory]);
  $('btnRefreshHistory').onclick = () => loadHistory(false).catch(err => toast(err.message, 'err'));
  $('anlasBadge').onclick = () => checkStatus().then(r => toast(r.ok ? '状态已刷新' : (r.error || '未连接'), r.ok ? 'ok' : 'err'));

  /* ─── 密钥库管理弹窗事件 ─── */
  $('btnApiKey').onclick = openKeyModal;
  $('btnCloseKeyModal').onclick = () => { $('keyModal').hidden = true; };
  $('profType').onchange = () => {
    updateProfileEditorFieldsByType();
    if ($('profType').value === 'novelai' && !$('profBaseUrl').value.trim()) {
      $('profBaseUrl').value = 'https://image.novelai.net';
    }
  };
  $('btnToggleKeyVis').onclick = () => {
    const input = $('profApiKey');
    const visible = input.type === 'text';
    input.type = visible ? 'password' : 'text';
    $('btnToggleKeyVis').textContent = visible ? '显示明文' : '隐藏密钥';
  };
  $('btnNewProfile').onclick = () => {
    const defaultType = state.mode === 'video' ? 'openai-video' : 'openai-image';
    loadProfileIntoEditor({
      id: null,
      name: '',
      type: defaultType,
      requestStyle: 'auto',
      videoProtocol: 'auto',
      baseUrl: '',
      apiKey: '',
      models: defaultType === 'openai-video'
        ? ['grok-imagine-video', 'veo-3.1', 'kling-v2']
        : ['gpt-image-example', 'gpt-image-example-alt', 'grok-imagine-image-2.0'],
      translatePrompt: false,
      notes: '',
    });
    $('profName').focus();
  };
  document.querySelectorAll('[data-tpl]').forEach(btn => {
    btn.onclick = () => {
      const tpl = PROFILE_TEMPLATES[btn.dataset.tpl];
      if (!tpl) return;
      loadProfileIntoEditor({ ...tpl, id: null });
      $('profName').focus();
    };
  });
  $('btnDuplicateProfile').onclick = () => {
    const draft = collectEditorDraft();
    draft.id = null;
    draft.name = draft.name ? `${draft.name} (副本)` : '新建渠道';
    loadProfileIntoEditor(draft);
    $('keyCheckMsg').className = 'status-msg mt-10';
    $('keyCheckMsg').textContent = '已复制为新草稿，修改后点击「保存并启用」';
  };
  $('btnSaveProfile').onclick = saveEditorProfile;
  $('btnTestProfile').onclick = () => testEditorProfile(false);
  $('btnFetchModels').onclick = () => testEditorProfile(true);
  $('btnDeleteProfile').onclick = async () => {
    if (!state.editingProfileId) return;
    const target = state.profiles.find(p => p.id === state.editingProfileId);
    if (!window.confirm(`确定删除密钥配置「${target?.name || state.editingProfileId}」吗？`)) return;
    const res = await fetch(`/api/profiles/${encodeURIComponent(state.editingProfileId)}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      toast(data.error || '删除失败', 'err');
      return;
    }
    applyProfilesData(data);
    loadProfileIntoEditor(getActiveProfile());
    toast('已删除该密钥配置', 'ok');
    checkStatus();
  };

  // 导出配置，不导出本机凭据引用
  $('btnExportProfiles').onclick = () => {
    const payload = {
      version: 1,
      activeProfileId: state.activeProfileId,
      activeVideoProfileId: state.activeVideoProfileId,
      profiles: state.profiles.map(profile => ({ ...profile, apiKey: '', apiKeyEnv: profile.apiKeyEnv?.startsWith('STUDIO_VAULT_') ? '' : profile.apiKeyEnv })),
    };
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `studio-profiles-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('已导出配置（不含密钥）', 'ok');
  };

  // 导入 JSON
  $('btnImportProfiles').onclick = () => $('importProfilesInput').click();
  $('importProfilesInput').onchange = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const ok = window.confirm('导入方式：\n点「确定」= 合并/更新现有配置\n点「取消」= 取消导入');
      if (!ok) return;
      const res = await fetch('/api/profiles/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'merge', data: parsed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '导入失败');
      applyProfilesData(data);
      loadProfileIntoEditor(getActiveProfile());
      toast(`导入成功，当前共 ${state.profiles.length} 套配置`, 'ok');
      checkStatus();
    } catch (err) {
      toast(`导入失败：${err.message}`, 'err');
    }
  };

  // AI 翻译设置弹窗
  if ($('btnTranslateCfg')) {
    $('btnTranslateCfg').onclick = () => {
      $('transBaseUrl').value = state.transCfg.baseUrl || '';
      $('transApiKey').value = state.transCfg.apiKey || '';
      $('transModel').value = state.transCfg.model || '';
      $('transModal').hidden = false;
    };
  }
  if ($('btnCloseTransModal')) $('btnCloseTransModal').onclick = () => { $('transModal').hidden = true; };
  if ($('btnClearTrans')) {
    $('btnClearTrans').onclick = () => {
      state.transCfg = {};
      localStorage.removeItem('nai_studio_trans');
      $('transBaseUrl').value = '';
      $('transApiKey').value = '';
      $('transModel').value = '';
      toast('已清空 AI 翻译配置，将使用内置词典+Google翻译');
    };
  }
  if ($('btnSaveTrans')) {
    $('btnSaveTrans').onclick = () => {
      state.transCfg = {
        baseUrl: $('transBaseUrl').value.trim(),
        apiKey: $('transApiKey').value.trim(),
        model: $('transModel').value.trim() || 'deepseek-chat',
      };
      const { baseUrl, model } = state.transCfg;
      localStorage.setItem('nai_studio_trans', JSON.stringify({ baseUrl, model }));
      $('transModal').hidden = true;
      toast('翻译设置已保存，密钥仅在当前页面有效', 'ok');
    };
  }
}

async function init() {
  bindEvents();
  setupInpaintCanvas();
  renderPanels();
  await Promise.all([fetchConfigs(), fetchProfiles()]);
  await Promise.all([checkStatus(), loadHistory(true), refreshVideoTasks()]);
}

init();
