"use strict";

/**
 * OneBot v12 <-> OneBot v11 message segment bridge.
 *
 * Waylay's kernel speaks v11 internally (see ../onebot/message.js), so the v12
 * adapter is a translation layer:
 *
 *   incoming v12 message  -> v11 segments -> NTQQ elements
 *   NTQQ elements         -> v11 segments -> outgoing v12 message
 *
 * Standard v12 segments: text / mention / mention_all / image / voice / audio /
 * video / file / location / reply. Everything QQ-specific is exposed as an
 * extension segment with the `qq.` prefix, following OneBot 12 扩展规则.
 */

const QQ = "qq.";

/** Action-level error carrying an OneBot 12 retcode. */
class SegmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SegmentError";
    this.code = code;
  }
}

const RTC = {
  UNSUPPORTED_SEGMENT: 10005,
  BAD_SEGMENT_DATA: 10006,
  UNSUPPORTED_SEGMENT_DATA: 10007,
};

const str = (v) => (v == null ? "" : String(v));

/** Strip the `qq.` prefix so both `face` and `qq.face` are accepted on input. */
function baseType(type) {
  const t = str(type);
  return t.startsWith(QQ) ? t.slice(QQ.length) : t;
}

// ---------------------------------------------------------------- v11 -> v12

/**
 * Convert a single OneBot v11 segment to a OneBot v12 segment.
 * Unknown v11 types are passed through as `qq.<type>` so nothing is silently lost.
 */
function v11SegmentToV12(seg) {
  if (typeof seg === "string") return { type: "text", data: { text: seg } };
  if (!seg || typeof seg !== "object" || !seg.type) return null;

  const d = seg.data && typeof seg.data === "object" ? seg.data : {};

  switch (seg.type) {
    case "text":
      return { type: "text", data: { text: str(d.text) } };

    case "at":
      if (str(d.qq) === "all") return { type: "mention_all", data: {} };
      return {
        type: "mention",
        data: { user_id: str(d.qq), ...(d.name ? { [QQ + "name"]: str(d.name) } : {}) },
      };

    case "reply":
      return { type: "reply", data: { message_id: str(d.id || d.message_id) } };

    case "image": {
      // Prefer the resolvable reference (proxy URL) as file_id: a client echoing
      // file_id back must be able to re-send the picture.
      const fileId = str(d.url || d.file);
      return {
        type: "image",
        data: {
          file_id: fileId,
          ...(d.file ? { [QQ + "file"]: str(d.file) } : {}),
          ...(d.url ? { [QQ + "url"]: str(d.url) } : {}),
          ...(d.file_size ? { [QQ + "file_size"]: str(d.file_size) } : {}),
          ...(d.subType != null ? { [QQ + "sub_type"]: str(d.subType) } : {}),
        },
      };
    }

    case "record": {
      const fileId = str(d.url || d.file);
      return {
        type: "voice",
        data: {
          file_id: fileId,
          ...(d.file ? { [QQ + "file"]: str(d.file) } : {}),
          ...(d.url ? { [QQ + "url"]: str(d.url) } : {}),
          ...(d.file_size ? { [QQ + "file_size"]: str(d.file_size) } : {}),
        },
      };
    }

    case "video": {
      const fileId = str(d.url || d.file);
      return {
        type: "video",
        data: {
          file_id: fileId,
          ...(d.file ? { [QQ + "file"]: str(d.file) } : {}),
          ...(d.url ? { [QQ + "url"]: str(d.url) } : {}),
          ...(d.file_size ? { [QQ + "file_size"]: str(d.file_size) } : {}),
        },
      };
    }

    case "file":
      return {
        type: "file",
        data: {
          // fileUuid 无法直接回发，优先给出可解析的路径 / URL
          file_id: str(d.url || d.file || d.file_id),
          ...(d.file ? { [QQ + "file"]: str(d.file) } : {}),
          ...(d.url ? { [QQ + "url"]: str(d.url) } : {}),
          ...(d.file_size ? { [QQ + "file_size"]: str(d.file_size) } : {}),
        },
      };

    case "face":
      return { type: QQ + "face", data: { id: str(d.id) } };

    case "mface":
      return {
        type: QQ + "mface",
        data: {
          ...(d.emoji_id ? { id: str(d.emoji_id) } : {}),
          ...(d.summary ? { summary: str(d.summary) } : {}),
          ...(d.url ? { [QQ + "url"]: str(d.url) } : {}),
          ...(d.key ? { [QQ + "key"]: str(d.key) } : {}),
        },
      };

    case "dice":
      return { type: QQ + "dice", data: { ...(d.result != null ? { result: str(d.result) } : {}) } };

    case "rps":
      return { type: QQ + "rps", data: { ...(d.result != null ? { result: str(d.result) } : {}) } };

    case "json":
      return { type: QQ + "light_app", data: { json_payload: str(d.data) } };

    case "markdown":
      return { type: QQ + "markdown", data: { content: str(d.content) } };

    case "forward":
      return { type: QQ + "node", data: { message_id: str(d.id) } };

    case "music":
      return { type: QQ + "music", data: { ...d } };

    case "shake":
      return { type: QQ + "shake", data: {} };

    default:
      return { type: QQ + seg.type, data: { ...d } };
  }
}

/** Convert an array of v11 segments to a v12 message array. */
function v11MessageToV12(segments) {
  const out = [];
  if (!Array.isArray(segments)) return out;
  for (const seg of segments) {
    const converted = v11SegmentToV12(seg);
    if (converted) out.push(converted);
  }
  return out;
}

// ---------------------------------------------------------------- v12 -> v11

/** Normalize a v12 `message` value (string | single segment | array) to an array. */
function normalizeV12Message(message) {
  if (message == null) return [];
  if (typeof message === "string") {
    return message ? [{ type: "text", data: { text: message } }] : [];
  }
  if (Array.isArray(message)) return message.filter(Boolean);
  if (typeof message === "object") return [message];
  throw new SegmentError(RTC.BAD_SEGMENT_DATA, "message 必须是字符串、消息段或消息段数组");
}

/** Pull a data object out of a segment, accepting both {type,data:{}} and flat {type,...}. */
function segmentData(seg) {
  if (seg.data && typeof seg.data === "object") return seg.data;
  const flat = {};
  for (const [k, v] of Object.entries(seg)) if (k !== "type") flat[k] = v;
  return flat;
}

function pick(d, keys) {
  for (const k of keys) {
    const v = d[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return "";
}

/**
 * Convert a single v12 segment to a v11 segment.
 * Throws SegmentError (retcode 10005/10006/10007) when the segment cannot be sent.
 */
function v12SegmentToV11(seg) {
  if (typeof seg === "string") return { type: "text", data: { text: seg } };
  if (!seg || typeof seg !== "object" || !seg.type) {
    throw new SegmentError(RTC.BAD_SEGMENT_DATA, "消息段必须是包含 type 字段的对象");
  }

  const d = segmentData(seg);
  const type = baseType(seg.type);

  switch (type) {
    case "text":
      return { type: "text", data: { text: str(d.text) } };

    case "mention": {
      const uid = str(pick(d, ["user_id", "qq", "id"]));
      if (!uid) throw new SegmentError(RTC.BAD_SEGMENT_DATA, "mention 缺少 user_id");
      const name = d[QQ + "name"] || d.name;
      return { type: "at", data: { qq: uid, ...(name ? { name: str(name) } : {}) } };
    }

    case "mention_all":
      return { type: "at", data: { qq: "all" } };

    case "reply": {
      const id = str(pick(d, ["message_id", "id"]));
      if (!id) throw new SegmentError(RTC.BAD_SEGMENT_DATA, "reply 缺少 message_id");
      return { type: "reply", data: { id } };
    }

    case "image":
    case "voice":
    case "audio":
    case "video": {
      const file = pick(d, [QQ + "url", "url", QQ + "file", "file", "file_id"]);
      if (!file) throw new SegmentError(RTC.BAD_SEGMENT_DATA, `${type} 缺少 file_id`);
      const v11Type = type === "voice" || type === "audio" ? "record" : type;
      return { type: v11Type, data: { file: str(file) } };
    }

    case "file": {
      const file = pick(d, [QQ + "url", "url", QQ + "file", "file", "file_id"]);
      if (!file) throw new SegmentError(RTC.BAD_SEGMENT_DATA, "file 缺少 file_id");
      const name = str(pick(d, [QQ + "file", "name"]));
      return { type: "file", data: { file: str(file), ...(name ? { name } : {}) } };
    }

    case "face":
      return { type: "face", data: { id: str(pick(d, ["id", "face_id"])) } };

    case "mface":
      return {
        type: "mface",
        data: {
          emoji_id: str(pick(d, ["id", "emoji_id"])),
          summary: str(pick(d, ["summary", "name"])),
          url: str(pick(d, [QQ + "url", "url"])),
          key: str(d.key),
        },
      };

    case "dice":
      return { type: "dice", data: { ...(d.result != null ? { result: str(d.result) } : {}) } };

    case "rps":
      return { type: "rps", data: { ...(d.result != null ? { result: str(d.result) } : {}) } };

    case "markdown":
      return { type: "markdown", data: { content: str(pick(d, ["content", "markdown"])) } };

    case "light_app":
    case "json": {
      const payload = d.json_payload !== undefined ? d.json_payload : d.data !== undefined ? d.data : d;
      const raw = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
      return { type: "json", data: { data: raw } };
    }

    case "music":
      return { type: "music", data: { ...d } };

    case "node":
    case "forward":
      throw new SegmentError(RTC.UNSUPPORTED_SEGMENT, "node 消息段暂不支持在 send_message 中发送");

    case "shake":
      return { type: "shake", data: {} };

    case "location":
      throw new SegmentError(RTC.UNSUPPORTED_SEGMENT, "location 消息段暂不支持发送");

    default:
      throw new SegmentError(RTC.UNSUPPORTED_SEGMENT, `不支持的消息段类型: ${seg.type}`);
  }
}

// v11 发送管线真正能构造出来的段类型；其余类型（mface / markdown / shake / forward ...）
// 在 oneBotToNt 里会被静默丢弃，因此在这里直接拒绝，避免「只发了文本却返回成功」。
const SENDABLE_V11_TYPES = new Set([
  "text", "at", "reply", "image", "video", "record", "file", "json", "dice", "rps", "music", "face",
]);

/** Convert a v12 message value to an array of v11 segments. */
function v12MessageToV11(message) {
  const segments = normalizeV12Message(message);
  const out = [];
  for (const seg of segments) {
    const converted = v12SegmentToV11(seg);
    if (!SENDABLE_V11_TYPES.has(converted.type)) {
      throw new SegmentError(RTC.UNSUPPORTED_SEGMENT, `不支持发送的消息段: ${seg?.type}`);
    }
    out.push(converted);
  }
  return out;
}

// ---------------------------------------------------------------- alt message

/** Human-readable one-line fallback for a v12 message (alt_message). */
function altMessage(segments) {
  const parts = [];
  for (const seg of Array.isArray(segments) ? segments : []) {
    const d = seg?.data && typeof seg.data === "object" ? seg.data : {};
    switch (baseType(seg?.type)) {
      case "text":
        parts.push(str(d.text));
        break;
      case "mention":
        parts.push("@" + str(pick(d, ["user_id", QQ + "name"])));
        break;
      case "mention_all":
        parts.push("@全体成员");
        break;
      case "reply":
        break;
      case "image":
        parts.push("[图片]");
        break;
      case "voice":
      case "audio":
        parts.push("[语音]");
        break;
      case "video":
        parts.push("[视频]");
        break;
      case "file":
        parts.push("[文件]");
        break;
      case "face":
      case "mface":
        parts.push("[表情]");
        break;
      case "dice":
        parts.push("[骰子]");
        break;
      case "rps":
        parts.push("[猜拳]");
        break;
      case "markdown":
        parts.push(str(d.content));
        break;
      case "light_app":
        parts.push("[卡片消息]");
        break;
      case "node":
        parts.push("[合并转发]");
        break;
      case "music":
        parts.push("[音乐分享]");
        break;
      case "shake":
        parts.push("[戳一戳]");
        break;
      default:
        break;
    }
  }
  return parts.join("");
}

module.exports = {
  SegmentError,
  RTC,
  v11SegmentToV12,
  v11MessageToV12,
  v12SegmentToV11,
  v12MessageToV11,
  normalizeV12Message,
  altMessage,
};
