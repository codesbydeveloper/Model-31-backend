const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const sharp = require("sharp");
const QRCode = require("qrcode");
const AppError = require("../utils/AppError");
const {
  DEALER_CODE,
  normalizeRepCode,
} = require("./billboardRepCodeService");
const { buildFriendlySmsText } = require("./friendlySmsTextService");
const {
  loadDealer,
  resolvePhoneMode,
  findVehicle,
  vehicleTitle,
  money,
  stockOf,
  smsDeepLink,
} = require("./socialBillboardService");

const WIDTH = 1080;
const BANNER_HEIGHT = 250;
const QR_SIZE = 210;
const UPLOADS_ROOT = path.join(__dirname, "..", "..", "uploads");
const REMOTE_CACHE_DIR = path.join(UPLOADS_ROOT, "billboard", "remote-cache");

/** In-memory cache so Square+Story share doesn't re-download the same CSV image_url. */
const remotePhotoCache = new Map();
const REMOTE_PHOTO_CACHE_TTL_MS = 60 * 60 * 1000;
const REMOTE_PHOTO_CACHE_MAX = 40;

function cacheGet(url) {
  const hit = remotePhotoCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > REMOTE_PHOTO_CACHE_TTL_MS) {
    remotePhotoCache.delete(url);
    return null;
  }
  return hit.buf;
}

function cacheSet(url, buf) {
  if (!buf || !buf.length) return;
  if (remotePhotoCache.size >= REMOTE_PHOTO_CACHE_MAX) {
    const oldest = remotePhotoCache.keys().next().value;
    if (oldest) remotePhotoCache.delete(oldest);
  }
  remotePhotoCache.set(url, { buf, at: Date.now() });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remoteDiskCachePath(url) {
  const hash = crypto.createHash("sha1").update(String(url)).digest("hex");
  return path.join(REMOTE_CACHE_DIR, `${hash}.img`);
}

async function readDiskCache(url) {
  const filePath = remoteDiskCachePath(url);
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = await fs.promises.readFile(filePath);
    // Reject tiny/HTML error pages that some hosts return under rate-limit.
    if (!buf || buf.length < 4096) {
      await fs.promises.unlink(filePath).catch(() => {});
      return null;
    }
    await sharp(buf).metadata();
    cacheSet(url, buf);
    return buf;
  } catch {
    await fs.promises.unlink(filePath).catch(() => {});
    return null;
  }
}

async function writeDiskCache(url, buf) {
  try {
    fs.mkdirSync(REMOTE_CACHE_DIR, { recursive: true });
    await fs.promises.writeFile(remoteDiskCachePath(url), buf);
  } catch (err) {
    console.warn("[STAMPED] Disk cache write failed:", err.message || err);
  }
}

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function photoUrlOf(car) {
  if (!car) return "";
  const fromImages = car.images?.[0]?.url || car.images?.[0]?.image_url || "";
  return String(
    fromImages ||
      car.photo_url ||
      car.photoUrl ||
      car.image_url ||
      car.imageUrl ||
      ""
  ).trim();
}

/** All candidate photo URLs from inventory (CSV image_url links + uploads). */
function photoUrlCandidates(car) {
  if (!car) return [];
  const list = [];
  const push = (value) => {
    const url = String(value || "").trim();
    if (url && !list.includes(url)) list.push(url);
  };
  for (const img of car.images || []) {
    push(img?.url || img?.image_url);
  }
  push(car.photo_url);
  push(car.photoUrl);
  push(car.image_url);
  push(car.imageUrl);
  return list;
}

function publicOrigin() {
  const explicit = String(
    process.env.PUBLIC_BASE_URL || process.env.BACKEND_PUBLIC_URL || ""
  ).trim();
  if (explicit) return explicit.replace(/\/$/, "");
  return `http://127.0.0.1:${process.env.PORT || 5000}`;
}

/**
 * CSV inventory uses image_url links (http/https), not uploaded files.
 * Many CDNs (incl. Wikimedia) block bare Node fetch — send browser-like headers.
 */
async function fetchRemotePhoto(url, attempt = 1) {
  const mem = cacheGet(url);
  if (mem) return mem;

  // CSV image_url: download once to disk so share works even if host rate-limits later.
  if (attempt === 1) {
    const disk = await readDiskCache(url);
    if (disk) return disk;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Model31Billboard/1.0",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: "https://www.google.com/",
      },
    });
    if (!res.ok) {
      // Missing/placeholder photos are normal — don't spam the console.
      if (res.status === 404 || res.status === 410) {
        return null;
      }
      // CSV image hosts sometimes rate-limit; wait and retry.
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const retryAfterSec = Number(res.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfterSec)
          ? Math.min(15000, retryAfterSec * 1000)
          : attempt * 2500;
        await sleep(waitMs);
        return fetchRemotePhoto(url, attempt + 1);
      }
      if (attempt < 2) {
        await sleep(600 * attempt);
        return fetchRemotePhoto(url, attempt + 1);
      }
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return null;
    // Validate with sharp so we don't stamp HTML error pages.
    await sharp(buf).metadata();
    cacheSet(url, buf);
    await writeDiskCache(url, buf);
    return buf;
  } catch (err) {
    if (attempt < 3) {
      await sleep(700 * attempt);
      return fetchRemotePhoto(url, attempt + 1);
    }
    console.warn(`[STAMPED] Photo fetch failed for ${url}:`, err.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isPlaceholderPhotoUrl(url) {
  const raw = String(url || "").trim().toLowerCase();
  if (!raw) return true;
  return (
    raw.includes("example.com") ||
    raw.includes("placeholder") ||
    raw.includes("via.placeholder.com") ||
    raw.endsWith("/civic.jpg")
  );
}

async function loadPhotoBuffer(photoUrl) {
  if (!photoUrl) return null;
  const raw = String(photoUrl).trim();
  if (!raw) return null;
  if (isPlaceholderPhotoUrl(raw)) return null;

  // Local upload path served by Express /uploads
  if (raw.startsWith("/uploads/") || raw.startsWith("uploads/")) {
    const rel = raw.replace(/^\/?uploads[\\/]/, "");
    const filePath = path.join(UPLOADS_ROOT, rel);
    if (fs.existsSync(filePath)) {
      try {
        const buf = await fs.promises.readFile(filePath);
        await sharp(buf).metadata();
        return buf;
      } catch {
        return null;
      }
    }
    // File not on disk — skip HTTP self-fetch (that was the 404 spam).
    return null;
  }

  // Absolute local upload URL → read from disk, don't HTTP round-trip
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/uploads\//i.test(raw)) {
    try {
      const pathname = new URL(raw).pathname;
      if (pathname.startsWith("/uploads/")) {
        return loadPhotoBuffer(pathname);
      }
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//i.test(raw)) {
    return fetchRemotePhoto(raw);
  }

  // Protocol-relative //cdn.example.com/car.jpg
  if (raw.startsWith("//")) {
    return fetchRemotePhoto(`https:${raw}`);
  }

  if (path.isAbsolute(raw) && fs.existsSync(raw)) {
    try {
      const buf = await fs.promises.readFile(raw);
      await sharp(buf).metadata();
      return buf;
    } catch {
      return null;
    }
  }

  return null;
}

/** Try each inventory image URL until one loads (CSV may list several). */
async function loadCarPhotoBuffer(car) {
  const urls = photoUrlCandidates(car);
  for (const url of urls) {
    const buf = await loadPhotoBuffer(url);
    if (buf && buf.length) return buf;
  }
  return null;
}

function buildBannerSvg({ title, price, stock, repCode }) {
  const safeTitle = escapeXml(String(title || "Vehicle").slice(0, 28));
  const safePrice = escapeXml(price || "VIP PRICE");
  const safeStock = escapeXml(stock);
  const safeRep = escapeXml(repCode);
  return Buffer.from(`<svg width="${WIDTH}" height="${BANNER_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
  <rect x="0" y="0" width="${WIDTH}" height="${BANNER_HEIGHT}" fill="rgba(15, 23, 42, 0.92)" />
  <text x="36" y="75" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="44" font-weight="bold">${safeTitle}</text>
  <text x="36" y="138" fill="#4ade80" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="bold">${safePrice} • Scan to Text Me Directly</text>
  <text x="36" y="198" fill="#cbd5e1" font-family="Arial, Helvetica, sans-serif" font-size="26">Stock #${safeStock} • Rep ${safeRep}</text>
</svg>`);
}

async function darkFallbackBuffer(width, height) {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 15, g: 23, b: 42 },
    },
  })
    .png()
    .toBuffer();
}

/**
 * Step 5–7: stamped square / story PNG for Social Billboard share.
 * No photo → dark canvas + banner + QR (not an error).
 */
async function generateStampedPost(dealerId, stock, query = {}) {
  if (!dealerId) throw new AppError("Dealership is required", 400);
  const cleanStock = String(stock || "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  if (!cleanStock) throw new AppError("Stock number is required", 400);

  const rawRep = String(query.repId || query.repCode || query.code || DEALER_CODE)
    .trim()
    .toUpperCase();
  const repCode = normalizeRepCode(rawRep) || DEALER_CODE;
  const formatRaw = String(query.format || "square").toLowerCase().trim();
  const isStory =
    formatRaw === "story" ||
    formatRaw === "stories" ||
    formatRaw === "reel" ||
    formatRaw === "reels" ||
    formatRaw === "9:16" ||
    formatRaw === "9x16";

  const dealer = await loadDealer(dealerId);
  if (!dealer) throw new AppError("Dealership not found", 404);

  const car = await findVehicle(dealerId, cleanStock);
  if (!car) throw new AppError("Vehicle not found", 404);

  const { phone } = resolvePhoneMode(dealer);
  const title = vehicleTitle(car);
  const priceLabel = Number(car.price) > 0 ? money(car.price) : "VIP PRICE";

  const smsBody = buildFriendlySmsText({
    repCode,
    stock: stockOf(car) || cleanStock,
    car,
  });
  const deepLink = phone
    ? smsDeepLink(phone, smsBody)
    : `sms:?&body=${encodeURIComponent(smsBody)}`;
  const qrBuffer = await QRCode.toBuffer(deepLink, {
    width: QR_SIZE,
    margin: 1,
    errorCorrectionLevel: "M",
  });

  const bannerSvg = buildBannerSvg({
    title,
    price: priceLabel,
    stock: stockOf(car) || cleanStock,
    repCode,
  });

  const rawPhotoBuffer = await loadCarPhotoBuffer(car);
  // Always PNG for composite layers (JPEG/WebP layers can fail to stamp on Story).
  const qrPng = await sharp(qrBuffer).png().toBuffer();
  const bannerPng = await sharp(bannerSvg).png().toBuffer();
  let stampedPng;

  if (isStory) {
    // Step 6: 9:16 Story — tall image, full car visible.
    // Checklist #3: keep QR out of bottom 20% + right 15% (TikTok/Reels UI).
    const storyHeight = 1920;
    const bottomUnsafe = Math.round(storyHeight * 0.2); // 384
    const rightUnsafe = Math.round(WIDTH * 0.15); // 162
    const qrMaxBottom = storyHeight - bottomUnsafe; // 1536
    const qrMaxRight = WIDTH - rightUnsafe; // 918
    const qrLeft = Math.max(0, qrMaxRight - QR_SIZE); // 708
    const qrTopMax = qrMaxBottom - QR_SIZE; // 1326

    // Banner sits just above the unsafe bottom band so it doesn't cover captions either.
    const bannerTop = Math.min(
      storyHeight - BANNER_HEIGHT - bottomUnsafe,
      qrTopMax - 24
    ); // ~1302
    const carMaxHeight = bannerTop - 160;

    // QR sits above banner, fully inside the safe zone.
    const qrTop = Math.min(bannerTop - QR_SIZE - 16, qrTopMax);

    let backdrop;
    let carLayer = null;
    let carTop = 160;
    let carLeft = 0;

    if (rawPhotoBuffer) {
      // Blur a smaller image then upscale — much faster, avoids FE share timeouts.
      const smallBlur = await sharp(rawPhotoBuffer)
        .resize(270, 480, { fit: "cover" })
        .blur(12)
        .modulate({ brightness: 0.4 })
        .png()
        .toBuffer();
      backdrop = await sharp(smallBlur)
        .resize(WIDTH, storyHeight, { fit: "fill" })
        .png()
        .toBuffer();

      // Full-width car, uncropped as much as possible (fit inside).
      carLayer = await sharp(rawPhotoBuffer)
        .resize(WIDTH, carMaxHeight, { fit: "inside", withoutEnlargement: false })
        .png()
        .toBuffer();
      const fgMeta = await sharp(carLayer).metadata();
      const fgHeight = fgMeta.height || carMaxHeight;
      const fgWidth = fgMeta.width || WIDTH;
      carLeft = Math.max(0, Math.round((WIDTH - fgWidth) / 2));
      // Sit car just above the banner (not lost in a huge empty dark field).
      carTop = Math.max(80, bannerTop - fgHeight - 24);
    } else {
      backdrop = await darkFallbackBuffer(WIDTH, storyHeight);
      // Soft panel so no-photo story isn't a flat void.
      carLayer = await sharp({
        create: {
          width: WIDTH - 80,
          height: Math.min(720, carMaxHeight),
          channels: 3,
          background: { r: 30, g: 41, b: 59 },
        },
      })
        .png()
        .toBuffer();
      carLeft = 40;
      carTop = Math.max(120, bannerTop - (Math.min(720, carMaxHeight) + 24));
    }

    const layers = [{ input: backdrop, top: 0, left: 0 }];
    if (carLayer) layers.push({ input: carLayer, top: carTop, left: carLeft });
    layers.push({ input: bannerPng, top: bannerTop, left: 0 });
    layers.push({ input: qrPng, top: qrTop, left: qrLeft });

    stampedPng = await sharp({
      create: {
        width: WIDTH,
        height: storyHeight,
        channels: 3,
        background: { r: 15, g: 23, b: 42 },
      },
    })
      .composite(layers)
      .png()
      .toBuffer();
  } else {
    // Step 5: 1:1 Square feed post (1080×1080)
    const squareSize = 1080;
    const base = rawPhotoBuffer
      ? await sharp(rawPhotoBuffer)
          .resize(WIDTH, squareSize, { fit: "cover" })
          .png()
          .toBuffer()
      : await darkFallbackBuffer(WIDTH, squareSize);

    const bannerTop = squareSize - BANNER_HEIGHT;
    stampedPng = await sharp(base)
      .composite([
        { input: bannerPng, top: bannerTop, left: 0 },
        { input: qrPng, top: bannerTop + 20, left: 840 },
      ])
      .png()
      .toBuffer();
  }

  return {
    png: stampedPng,
    contentType: "image/png",
    format: isStory ? "story" : "square",
    stock: stockOf(car) || cleanStock,
    repCode,
    hasPhoto: Boolean(rawPhotoBuffer),
  };
}

module.exports = {
  generateStampedPost,
  photoUrlOf,
  photoUrlCandidates,
  loadPhotoBuffer,
  loadCarPhotoBuffer,
};
