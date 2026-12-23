"use strict";

/**
 * Music card Ark JSON signing client.
 *
 * QQ rejects unsigned `com.tencent.structmsg` music Ark payloads with
 * "发送者版本过低，无法展示内容". This module delegates music card assembly
 * and signing to a configured external HTTP signing service (`MUSIC_SIGN_URL`).
 */

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 262144;
const MAX_ERROR_SNIPPET_CHARS = 200;

const ID_MUSIC_TYPES = new Set(["qq", "163", "kugou", "migu", "kuwo"]);

const _config = {
  url: "",
  token: "",
  timeoutMs: DEFAULT_TIMEOUT_MS,
  fetchImpl: null,
};

/**
 * Update module-level music signing configuration.
 *
 * @param {object} [opts]
 * @param {string} [opts.url]
 * @param {string} [opts.token]
 * @param {number} [opts.timeoutMs]
 * @param {Function|null} [opts.fetchImpl]
 */
function setMusicSignConfig(opts = {}) {
  if (!opts || typeof opts !== "object") return;
  if (opts.url !== undefined) {
    _config.url = String(opts.url || "").trim();
  }
  if (opts.token !== undefined) {
    _config.token = String(opts.token || "").trim();
  }
  if (opts.timeoutMs !== undefined) {
    const n = Number(opts.timeoutMs);
    _config.timeoutMs = Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
  }
  if (opts.fetchImpl !== undefined) {
    _config.fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : null;
  }
}

/**
 * Return a snapshot of the current music signing configuration.
 *
 * @returns {{ url: string, token: string, timeoutMs: number, fetchImpl: Function|null }}
 */
function getMusicSignConfig() {
  return { ..._config };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidArkObject(value) {
  return (
    isPlainObject(value) &&
    typeof value.app === "string" &&
    value.app.trim().length > 0 &&
    isPlainObject(value.meta)
  );
}

/**
 * Build and validate the JSON request payload for the music signing service
 * from an OneBot v11 `music` segment `data` object.
 *
 * @param {object} data
 * @returns {object}
 */
function buildMusicSignPayload(data) {
  const d = data && typeof data === "object" ? data : {};
  const rawType = String(d.type ?? "").trim().toLowerCase();
  const normalizedType = rawType === "netease" ? "163" : rawType;

  if (ID_MUSIC_TYPES.has(normalizedType)) {
    const rawId = d.id;
    const validType =
      (typeof rawId === "string" && rawId.trim().length > 0) ||
      (typeof rawId === "number" && Number.isFinite(rawId));
    if (!validType) {
      throw new Error(`Music card type "${normalizedType}" requires a non-empty "id"`);
    }
    return {
      type: normalizedType,
      id: String(rawId).trim(),
    };
  }

  if (normalizedType === "custom") {
    if (typeof d.url !== "string" || !d.url.trim()) {
      throw new Error('Custom music card requires a non-empty "url"');
    }
    if (typeof d.title !== "string" || !d.title.trim()) {
      throw new Error('Custom music card requires a non-empty "title"');
    }
    return {
      type: "custom",
      url: String(d.url),
      audio: String(d.audio || ""),
      title: String(d.title),
      image: String(d.image || ""),
      singer: String(d.singer || d.content || ""),
      ...(d.content != null ? { content: String(d.content) } : {}),
      ...(d.subtype ? { subtype: String(d.subtype) } : {}),
    };
  }

  throw new Error(`Unsupported music card type: ${rawType || "(empty)"}`);
}

/**
 * Parse and validate a response body from the music signing service.
 * Accepts either a direct Ark JSON object (`{ app, meta, ... }`) or a wrapped
 * envelope (`{ code, data }` / `{ ark }`) where the inner Ark may be a JSON
 * string or an object.
 *
 * @param {string} rawText
 * @returns {string} Serialized Ark JSON string
 */
function parseMusicSignResponse(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new Error("Music sign server returned empty response");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Music sign server returned non-JSON response: ${err.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Music sign server returned invalid Ark JSON");
  }

  if (typeof parsed.code === "number" && parsed.code !== 0 && !parsed.app) {
    throw new Error(`Music sign server error ${parsed.code}: ${parsed.msg || parsed.message || ""}`);
  }

  let arkObj = parsed;
  if (!isValidArkObject(arkObj)) {
    const wrapped = parsed.data != null ? parsed.data : parsed.ark;
    if (typeof wrapped === "string") {
      try {
        arkObj = JSON.parse(wrapped);
      } catch {
        throw new Error("Music sign server returned invalid Ark JSON");
      }
    } else if (isPlainObject(wrapped)) {
      arkObj = wrapped;
    }
  }

  if (!isValidArkObject(arkObj)) {
    throw new Error("Music sign server returned invalid Ark JSON");
  }

  return JSON.stringify(arkObj);
}

/**
 * Read a Fetch Response body as UTF-8 text while enforcing a maximum byte limit.
 *
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readResponseTextBounded(res, maxBytes) {
  const clHeader = res.headers && typeof res.headers.get === "function"
    ? res.headers.get("content-length")
    : null;
  if (clHeader != null && /^\d+$/.test(String(clHeader).trim())) {
    if (Number(clHeader) > maxBytes) {
      throw new Error(`Music sign server response exceeds ${maxBytes} bytes`);
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`Music sign server response exceeds ${maxBytes} bytes`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`Music sign server response exceeds ${maxBytes} bytes`);
  }
  return text;
}

/**
 * Request a signed music Ark JSON card from the configured music signing server.
 *
 * @param {object} data OneBot v11 `music` segment `data`
 * @param {object} [overrides] Optional per-call overrides ({ url, token, timeoutMs, fetchImpl })
 * @returns {Promise<string>} Serialized signed Ark JSON string
 */
async function signMusicCard(data, overrides = {}) {
  const base = getMusicSignConfig();
  const ov = overrides && typeof overrides === "object" ? overrides : {};

  const url = ov.url !== undefined ? String(ov.url || "").trim() : base.url;
  const token = ov.token !== undefined ? String(ov.token || "").trim() : base.token;
  const rawTimeout = ov.timeoutMs !== undefined ? Number(ov.timeoutMs) : base.timeoutMs;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS;
  const fetchFn = (ov.fetchImpl !== undefined ? ov.fetchImpl : base.fetchImpl) || globalThis.fetch;

  if (!url) {
    throw new Error(
      "Music card signing requires MUSIC_SIGN_URL (--music-sign-url) to be configured; QQ rejects unsigned music Ark cards."
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid MUSIC_SIGN_URL: ${url}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Invalid MUSIC_SIGN_URL: unsupported protocol ${parsedUrl.protocol}`);
  }

  if (typeof fetchFn !== "function") {
    throw new Error("Fetch API is unavailable in this Node.js runtime");
  }

  const payload = buildMusicSignPayload(data);
  const headers = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    let snippet = "";
    try {
      const errText = await readResponseTextBounded(res, 4096);
      snippet = errText.trim().slice(0, MAX_ERROR_SNIPPET_CHARS);
    } catch {}
    throw new Error(
      snippet ? `Music sign server HTTP ${res.status}: ${snippet}` : `Music sign server HTTP ${res.status}`
    );
  }

  const text = await readResponseTextBounded(res, MAX_RESPONSE_BYTES);
  return parseMusicSignResponse(text);
}

module.exports = {
  setMusicSignConfig,
  getMusicSignConfig,
  buildMusicSignPayload,
  parseMusicSignResponse,
  signMusicCard,
};
