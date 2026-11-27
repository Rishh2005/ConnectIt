'use strict';

const $ = (id) => document.getElementById(id);

// ─── State ────────────────────────────────────────────────────────────────────
let currentProfile     = null;   // raw scrape (Quick mode)
let deepProfileJSON    = null;
let deepEnrichmentJSON = null;
let currentMode        = 'simple';
let isGenerating       = false;
let isEnriching        = false;
let variant            = 0;      // bumps on "New angle" so the writer picks a different hook/ask
let tabUrl             = '';

const LABELS = {
  scrape:  'Scrape &amp; generate',
  enrich:  '1. Scrape &amp; find hooks',
  deepGen: '2. Write my message'
};

// ─── Boot ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  initTabs();
  initModeToggle();
  wireCurrentEvents();
  wireSettingsEvents();
  wireRecentEvents();
  await checkCurrentPage();
  await loadSettings();
  await renderRecentContacts();
  await restoreSession();
});

// ─── Provider detection (mirrors background.js) ───────────────────────────────
const PROVIDER_LABELS = { anthropic: 'Anthropic', openai: 'OpenAI', groq: 'Groq', gemini: 'Gemini' };
function detectProvider(key = '') {
  const k = key.trim();
  if (/^sk-ant-/i.test(k)) return 'anthropic';
  if (/^gsk_/i.test(k))    return 'groq';
  if (/^AIza/.test(k))     return 'gemini';
  if (/^sk-/i.test(k))     return 'openai';
  return null;
}

function updateHeaderStatus(key) {
  const provider = detectProvider(key || '');
  const el = $('key-status');
  el.classList.toggle('ai', !!provider);
  $('key-status-text').textContent = provider ? `AI · ${PROVIDER_LABELS[provider]}` : 'Free mode';
}

function updateProviderPill() {
  const key = $('api-key').value.trim();
  const pill = $('detected-provider');
  const provider = detectProvider(key);
  pill.className = 'provider-pill';
  if (!key)          pill.textContent = 'Auto-detect';
  else if (provider) { pill.textContent = PROVIDER_LABELS[provider]; pill.classList.add('found'); }
  else               { pill.textContent = 'Unknown key'; pill.classList.add('bad'); }
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────
function initTabs() {
  const btns = [...document.querySelectorAll('.tab-btn')];
  btns.forEach((btn, i) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') btns[(i + 1) % btns.length].focus();
      if (e.key === 'ArrowLeft')  btns[(i - 1 + btns.length) % btns.length].focus();
    });
  });
}

function switchTab(name) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.tab-content').forEach((c) => c.classList.toggle('active', c.id === `tab-${name}`));
  if (name === 'recent') renderRecentContacts();
}

// ─── Mode toggle ──────────────────────────────────────────────────────────────
function initModeToggle() {
  $('mode-simple').addEventListener('click', () => setMode('simple'));
  $('mode-deep').addEventListener('click', () => setMode('deep'));
}

function setMode(mode, { keepMessage = false } = {}) {
  currentMode = mode;
  $('mode-simple').classList.toggle('active', mode === 'simple');
  $('mode-deep').classList.toggle('active', mode === 'deep');
  $('simple-mode-ui').classList.toggle('hidden', mode === 'deep');
  $('deep-mode-ui').classList.toggle('hidden', mode === 'simple');
  if (!keepMessage) { hideMessage(); clearStatus(); }
}

// ─── Page check ───────────────────────────────────────────────────────────────
async function checkCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabUrl = tab?.url || '';
  const onProfile = /linkedin\.com\/in\/[^/?#]+/.test(tabUrl);
  $('scrape-btn').disabled = !onProfile;
  $('enrich-btn').disabled = !onProfile;
  $('page-warning').classList.toggle('hidden', onProfile);
  return onProfile;
}

// ─── Events ───────────────────────────────────────────────────────────────────
function wireCurrentEvents() {
  $('scrape-btn').addEventListener('click', handleScrapeAndGenerate);
  $('enrich-btn').addEventListener('click', handleEnrich);
  $('deep-generate-btn').addEventListener('click', () => { variant = 0; produce(); });
  $('regenerate-btn').addEventListener('click', () => { variant += 1; produce({ previous: true }); });
  $('copy-btn').addEventListener('click', handleCopy);
  $('generated-message').addEventListener('input', () => { updateCharCount(); persistSession(); });
  document.querySelectorAll('.polish-chip').forEach((chip) => {
    chip.addEventListener('click', () => { variant += 1; produce({ refine: chip.dataset.refine, previous: true }); });
  });
  ['message-type', 'tone'].forEach((id) => $(id).addEventListener('change', persistSession));
}

function wireSettingsEvents() {
  $('save-settings-btn').addEventListener('click', handleSaveSettings);
  $('validate-btn').addEventListener('click', handleValidateKey);
  $('api-key').addEventListener('input', () => { updateProviderPill(); $('key-validation-status').classList.add('hidden'); });
  $('api-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleValidateKey(); });
  $('toggle-key').addEventListener('click', () => {
    const input = $('api-key');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('toggle-key').setAttribute('aria-label', show ? 'Hide key' : 'Show key');
  });

  const drop = $('file-upload-area');
  drop.addEventListener('click', () => $('resume-upload').click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('resume-upload').click(); } });
  drop.addEventListener('dragover',  (e) => { e.preventDefault(); drop.classList.add('drag-over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file) processResumeFile(file);
  });
  $('resume-upload').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) processResumeFile(file);
    e.target.value = '';             // lets you re-pick the same file
  });
  $('remove-resume-btn').addEventListener('click', removeResume);
}

function wireRecentEvents() {
  $('clear-recent-btn').addEventListener('click', async () => {
    await Cache.clearContacts();
    renderRecentContacts();
  });
}

// ─── Chrome messaging ─────────────────────────────────────────────────────────
function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      const le = chrome.runtime.lastError;
      if (le) return reject(new Error(le.message));
      if (!res) return reject(new Error('No response from the extension. Reload it from chrome://extensions.'));
      if (res.success === false) return reject(new Error(res.error || 'Something went wrong.'));
      resolve(res);
    });
  });
}

const controls = () => ({ messageType: $('message-type').value, tone: $('tone').value });
const activeProfile = () => (currentMode === 'deep' ? deepProfileJSON : currentProfile);

// ─── Quick mode ───────────────────────────────────────────────────────────────
async function handleScrapeAndGenerate() {
  if (isGenerating) return;
  isGenerating = true;
  variant = 0;
  hideMessage();
  clearStatus();
  setLoading('scrape-btn', 'btn-label', 'btn-spinner', true, 'Reading profile…');

  try {
    const res = await send({ action: 'scrapeProfile' });
    currentProfile = res.data;
    renderProfileCard(currentProfile);
    setLoading('scrape-btn', 'btn-label', 'btn-spinner', true, 'Writing message…');
    await produce({ fromScrape: true });
  } catch (err) {
    showStatus(err.message, 'error');
  } finally {
    isGenerating = false;
    setLoading('scrape-btn', 'btn-label', 'btn-spinner', false, LABELS.scrape);
  }
}

// One path for: first generate, New angle, and every Refine chip — Quick and Deep.
async function produce({ refine = '', previous = false, fromScrape = false } = {}) {
  if (!fromScrape && isGenerating) return;
  const profile = activeProfile();
  if (!profile) return showStatus('Scrape a profile first.', 'error');

  const wasGenerating = isGenerating;
  isGenerating = true;
  const prevText = previous ? $('generated-message').value.trim() : '';
  setMessageLoading(true);
  if (currentMode === 'deep') {
    setLayerStatus(3, 'running', 'Writing…');
    setLoading('deep-generate-btn', 'deep-gen-label', 'deep-gen-spinner', true, 'Writing…');
  }

  try {
    const base = { ...controls(), variant, refine, previous: prevText };
    const res = currentMode === 'deep'
      ? await send({ type: 'RUN_GENERATE', payload: { profileJSON: deepProfileJSON, enrichmentJSON: deepEnrichmentJSON, ...base } })
      : await send({ action: 'generateMessage', data: { profileData: currentProfile, ...base } });

    renderMessage(res.generatedMessage);
    if (currentMode === 'deep') setLayerStatus(3, 'done', 'Done');
    res.notice ? showStatus(res.notice, 'warn') : showStatus(refine ? 'Updated.' : 'Message ready.', 'success');
    await saveToHistory(res.generatedMessage);
    persistSession();
  } catch (err) {
    setMessageLoading(false);
    if (!$('generated-message').value) hideMessage();
    if (currentMode === 'deep') setLayerStatus(3, 'error', 'Error');
    showStatus(err.message, 'error');
  } finally {
    setMessageLoading(false);
    if (!wasGenerating) isGenerating = false;
    if (currentMode === 'deep') setLoading('deep-generate-btn', 'deep-gen-label', 'deep-gen-spinner', false, LABELS.deepGen);
  }
}

// ─── Deep mode ────────────────────────────────────────────────────────────────
async function handleEnrich() {
  if (isEnriching || isGenerating) return;
  isEnriching = true;
  deepProfileJSON = deepEnrichmentJSON = null;
  resetLayerStatuses();
  $('hooks-panel').classList.add('hidden');
  $('deep-generate-btn').disabled = true;
  hideMessage();
  clearStatus();
  setLoading('enrich-btn', 'enrich-label', 'enrich-spinner', true, 'Scraping…');
  setLayerStatus(1, 'running', 'Scraping…');

  try {
    const scraped = (await send({ action: 'scrapeProfile' })).data;
    currentProfile = scraped;
    renderProfileCard(scraped);
    setLayerStatus(1, 'running', 'Parsing…');
    setLoading('enrich-btn', 'enrich-label', 'enrich-spinner', true, 'Finding hooks…');
    setLayerStatus(2, 'running', 'Searching…');

    const res = await send({ type: 'RUN_ENRICH', payload: { rawProfileData: scraped } });
    deepProfileJSON    = res.profileJSON;
    deepEnrichmentJSON = res.enrichmentJSON;
    setLayerStatus(1, 'done', 'Done');
    setLayerStatus(2, 'done', 'Done');
    setLayerStatus(3, '', 'Ready');
    renderProfileCard(deepProfileJSON);
    renderHooks(deepEnrichmentJSON);
    $('deep-generate-btn').disabled = false;
    showStatus('Hooks found. Now write your message.', 'success');
    persistSession();
  } catch (err) {
    setLayerStatus(1, 'error', 'Failed');
    setLayerStatus(2, 'error', 'Failed');
    showStatus(err.message, 'error');
  } finally {
    isEnriching = false;
    setLoading('enrich-btn', 'enrich-label', 'enrich-spinner', false, LABELS.enrich);
  }
}

function setLayerStatus(layer, status, text) {
  $(`l${layer}-dot`).className = `status-dot ${status}`;
  $(`l${layer}-text`).textContent = text;
}
function resetLayerStatuses() {
  [1, 2].forEach((n) => setLayerStatus(n, '', 'Ready'));
  setLayerStatus(3, '', 'Waiting');
}

function renderHooks(enrichment) {
  const list = $('hooks-list');
  list.innerHTML = '';
  const hooks = enrichment?.topHooks || [];
  if (!hooks.length) return;
  hooks.slice(0, 3).forEach((h) => {
    const d = document.createElement('div');
    d.className = 'hook-item';
    d.textContent = h;
    list.appendChild(d);
  });
  $('hooks-panel').classList.remove('hidden');
}

// ─── Rendering ────────────────────────────────────────────────────────────────
function renderProfileCard(data) {
  $('profile-section').classList.remove('hidden');
  $('profile-name').textContent     = data.name || 'Unknown';
  $('profile-headline').textContent = data.headline || '';
  $('profile-company').textContent  = data.currentCompany || '';
}

function renderMessage(text) {
  const ta = $('generated-message');
  ta.value = text;
  $('message-section').classList.remove('hidden');
  ta.classList.remove('reveal');
  void ta.offsetWidth;               // restart the animation
  ta.classList.add('reveal');
  updateCharCount();
  autosize();
}

function autosize() {
  const ta = $('generated-message');
  ta.style.height = 'auto';
  ta.style.height = Math.min(Math.max(ta.scrollHeight + 4, 150), 280) + 'px';
}

function setMessageLoading(on) {
  const area = $('message-section');
  if (on) area.classList.remove('hidden');
  area.classList.toggle('loading', on);
  ['regenerate-btn', 'copy-btn'].forEach((id) => { $(id).disabled = on; });
  document.querySelectorAll('.polish-chip').forEach((c) => { c.disabled = on; });
  $('generated-message').readOnly = on;
}

function hideMessage() {
  $('message-section').classList.add('hidden');
  $('message-section').classList.remove('loading');
}

function updateCharCount() {
  const n = $('generated-message').value.length;
  const el = $('char-count');
  el.textContent = `${n} chars`;
  el.classList.toggle('long', n > 300);
}

async function handleCopy() {
  const ta = $('generated-message');
  const text = ta.value;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); }
  catch (_) { ta.select(); document.execCommand('copy'); }

  const btn = $('copy-btn');
  btn.classList.add('is-done');
  $('copy-label').textContent = 'Copied';
  setTimeout(() => { btn.classList.remove('is-done'); $('copy-label').textContent = 'Copy'; }, 1800);
  saveToHistory(text);               // keeps any edits you made
}

function showStatus(msg, type = '') {
  const el = $('status-message');
  el.textContent = msg;
  el.className = `status-bar${type ? ' status-' + type : ''}`;
}
function clearStatus() {
  const el = $('status-message');
  el.className = 'status-bar hidden';
  el.textContent = '';
}

function setLoading(btnId, labelId, spinnerId, loading, labelText) {
  const btn = $(btnId);
  if (loading) btn.disabled = true;
  else if (btnId === 'deep-generate-btn') btn.disabled = !deepEnrichmentJSON;
  else btn.disabled = !/linkedin\.com\/in\//.test(tabUrl);
  $(labelId).innerHTML = labelText;
  $(spinnerId).classList.toggle('hidden', !loading);
}

// ─── History + session ────────────────────────────────────────────────────────
async function saveToHistory(message) {
  const p = activeProfile();
  if (!p || !message) return;
  try {
    await Cache.addContact({
      profileUrl: p.profileUrl || '',
      name:       p.name || 'Unknown',
      headline:   p.headline || '',
      company:    p.currentCompany || '',
      message,
      goal:       $('message-type').value,
      tone:       $('tone').value,
      timestamp:  Date.now()
    });
  } catch (_) { /* storage full or unavailable: not fatal */ }
}

function persistSession() {
  const p = activeProfile();
  if (!p) return;
  Cache.saveSession({
    mode: currentMode,
    profileUrl: (p.profileUrl || '').split('?')[0],
    currentProfile, deepProfileJSON, deepEnrichmentJSON,
    message: $('generated-message').value,
    goal: $('message-type').value,
    tone: $('tone').value,
    variant
  }).catch(() => {});
}

// Popup closes whenever you click away — bring back where you were if you're still on that profile.
async function restoreSession() {
  const s = await Cache.getSession();
  if (!s || !tabUrl) return;
  const here = tabUrl.split('?')[0].replace(/\/$/, '');
  const then = (s.profileUrl || '').replace(/\/$/, '');
  if (!then || here !== then) return;

  currentProfile = s.currentProfile; deepProfileJSON = s.deepProfileJSON; deepEnrichmentJSON = s.deepEnrichmentJSON;
  variant = s.variant || 0;
  $('message-type').value = s.goal || 'Networking';
  $('tone').value = s.tone || 'Neutral';
  setMode(s.mode || 'simple', { keepMessage: true });
  const p = activeProfile();
  if (p) renderProfileCard(p);
  if (s.mode === 'deep' && deepEnrichmentJSON) {
    setLayerStatus(1, 'done', 'Done'); setLayerStatus(2, 'done', 'Done'); setLayerStatus(3, '', 'Ready');
    renderHooks(deepEnrichmentJSON);
    $('deep-generate-btn').disabled = false;
  }
  if (s.message) renderMessage(s.message);
}

// ─── Recent tab ───────────────────────────────────────────────────────────────
async function renderRecentContacts() {
  const contacts = await Cache.getContacts();
  const list = $('recent-list');
  list.innerHTML = '';
  $('no-recent').classList.toggle('hidden', contacts.length > 0);
  $('recent-actions').classList.toggle('hidden', contacts.length === 0);
  contacts.forEach((c) => list.appendChild(buildContactCard(c)));
}

function buildContactCard(c) {
  const card = document.createElement('div');
  card.className = 'card contact-card';
  const date = new Date(c.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const msg  = c.message || '';
  const long = msg.length > 110;
  const preview = long ? msg.slice(0, 110).replace(/\s+\S*$/, '') + '…' : msg;
  const goalLabel = { Networking: 'Networking', Job: 'Job', Referral: 'Referral', Collaboration: 'Collab' }[c.goal];

  card.innerHTML = `
    <div class="contact-header">
      <div class="contact-info">
        <div class="contact-name">${esc(c.name || 'Unknown')}</div>
        <div class="contact-meta">${esc(c.headline || c.company || '')}</div>
      </div>
      <div class="contact-date">${esc(date)}</div>
    </div>
    ${goalLabel ? `<div class="contact-tags"><span class="tag">${esc(goalLabel)}</span></div>` : ''}
    <div class="contact-message-preview">${esc(preview)}</div>
    <div class="contact-message-full hidden">${esc(msg)}</div>
    <div class="contact-actions">
      ${long ? '<button type="button" class="btn-link expand">Show full</button>' : '<span></span>'}
      <div class="right">
        <button type="button" class="icon-btn del" aria-label="Delete" title="Delete">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
        </button>
        <button type="button" class="btn-3d btn-3d-primary sm copy"><span class="button_top"><span class="copy-text">Copy</span></span></button>
      </div>
    </div>`;

  const prev = card.querySelector('.contact-message-preview');
  const full = card.querySelector('.contact-message-full');
  const exp  = card.querySelector('.expand');
  if (exp) exp.addEventListener('click', () => {
    const open = full.classList.toggle('hidden') === false;
    prev.classList.toggle('hidden', open);
    exp.textContent = open ? 'Show less' : 'Show full';
  });

  card.querySelector('.copy').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    try { await navigator.clipboard.writeText(msg); } catch (_) {}
    btn.classList.add('is-done');
    btn.querySelector('.copy-text').textContent = 'Copied';
    setTimeout(() => { btn.classList.remove('is-done'); btn.querySelector('.copy-text').textContent = 'Copy'; }, 1800);
  });

  card.querySelector('.del').addEventListener('click', async () => {
    await Cache.removeContact(c.id);
    renderRecentContacts();
  });
  return card;
}

// ─── Settings ─────────────────────────────────────────────────────────────────
function loadStoredSettings() {
  return new Promise((resolve) => chrome.storage.local.get(['userApiKey', 'userModel', 'userName', 'userBio', 'resumeFileName'], resolve));
}

async function loadSettings() {
  const s = await loadStoredSettings();
  if (s.userApiKey) $('api-key').value = s.userApiKey;
  if (s.userModel)  $('api-model').value = s.userModel;
  if (s.userName)   $('user-name').value = s.userName;
  if (s.userBio)    $('user-bio').value = s.userBio;
  if (s.userModel)  $('api-model').closest('details').open = true;
  updateProviderPill();
  updateHeaderStatus(s.userApiKey);
  setResumeUI(!!s.resumeFileName);
}

async function handleSaveSettings() {
  const payload = {
    userApiKey: $('api-key').value.trim(),
    userModel:  $('api-model').value.trim(),
    userName:   $('user-name').value.trim(),
    userBio:    $('user-bio').value.trim()
  };
  await new Promise((r) => chrome.storage.local.set(payload, r));
  updateHeaderStatus(payload.userApiKey);

  const el = $('settings-status');
  if (payload.userApiKey && !detectProvider(payload.userApiKey)) {
    el.textContent = "Saved, but that key format isn't recognised, so Free mode will be used.";
    el.className = 'status-bar status-warn';
  } else {
    el.textContent = 'Settings saved.';
    el.className = 'status-bar status-success';
  }
  clearTimeout(handleSaveSettings.t);
  handleSaveSettings.t = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function handleValidateKey() {
  const apiKey = $('api-key').value.trim();
  const model  = $('api-model').value.trim();
  const el = $('key-validation-status');
  if (!apiKey) {
    el.className = 'key-validation-status invalid';
    el.textContent = 'Paste a key first.';
    return;
  }

  const btn = $('validate-btn');
  btn.disabled = true;
  btn.querySelector('.button_top').innerHTML = '<span class="spinner"></span>';
  el.className = 'key-validation-status checking';
  el.textContent = 'Checking key…';

  let result;
  try { result = await send({ type: 'TEST_API_KEY', payload: { apiKey, model } }); }
  catch (err) { result = { valid: false, reason: err.message }; }

  btn.disabled = false;
  btn.querySelector('.button_top').textContent = 'Test';

  if (result.valid) {
    el.className = 'key-validation-status valid';
    el.textContent = `Works. ${result.label} key detected, AI mode is on.`;
    await new Promise((r) => chrome.storage.local.set({ userApiKey: apiKey, userModel: model }, r));
    updateHeaderStatus(apiKey);
  } else {
    el.className = 'key-validation-status invalid';
    el.textContent = result.reason || 'That key did not work.';
  }
}

// ─── Resume ───────────────────────────────────────────────────────────────────
function setResumeUI(has) {
  $('file-upload-area').classList.toggle('has-file', has);
  $('file-label').textContent = has ? 'Resume added' : 'Drop your resume here, or click to browse';
  $('file-sub').textContent   = has ? 'Click to replace it' : 'PDF, up to 3 MB. Stays on this device.';
  $('remove-resume-btn').classList.toggle('hidden', !has);
}

function resumeError(msg) {
  const el = $('resume-status');
  el.textContent = msg;
  el.className = 'resume-status error';
  setTimeout(() => el.classList.add('hidden'), 3500);
}

function processResumeFile(file) {
  $('resume-status').classList.add('hidden');
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!isPdf) return resumeError('That is not a PDF. Please choose a .pdf file.');
  if (file.size > 3 * 1024 * 1024) return resumeError('File is over 3 MB. Please use a smaller PDF.');

  const reader = new FileReader();
  reader.onerror = () => resumeError('Could not read that file.');
  reader.onload = (e) => {
    // Saved straight away, so there's no extra "now click Save" step.
    chrome.storage.local.set({ resumeBase64: e.target.result.split(',')[1], resumeFileName: file.name }, () => {
      if (chrome.runtime.lastError) return resumeError('Could not save the resume (storage full).');
      setResumeUI(true);
    });
  };
  reader.readAsDataURL(file);
}

function removeResume() {
  chrome.storage.local.remove(['resumeBase64', 'resumeFileName'], () => setResumeUI(false));
}

// ─── Utils ────────────────────────────────────────────────────────────────────
function esc(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
