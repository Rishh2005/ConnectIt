'use strict';

// utils/cache.js — recent contacts (last 10) + last session, in chrome.storage.local

const Cache = (() => {
  const KEY = 'recentContacts';
  const SESSION = 'lastSession';
  const MAX = 10;

  const read = (keys) => new Promise((resolve) => {
    chrome.storage.local.get(keys, (r) => resolve(r || {}));
  });

  const write = (obj) => new Promise((resolve, reject) => {
    chrome.storage.local.set(obj, () => {
      const err = chrome.runtime.lastError;
      err ? reject(new Error(err.message)) : resolve();
    });
  });

  const idOf = (c) => c.profileUrl || `${c.name}-${c.company}`;

  async function getContacts() {
    const r = await read([KEY]);
    return Array.isArray(r[KEY]) ? r[KEY] : [];
  }

  // Newest first. Same person → latest message replaces the old one.
  async function addContact(contact) {
    const list = await getContacts();
    const entry = { ...contact, id: contact.id || Date.now().toString(36), timestamp: contact.timestamp || Date.now() };
    const updated = [entry, ...list.filter((c) => idOf(c) !== idOf(entry))].slice(0, MAX);
    await write({ [KEY]: updated });
    return updated;
  }

  async function removeContact(id) {
    const list = await getContacts();
    const updated = list.filter((c) => c.id !== id);
    await write({ [KEY]: updated });
    return updated;
  }

  const clearContacts = () => write({ [KEY]: [] });

  // So the popup can restore itself after it closes (Chrome closes it on any outside click).
  const saveSession = (data) => write({ [SESSION]: data });
  async function getSession() { return (await read([SESSION]))[SESSION] || null; }

  return { getContacts, addContact, removeContact, clearContacts, saveSession, getSession };
})();
