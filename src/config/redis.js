/**
 * Optional Redis for billboard last_rep_click.
 * Missing/unreachable REDIS_URL → in-memory Map with TTL (same API).
 */
let redis = null;
let connectAttempted = false;
const memory = new Map();

function memoryGet(key) {
  const hit = memory.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    memory.delete(key);
    return null;
  }
  return hit.value;
}

function memorySet(key, value, ttlSeconds) {
  memory.set(key, {
    value: String(value),
    expiresAt: Date.now() + Math.max(1, Number(ttlSeconds) || 1) * 1000,
  });
}

async function getRedis() {
  if (redis) return redis;
  if (connectAttempted) return null;
  connectAttempted = true;

  const url = String(process.env.REDIS_URL || "").trim();
  if (!url) {
    console.log("[REDIS] REDIS_URL not set — memory fallback for last_rep_click");
    return null;
  }

  try {
    const Redis = require("ioredis");
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      enableOfflineQueue: false,
    });
    client.on("error", (err) => {
      console.error("[REDIS] error:", err.message);
    });
    await client.ping();
    redis = client;
    console.log("[REDIS] connected");
    return redis;
  } catch (err) {
    console.error("[REDIS] connect failed — memory fallback:", err.message);
    try {
      if (redis) await redis.quit();
    } catch {
      /* ignore */
    }
    redis = null;
    return null;
  }
}

async function redisSet(key, value, ttlSeconds) {
  const ttl = Math.max(1, Number(ttlSeconds) || 1);
  const client = await getRedis();
  if (client) {
    try {
      await client.set(String(key), String(value), "EX", ttl);
      return "redis";
    } catch (err) {
      console.error("[REDIS] set failed:", err.message);
    }
  }
  memorySet(key, value, ttl);
  return "memory";
}

async function redisGet(key) {
  const client = await getRedis();
  if (client) {
    try {
      const value = await client.get(String(key));
      if (value != null) return value;
    } catch (err) {
      console.error("[REDIS] get failed:", err.message);
    }
  }
  return memoryGet(key);
}

module.exports = {
  getRedis,
  redisSet,
  redisGet,
};
