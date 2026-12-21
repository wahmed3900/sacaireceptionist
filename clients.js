// Load per-number business settings without requiring committed PII files.
// Order: CLIENTS_JSON env → local clients.json → optional env fallback.
// MongoDB hydration is async and only used when the in-memory map is still empty.
const fs = require('fs');
const path = require('path');

const clients = {};

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseClientsJson(raw, source) {
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error('expected an object keyed by Twilio number');
    }
    return parsed;
  } catch (e) {
    console.error(`[clients] Failed to parse ${source}: ${e.message}`);
    return null;
  }
}

function applyClients(map) {
  for (const key of Object.keys(clients)) delete clients[key];
  if (!isPlainObject(map)) return 0;
  let count = 0;
  for (const [number, cfg] of Object.entries(map)) {
    if (!number || !isPlainObject(cfg)) continue;
    clients[number] = { ...cfg, twilioNumber: number };
    count += 1;
  }
  return count;
}

function fallbackFromEnv() {
  const number = (process.env.CLIENT_TWILIO_NUMBER || '').trim();
  const ownerPhone = (process.env.CLIENT_OWNER_PHONE || '').trim();
  if (!number || !ownerPhone) return null;
  return {
    [number]: {
      name: process.env.CLIENT_NAME || 'AI Receptionist',
      ownerPhone,
      ringSeconds: Number(process.env.CLIENT_RING_SECONDS || 20),
      textBackMessage: process.env.CLIENT_TEXT_BACK_MESSAGE ||
        'Sorry we missed your call. We will text you right back.',
      aiMode: process.env.CLIENT_AI_MODE || 'always',
      timezone: process.env.CLIENT_TIMEZONE || 'America/Los_Angeles',
    },
  };
}

function loadClientsSync() {
  if (process.env.CLIENTS_JSON) {
    const parsed = parseClientsJson(process.env.CLIENTS_JSON, 'CLIENTS_JSON');
    if (parsed) {
      const count = applyClients(parsed);
      console.log(`[clients] Loaded ${count} client(s) from CLIENTS_JSON`);
      return count;
    }
  }

  const filePath = process.env.CLIENTS_FILE || path.join(__dirname, 'clients.json');
  if (fs.existsSync(filePath)) {
    try {
      const parsed = parseClientsJson(fs.readFileSync(filePath, 'utf8'), filePath);
      if (parsed) {
        const count = applyClients(parsed);
        console.log(`[clients] Loaded ${count} client(s) from ${path.basename(filePath)}`);
        return count;
      }
    } catch (e) {
      console.error(`[clients] Could not read ${filePath}: ${e.message}`);
    }
  } else {
    console.warn(`[clients] ${path.basename(filePath)} not found; trying other sources`);
  }

  const fallback = fallbackFromEnv();
  if (fallback) {
    const count = applyClients(fallback);
    console.log(`[clients] Loaded ${count} client(s) from CLIENT_TWILIO_NUMBER/CLIENT_OWNER_PHONE`);
    return count;
  }

  applyClients({});
  console.warn('[clients] No client configuration loaded. Voice/SMS will report numbers as unset until CLIENTS_JSON, clients.json, MongoDB, or CLIENT_* env vars are provided.');
  return 0;
}

function docsToClientMap(docs) {
  const map = {};
  for (const doc of docs || []) {
    if (!isPlainObject(doc)) continue;
    const number = doc.twilioNumber || doc.number || (typeof doc._id === 'string' ? doc._id : '');
    if (!number) continue;
    const { _id, ...rest } = doc;
    map[number] = rest;
  }
  return map;
}

async function hydrateClientsFromMongo() {
  if (Object.keys(clients).length > 0) return Object.keys(clients).length;
  const uri = process.env.MONGODB_URI;
  if (!uri) return 0;

  let mongo;
  try {
    const { MongoClient } = require('mongodb');
    mongo = new MongoClient(uri);
    await mongo.connect();
    const dbName = process.env.MONGODB_DB || 'ai_receptionist';
    const docs = await mongo.db(dbName).collection('clients').find({}).toArray();
    const map = docsToClientMap(docs);
    const count = applyClients(map);
    if (count) console.log(`[clients] Loaded ${count} client(s) from MongoDB`);
    return count;
  } catch (e) {
    console.error('[clients] MongoDB load failed:', e.message);
    return 0;
  } finally {
    if (mongo) await mongo.close().catch(() => {});
  }
}

function getBiz(twilioNumber) {
  return clients[twilioNumber];
}

function listClients() {
  return clients;
}

function firstClient() {
  return Object.values(clients)[0] || null;
}

loadClientsSync();

module.exports = {
  clients,
  getBiz,
  listClients,
  firstClient,
  loadClientsSync,
  hydrateClientsFromMongo,
  applyClients,
};
