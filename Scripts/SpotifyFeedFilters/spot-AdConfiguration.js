// Ad configuration flags adapted from devchristian1337's spot-proto-ev3.js (MIT, see LICENSE).
// Filter settings for visible ads. Keep all unrelated protobuf fields byte-for-byte.
const AD_SCOPES = new Set([
  "ios-ad-on-app-open",
  "ios-feature-adonappopen",
  "marquee",
  "ios-feature-marquee",
  "leavebehindadsbase",
  "ios-feature-leavebehindadsbase",
  "ios-adsembedded-embeddedctaelements-impl",
  "ios-adsplatform-elementimpl",
  "ios-system-adssponsoredcontext",
]);
const REMOVE_FIELD = Symbol("remove ad assignment");
const EMPTY_BYTES = new Uint8Array(0);

const AD_FLAGS = new Set([
  "is_ad_on_app_open_enabled",
  "ad_on_app_open_enabled",
  "adonappopen_enabled",
  "enable_sponsored_content",
  "enable_sponsored_playlists",
  "enable_sponsored_sessions",
  "enable_leave_behind_ads_card_element",
]);

const SCOPED_AD_FLAGS = new Map([
  ["core-context-track-exts", new Set(["enable_podcast_sponsored_content"])],
  ["ios-nowplaying-scroll-impl", new Set([
    "unified_leavebehind_npv_scroll_music_enabled",
    "unified_leavebehind_npv_scroll_podcast_enabled",
  ])],
  ["ios-feature-embeddedplaylist", new Set(["use_unified_leavebehind_fetch"])],
  ["ios-feature-adsnowplayingui", new Set(["embedded_npv_video_show_with_canvas"])],
  ["ios-feature-adssponsoredcontext", new Set(["sponsored_playlist_v2_enabled"])],
  ["ios-feature-adssponsoredcontextnpbattachment", new Set(["sponsored_npb_slot_fetch_enabled"])],
]);

const CONFIGURATION_PATHS = [
  [/^\/bootstrap\/v1\/bootstrap\/?(?:[?#]|$)/, [2, 1, 1, 1, 1, 1]],
  [/^\/user-customization-service\/v1\/customize\/?(?:[?#]|$)/, [1, 1, 1]],
  [/^\/remote-config-resolver\/v\d+\/configuration\/?(?:[?#]|$)/, []],
];

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value, pos };
    shift += 7;
  }
}

function writeVarint(value) {
  const out = [];
  while (value >= 0x80) {
    out.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  out.push(value);
  return out;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// Parses one protobuf message into its fields (raw bytes of each field are kept).
function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const key = readVarint(buf, pos);
    const no = Math.floor(key.value / 8);
    const wire = key.value % 8;
    pos = key.pos;
    let payloadStart = -1;
    let payloadEnd = -1;
    if (wire === 0) pos = readVarint(buf, pos).pos;
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const len = readVarint(buf, pos);
      payloadStart = len.pos;
      payloadEnd = len.pos + len.value;
      pos = payloadEnd;
    } else throw new Error("unsupported wire type " + wire);
    if (pos > buf.length) throw new Error("truncated field");
    fields.push({ no, wire, raw: buf.subarray(start, pos), payloadStart, payloadEnd });
  }
  return fields;
}

function wrap(no, payload) {
  return concat([Uint8Array.from(writeVarint(no * 8 + 2)), Uint8Array.from(writeVarint(payload.length)), payload]);
}

function patchMessage(body, fieldNumber, patchPayload) {
  let changed = false;
  const parts = parseFields(body).map((field) => {
    if (field.no !== fieldNumber || field.wire !== 2) return field.raw;
    const result = patchPayload(body.subarray(field.payloadStart, field.payloadEnd));
    if (result === null) return field.raw;
    changed = true;
    return result === REMOVE_FIELD ? EMPTY_BYTES : wrap(field.no, result);
  });
  return changed ? concat(parts) : null;
}

function bytesToAscii(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

function patchAssignment(body) {
  const key = parseFields(body).find((field) => field.no === 1 && field.wire === 2);
  if (!key) return null;
  const keyBody = body.subarray(key.payloadStart, key.payloadEnd);
  const keyFields = parseFields(keyBody);
  const scope = readKeyPart(keyBody, keyFields, 1);
  if (AD_SCOPES.has(scope)) return REMOVE_FIELD;
  const name = readKeyPart(keyBody, keyFields, 2);
  if (!AD_FLAGS.has(name) && !SCOPED_AD_FLAGS.get(scope)?.has(name)) return null;

  return patchMessage(body, 3, (booleanBody) => {
    let changed = false;
    const parts = parseFields(booleanBody).map((field) => {
      if (field.no !== 1 || field.wire !== 0) return field.raw;
      const keyEnd = readVarint(field.raw, 0).pos;
      if (readVarint(field.raw, keyEnd).value === 0) return field.raw;
      changed = true;
      return Uint8Array.of(0x08, 0);
    });
    return changed ? concat(parts) : null;
  });
}

function readKeyPart(body, fields, number) {
  const field = fields.find((item) => item.no === number && item.wire === 2);
  return field ? bytesToAscii(body.subarray(field.payloadStart, field.payloadEnd)) : "";
}

function patchConfiguration(body) {
  return patchMessage(body, 3, patchAssignment);
}

function patchAtPath(body, path, index = 0) {
  if (index === path.length) return patchConfiguration(body);
  return patchMessage(body, path[index], (payload) => patchAtPath(payload, path, index + 1));
}

function main() {
  const status = Number($response.statusCode ?? $response.status);
  const path = String($request.url || "").replace(/^https:\/\/[^/]+/, "");
  const route = CONFIGURATION_PATHS.find(([pattern]) => pattern.test(path));
  const body = $response.bodyBytes ?? $response.body;
  if (status !== 200 || !route || !(body instanceof ArrayBuffer)) return $done({});

  const bytes = new Uint8Array(body);
  let result = patchAtPath(bytes, route[1]);
  if (result === null && route[1].length === 0) {
    const fields = parseFields(bytes);
    if (fields.length === 1 && fields[0].no === 1 && fields[0].wire === 2) {
      result = patchAtPath(bytes, [1]);
    }
  }
  if (result === null) {
    console.log("Spotify ad configuration: no matching ad settings");
    return $done({});
  }
  console.log("Spotify ad configuration: filtered ad settings");
  return $done({ bodyBytes: result.buffer });
}

try {
  main();
} catch (error) {
  console.log(`Spotify ad configuration: response left unchanged (${error})`);
  $done({});
}
