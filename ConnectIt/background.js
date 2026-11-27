'use strict';

// background.js — ConnectIt
// Free Mode writes messages locally. Add your own key (Anthropic, OpenAI, Groq or Gemini)
// in Settings for AI-written messages. The provider is detected from the key automatically.

// ─── Providers ────────────────────────────────────────────────────────────────
const PROVIDERS = {
  anthropic: { label: 'Anthropic', model: 'claude-haiku-5-5' },
  openai:    { label: 'OpenAI',    model: 'gpt-4o-mini' },
  groq:      { label: 'Groq',      model: 'llama-3.3-70b-versatile' },
  gemini:    { label: 'Gemini',    model: 'gemini-flash-latest' }
};

function detectProvider(key = '') {
  const k = key.trim();
  if (/^sk-ant-/i.test(k)) return 'anthropic';
  if (/^gsk_/i.test(k))    return 'groq';
  if (/^AIza/.test(k))     return 'gemini';
  if (/^sk-/i.test(k))     return 'openai';   // sk-, sk-proj-, sk-svcacct-
  return null;
}

// ─── Router ───────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const run = (fn) => { fn().then(sendResponse).catch((e) => sendResponse({ success: false, error: e.message })); return true; };

  if (message.action === 'scrapeProfile')  return run(scrapeActiveTab);
  if (message.action === 'generateMessage') return run(() => quickGenerate(message.data));
  if (message.type === 'TEST_API_KEY')     return run(() => testKey(message.payload));
  if (message.type === 'RUN_ENRICH')       return run(() => enrich(message.payload));
  if (message.type === 'RUN_GENERATE')     return run(() => deepGenerate(message.payload));
  return false;
});

// ─── Scrape the active LinkedIn tab ───────────────────────────────────────────
async function scrapeActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab found.');
  if (!tab.url || !/linkedin\.com\/in\//.test(tab.url)) {
    throw new Error('Open a LinkedIn profile (linkedin.com/in/…) first.');
  }

  let result;
  try {
    result = await chrome.tabs.sendMessage(tab.id, { action: 'scrapeProfile' });
  } catch (_) {
    // Tab was open before the extension loaded — inject, then retry.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content_script.js'] });
    await delay(400);
    result = await chrome.tabs.sendMessage(tab.id, { action: 'scrapeProfile' });
  }
  if (!result?.success) throw new Error(result?.error || 'Could not read this profile. Refresh the page and try again.');
  return { success: true, data: result.data };
}

// ─── Settings helpers ─────────────────────────────────────────────────────────
function getSettings() {
  return new Promise((resolve) => chrome.storage.local.get(['userApiKey', 'userModel', 'userName', 'userBio'], resolve));
}

// ─── Test key ─────────────────────────────────────────────────────────────────
async function testKey({ apiKey, model }) {
  const provider = detectProvider(apiKey);
  if (!provider) {
    return { success: true, valid: false, reason: 'Unrecognised key. Expected sk-ant-…, sk-…, gsk_… or AIza…' };
  }
  try {
    await callLLM({ apiKey: apiKey.trim(), provider, model, system: '', prompt: 'Reply with the single word: OK', maxTokens: 30 });
    return { success: true, valid: true, provider, label: PROVIDERS[provider].label };
  } catch (err) {
    return { success: true, valid: false, provider, reason: err.message };
  }
}

// ─── Quick + Deep entry points ────────────────────────────────────────────────
async function quickGenerate({ profileData, messageType, tone, variant = 0, refine = '', previous = '' }) {
  const p = normalizeProfile(profileData);
  return generate({ p, hooks: buildHooks(p), messageType, tone, variant, refine, previous });
}

async function enrich({ rawProfileData }) {
  const profileJSON = normalizeProfile(rawProfileData);
  await delay(250); // lets the pipeline UI breathe
  return { success: true, profileJSON, enrichmentJSON: { topHooks: buildHooks(profileJSON), companyNews: [] } };
}

async function deepGenerate({ profileJSON, enrichmentJSON, messageType, tone, variant = 0, refine = '', previous = '' }) {
  const p = normalizeProfile(profileJSON);
  return generate({ p, hooks: enrichmentJSON?.topHooks || buildHooks(p), messageType, tone, variant, refine, previous });
}

// Uses AI if a key is saved; if the AI call fails, falls back to Free Mode and says so.
async function generate({ p, hooks, messageType, tone, variant, refine, previous }) {
  const settings = await getSettings();
  const apiKey   = (settings.userApiKey || '').trim();
  const provider = detectProvider(apiKey);
  const opts     = { variant, refine, previous };

  if (apiKey && provider) {
    try {
      const text = await aiMessage({ apiKey, provider, model: settings.userModel, p, hooks, messageType, tone, settings, ...opts });
      if (text) return { success: true, generatedMessage: text, engine: provider };
    } catch (err) {
      const fallback = localMessage(p, messageType, tone, settings, opts);
      return { success: true, generatedMessage: fallback, engine: 'free', notice: `${err.message} Used Free mode instead.` };
    }
  }
  return { success: true, generatedMessage: localMessage(p, messageType, tone, settings, opts), engine: 'free' };
}

// ─── Profile helpers ──────────────────────────────────────────────────────────
function normalizeProfile(raw = {}) {
  const name = (raw.name || '').trim();
  return {
    name,
    firstName:         name.split(/\s+/)[0] || 'there',
    headline:          raw.headline || '',
    currentTitle:      raw.currentTitle || '',
    currentCompany:    raw.currentCompany || '',
    location:          raw.location || '',
    about:             raw.about || '',
    recentPosts:       raw.recentPosts || [],
    experienceEntries: raw.experienceEntries || [],
    pastCompanies:     raw.pastCompanies || [],
    educationEntries:  raw.educationEntries || [],
    skills:            raw.skills || [],
    profileUrl:        raw.profileUrl || ''
  };
}

function buildHooks(p) {
  const hooks = [];
  const post = bestPost(p);
  if (post) hooks.push(`Recent post: "${post}"`);
  const title = cleanTitle(p);
  if (title && p.currentCompany) hooks.push(`Works as ${title} at ${p.currentCompany}`);
  else if (p.currentCompany)     hooks.push(`Currently at ${p.currentCompany}`);
  const skills = goodSkills(p.skills);
  if (skills.length)             hooks.push(`Skilled in ${skills.slice(0, 3).join(', ')}`);
  if (p.pastCompanies.length)    hooks.push(`Previously at ${p.pastCompanies.slice(0, 2).join(' and ')}`);
  if (p.educationEntries.length) hooks.push(`Studied at ${stringify(p.educationEntries[0])}`);
  if (!hooks.length && p.headline) hooks.push(`Headline: ${truncate(p.headline, 90)}`);
  return hooks.slice(0, 3);
}

// A usable "post": one complete sentence, not a headline echo, not UI chrome.
function bestPost(p) {
  const headline = (p.headline || '').toLowerCase();
  for (const raw of p.recentPosts || []) {
    const t = String(raw || '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/#\w+/g, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (t.length < 25) continue;
    if (t.includes('|') || t.includes('…') || t.includes('...')) continue;               // headline-like / cut off
    const low = t.toLowerCase();
    if (headline && (headline.includes(low.slice(0, 30)) || low.includes(headline.slice(0, 30)))) continue;
    if (/^(like|comment|repost|follow|connect|send|\d+\s+(likes?|comments?))/i.test(t)) continue;
    const first = t.split(/(?<=[.!?])\s+/)[0].replace(/[.!?]+$/, '').trim();
    if (first.length >= 25 && first.length <= 95) return first;
  }
  return '';
}

function cleanTitle(p) {
  const t = (p.currentTitle || '').split(/[·|]/)[0].replace(/\s+at\s+.+$/i, '').trim();
  return t.length > 2 && t.length < 60 ? t : '';
}

const GENERIC_SKILL = /^(microsoft|ms\s)|office|communication|teamwork|team work|leadership|problem.solving|time management|english|hindi|management$/i;
function goodSkills(skills = []) {
  return skills.map((s) => String(s).trim()).filter((s) => s.length > 1 && s.length <= 30 && !GENERIC_SKILL.test(s));
}

// ─── Free Mode writer ─────────────────────────────────────────────────────────
// Composes from parts so "New Angle" (variant) and the Refine chips actually change the message.
function localMessage(p, goal, tone, settings = {}, { variant = 0, refine = '' } = {}) {
  const v      = Math.abs(variant | 0);
  const first  = p.firstName;
  const me     = (settings.userName || '').trim();
  const meFirst = me.split(/\s+/)[0] || '';
  const bio    = (settings.userBio || '').trim();
  const co     = p.currentCompany;
  const cp     = co ? ` at ${co}` : '';
  const title  = cleanTitle(p);
  const post   = bestPost(p);
  const skills = goodSkills(p.skills).slice(0, 2);

  const greet = { Formal: `Hello ${first},`, Casual: `Hey ${first},` }[tone] || `Hi ${first},`;

  // 1) The hook — something specific, never a headline pasted back.
  const pool = [];
  if (post) pool.push(`Your recent post "${post}" really resonated with me.`, `Your post "${post}" stuck with me — well put.`);
  if (title && co) pool.push(`Your work as ${title} at ${co} caught my eye.`, `${co} is doing interesting work, and your role as ${title} stood out.`);
  else if (co)     pool.push(`What you're building at ${co} caught my eye.`);
  else if (title)  pool.push(`Your work as ${title} caught my eye.`);
  if (skills.length) pool.push(`Your background in ${joinList(skills)} stood out to me.`);
  if (!pool.length)  pool.push(`Your profile stood out to me — thoughtful work in a space I care about.`);
  const hook = pool[v % pool.length];

  // 2) A short intro of the sender, rewritten (never the raw bio).
  const intro = bio ? selfIntro(bio) : '';

  // 3) The ask.
  const topic = skills[0] || '';
  const asks = {
    Networking: [
      `Would love to connect and swap notes${topic ? ' on ' + topic : ''}.`,
      `I'm always keen to learn from people doing this well. Happy to connect?`,
      `I'd enjoy following your work. Open to connecting?`
    ],
    Job: [
      `I'm exploring roles${cp} and would value your view on what the team looks for. Open to a quick chat?`,
      `Are there openings${cp} where someone with my background could contribute? Even a quick pointer would help a lot.`,
      `${co || 'Your team'} is high on my list for what's next. Would you be open to a short chat?`
    ],
    Referral: [
      `If a role${cp} fits my background, would you be open to pointing me the right way, or referring me? Happy to share my resume first.`,
      `I'm applying for roles${cp}. Could I ask for ten minutes of advice, and a referral if you feel I'd be a fit?`,
      `Would you be comfortable sharing how hiring works${cp}? Any guidance would mean a lot, and I can send my resume.`
    ],
    Collaboration: [
      `I think there's room to build something together. Open to a quick chat to explore it?`,
      `I'd love to explore ways we could collaborate. Would a short call work?`,
      `Our work overlaps in interesting ways. Open to trading ideas and seeing if we can team up?`
    ]
  };
  const shortAsk = {
    Networking:    `Would love to connect.`,
    Job:           `Open to a quick chat about roles${cp}?`,
    Referral:      `Could you point me to the right person for roles${cp}?`,
    Collaboration: `Open to exploring something together?`
  };
  const list = asks[goal] || asks.Networking;
  const ask  = list[v % list.length];

  // 4) Sign-off.
  const close = tone === 'Formal' ? (me ? `Best regards,\n${me}` : 'Best regards') : (meFirst ? `— ${meFirst}` : '');

  let body;
  if (refine === 'shorter') {
    body = `${greet}\n\n${hook} ${shortAsk[goal] || shortAsk.Networking}`;
  } else if (refine === 'direct') {
    body = `${greet}\n\n${ask}\n\n${hook}`;
  } else if (refine === 'warmer') {
    const warmOpen = tone === 'Formal' ? 'I hope you are doing well.' : pickFrom(["Hope your week's going well.", "Hope you're having a great week."], v);
    body = `${greet}\n\n${warmOpen} ${hook}${intro ? ' ' + intro : ''}\n\n${ask} No pressure at all, and thanks for reading.`;
  } else {
    body = `${greet}\n\n${hook}${intro ? ' ' + intro : ''}\n\n${ask}`;
  }
  body += close ? (refine === 'shorter' ? `\n${close}` : `\n\n${close}`) : '';

  if (tone === 'Formal') body = formalize(body);
  return body.replace(/[ \t]{2,}/g, ' ').trim();
}

// "Ai and ML Intern" → "I'm an AI and ML intern."   "Building agents…" → "I'm currently building agents…"
function selfIntro(bio) {
  let b = bio.split(/[\n|;]|\.\s/)[0].replace(/\s+/g, ' ').replace(/[.!]+$/, '').trim();
  if (!b) return '';
  if (b.length > 90) b = b.slice(0, 90).replace(/\s+\S*$/, '');
  if (/^(i['’]m|i am|i\s)/i.test(b)) return b.charAt(0).toUpperCase() + b.slice(1) + '.';
  const norm  = normalizeCase(b);
  const low   = lowerFirst(norm);
  const words = norm.split(' ');
  if (/^(passionate|interested|curious|excited|keen|obsessed|focused|fascinated)\b/i.test(norm)) return `I'm ${low}.`;
  if (/^\w+ing$/i.test(words[0])) return `I'm currently ${low}.`;
  if (words.length <= 6 && /\b(intern|engineer|developer|student|analyst|designer|founder|manager|scientist|researcher|learner|consultant|specialist|trainee)\b/i.test(norm)) {
    return `I'm ${article(words[0])} ${low}.`;
  }
  return `My focus is ${low}.`;
}
function lowerFirst(s) { return /^[A-Z]{2,}\b/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1); }

const ACRONYMS = new Set(['ai', 'ml', 'llm', 'llms', 'nlp', 'ui', 'ux', 'sde', 'qa', 'it', 'hr', 'seo', 'api', 'sql', 'aws', 'gcp', 'ar', 'vr', 'cv', 'iot', 'saas', 'b2b', 'devops', 'rag']);
function normalizeCase(s) {
  return s.split(' ').map((w, i) => {
    const bare = w.replace(/[^\w]/g, '').toLowerCase();
    if (ACRONYMS.has(bare)) return w.toUpperCase();
    if (/^[A-Z]{2,5}$/.test(w)) return w;       // already an acronym
    return i === 0 ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase();
  }).join(' ').replace(/\s*&\s*/g, ' & ');
}
function article(firstWord) {
  const w = firstWord.replace(/[^\w]/g, '');
  if (/^[A-Z]{2,5}$/.test(w)) return /^[AEFHILMNORSX]/.test(w) ? 'an' : 'a';
  return /^[aeiou]/i.test(w) ? 'an' : 'a';
}

function formalize(t) {
  return t.replace(/\bI'm\b/g, 'I am').replace(/\bI'd\b/g, 'I would').replace(/\bI've\b/g, 'I have')
          .replace(/\bWould love to\b/g, 'I would welcome the chance to').replace(/\bAre there\b/g, 'Are there')
          .replace(/\bYou're\b/g, 'You are').replace(/\byou're\b/g, 'you are').replace(/\bthere's\b/g, 'there is');
}

// ─── AI writer (user's own key, any supported provider) ───────────────────────
const SYSTEM_PROMPT =
`You write LinkedIn outreach messages that real people actually answer.
Rules:
- 250-380 characters unless told otherwise. Plain text only: no emojis, hashtags, bullet points or placeholders.
- Open with ONE specific, true detail from the recipient's profile (a post, role, project or skill). Never open with "I came across your profile" or "I was impressed by".
- Mention the sender only if it helps, in one short clause that you rewrite in your own words. Never paste the sender's bio.
- Exactly one clear, low-pressure ask that matches the goal.
- Sound like a thoughtful person, not a template. No flattery clichés, no buzzwords, no "I hope this message finds you well".
- Every sentence must be complete. Greet by first name. End with the sender's first name if known.
- Return only the message text.`;

async function aiMessage({ apiKey, provider, model, p, hooks, messageType, tone, settings, variant, refine, previous }) {
  const recipient = {
    name: p.name, headline: p.headline, title: cleanTitle(p), company: p.currentCompany,
    about: truncate(p.about, 400), skills: goodSkills(p.skills).slice(0, 6),
    recentPost: bestPost(p) || undefined, pastCompanies: p.pastCompanies.slice(0, 3), education: p.educationEntries.slice(0, 2)
  };
  const goalText = { Networking: 'make a genuine new connection', Job: 'ask about job opportunities', Referral: 'ask for advice and possibly a referral', Collaboration: 'explore a collaboration' }[messageType] || messageType;
  const toneText = { Formal: 'polished and professional', Neutral: 'warm and natural', Casual: 'relaxed and conversational' }[tone] || tone;
  const refineText = {
    shorter: 'Make it clearly shorter (under 200 characters) while keeping one specific detail.',
    warmer:  'Make it warmer and more personable without becoming gushing.',
    direct:  'Lead with the ask, then give the reason in one line.'
  }[refine] || '';

  let prompt =
`Goal: ${goalText}. Tone: ${toneText}.
Recipient: ${JSON.stringify(recipient)}
Hooks to choose from: ${hooks.join(' | ') || '(none)'}
Sender: ${settings.userName || '(name not given)'}. Sender background: ${settings.userBio || '(not given)'}.`;

  if (previous) {
    prompt += `\n\nHere is the previous draft:\n${previous}\n\n` +
      (refine ? `Rewrite it. ${refineText}` : `Write a clearly different version: use a different hook and a different opening. (angle #${variant + 1})`);
  } else if (variant > 0) {
    prompt += `\n\nUse a different angle from usual. (angle #${variant + 1})`;
  }

  const { text, truncated } = await callLLM({ apiKey, provider, model, system: SYSTEM_PROMPT, prompt, maxTokens: 700 });
  return finish(text, truncated);
}

function finish(text, truncated) {
  let t = String(text || '').trim()
    .replace(/^```[a-z]*\n?|```$/g, '')
    .replace(/^(subject|message)\s*:.*\n+/i, '')
    .replace(/^["“]([\s\S]*)["”]$/, '$1')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (truncated) { // cut off by token limit → keep only complete sentences
    const m = t.match(/^[\s\S]*[.!?]/);
    if (m && m[0].length > t.length * 0.5) t = m[0];
  }
  return t;
}

// ─── One function, four providers ─────────────────────────────────────────────
async function callLLM({ apiKey, provider, model, system, prompt, maxTokens }) {
  const cfg = PROVIDERS[provider];
  const mdl = (model || '').trim() || cfg.model;
  let url, headers = { 'Content-Type': 'application/json' }, body;

  if (provider === 'anthropic') {
    url = 'https://api.anthropic.com/v1/messages';
    headers = { ...headers, 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
    body = { model: mdl, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
    if (system) body.system = system;
  } else if (provider === 'openai' || provider === 'groq') {
    url = provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.groq.com/openai/v1/chat/completions';
    headers.Authorization = `Bearer ${apiKey}`;
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
    body = { model: mdl, messages, temperature: 0.85 };
    body[provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  } else { // gemini
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}:generateContent`;
    headers['x-goog-api-key'] = apiKey;
    body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: Math.max(maxTokens, 1500), temperature: 0.85 } };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
  }

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (_) {
    throw new Error(`Couldn't reach ${cfg.label}. Check your connection.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(friendlyError(cfg.label, res.status, data));

  if (provider === 'anthropic') {
    return { text: (data.content || []).map((c) => c.text || '').join(''), truncated: data.stop_reason === 'max_tokens' };
  }
  if (provider === 'gemini') {
    const cand = data.candidates?.[0];
    return { text: (cand?.content?.parts || []).map((x) => x.text || '').join(''), truncated: cand?.finishReason === 'MAX_TOKENS' };
  }
  const choice = data.choices?.[0];
  return { text: choice?.message?.content || '', truncated: choice?.finish_reason === 'length' };
}

function friendlyError(label, status, data) {
  const raw = data?.error?.message || data?.message || '';
  if (status === 401 || status === 403) return `${label} rejected this key. Check it was copied in full.`;
  if (status === 404) return `${label} doesn't know that model. Set a valid model under Advanced in Settings.`;
  if (status === 429) return `${label} rate limit or quota reached. Try again shortly.`;
  if (status === 400 && /model/i.test(raw)) return `${label} didn't accept the model name. Check Advanced in Settings.`;
  return raw ? `${label}: ${truncate(raw, 120)}` : `${label} error (${status}).`;
}

// ─── Utils ────────────────────────────────────────────────────────────────────
function pickFrom(arr, i) { return arr[i % arr.length]; }
function joinList(a) { return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; }
function truncate(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s; }
function stringify(x) { return typeof x === 'string' ? x : (x?.school || x?.name || x?.title || Object.values(x || {}).join(', ')); }
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
