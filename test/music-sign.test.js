"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");

const { parseConfig } = require("../src/index");
const {
  setMusicSignConfig,
  getMusicSignConfig,
  buildMusicSignPayload,
  parseMusicSignResponse,
  signMusicCard,
} = require("../src/music-sign");
const { oneBotToNt, segmentsToRawMessage } = require("../src/onebot/message");
const { encodeNtElementsToPb } = require("../src/protocol/message");
const { decodePb } = require("../src/protocol/pb");

const SAMPLE_SIGNED_ARK = {
  app: "com.tencent.structmsg",
  desc: "音乐",
  view: "music",
  ver: "0.0.0.1",
  prompt: "[分享]Sample Song",
  config: { type: "normal", forward: true, autosize: true, token: "signed-token-abc" },
  meta: {
    music: {
      title: "Sample Song",
      desc: "Sample Artist",
      jumpUrl: "https://music.example.com/song/123",
      musicUrl: "https://music.example.com/audio/123.mp3",
      preview: "https://music.example.com/cover/123.jpg",
      tag: "QQ音乐",
    },
  },
};

const SAMPLE_SIGNED_ARK_JSON = JSON.stringify(SAMPLE_SIGNED_ARK);

function resetMusicSignConfig() {
  setMusicSignConfig({ url: "", token: "", timeoutMs: 10000, fetchImpl: null });
}

test("parseConfig reads MUSIC_SIGN_URL and MUSIC_SIGN_TOKEN from env and CLI flags", () => {
  const defaults = parseConfig([], {});
  assert.equal(defaults.musicSignUrl, "");
  assert.equal(defaults.musicSignToken, "");

  const fromEnv = parseConfig([], {
    MUSIC_SIGN_URL: "https://music-sign.example.com/sign?ver=2",
    MUSIC_SIGN_TOKEN: "env-secret=123",
  });
  assert.equal(fromEnv.musicSignUrl, "https://music-sign.example.com/sign?ver=2");
  assert.equal(fromEnv.musicSignToken, "env-secret=123");

  const fromCli = parseConfig(
    [
      "node",
      "src/index.js",
      "--music-sign-url=http://127.0.0.1:8090/music?k=v=1",
      "--music-sign-token=cli-token==abc",
    ],
    {
      MUSIC_SIGN_URL: "https://ignored.example.com",
      MUSIC_SIGN_TOKEN: "ignored",
    }
  );
  assert.equal(fromCli.musicSignUrl, "http://127.0.0.1:8090/music?k=v=1");
  assert.equal(fromCli.musicSignToken, "cli-token==abc");
});

test("buildMusicSignPayload handles supported ID platforms and normalizes netease -> 163", () => {
  assert.deepEqual(buildMusicSignPayload({ type: "qq", id: 123456 }), {
    type: "qq",
    id: "123456",
  });
  assert.deepEqual(buildMusicSignPayload({ type: "163", id: " 28949129 " }), {
    type: "163",
    id: "28949129",
  });
  assert.deepEqual(buildMusicSignPayload({ type: "netease", id: "987654" }), {
    type: "163",
    id: "987654",
  });
  assert.deepEqual(buildMusicSignPayload({ type: "kugou", id: "kg001" }), {
    type: "kugou",
    id: "kg001",
  });
  assert.deepEqual(buildMusicSignPayload({ type: "migu", id: "mg002" }), {
    type: "migu",
    id: "mg002",
  });
  assert.deepEqual(buildMusicSignPayload({ type: "kuwo", id: 42 }), {
    type: "kuwo",
    id: "42",
  });
});

test("buildMusicSignPayload handles custom music with singer, content, and subtype", () => {
  assert.deepEqual(
    buildMusicSignPayload({
      type: "custom",
      url: "https://example.com/song",
      audio: "https://example.com/song.mp3",
      title: "My Track",
      image: "https://example.com/cover.jpg",
      content: "Artist via content",
      subtype: "163",
    }),
    {
      type: "custom",
      url: "https://example.com/song",
      audio: "https://example.com/song.mp3",
      title: "My Track",
      image: "https://example.com/cover.jpg",
      singer: "Artist via content",
      content: "Artist via content",
      subtype: "163",
    }
  );

  assert.deepEqual(
    buildMusicSignPayload({
      type: "custom",
      url: "https://example.com/song2",
      title: "Track Two",
      singer: "Explicit Singer",
    }),
    {
      type: "custom",
      url: "https://example.com/song2",
      audio: "",
      title: "Track Two",
      image: "",
      singer: "Explicit Singer",
    }
  );
});

test("buildMusicSignPayload rejects invalid types and missing required fields", () => {
  assert.throws(() => buildMusicSignPayload({}), /Unsupported music card type: \(empty\)/);
  assert.throws(() => buildMusicSignPayload({ type: "spotify", id: "1" }), /Unsupported music card type: spotify/);
  assert.throws(() => buildMusicSignPayload({ type: "qq" }), /requires a non-empty "id"/);
  assert.throws(() => buildMusicSignPayload({ type: "163", id: "   " }), /requires a non-empty "id"/);
  assert.throws(() => buildMusicSignPayload({ type: "qq", id: Number.NaN }), /requires a non-empty "id"/);
  assert.throws(() => buildMusicSignPayload({ type: "custom", title: "No URL" }), /requires a non-empty "url"/);
  assert.throws(
    () => buildMusicSignPayload({ type: "custom", url: "https://example.com" }),
    /requires a non-empty "title"/
  );
});

test("parseMusicSignResponse accepts direct Ark JSON and wrapped envelopes", () => {
  assert.equal(parseMusicSignResponse(SAMPLE_SIGNED_ARK_JSON), SAMPLE_SIGNED_ARK_JSON);

  assert.equal(
    parseMusicSignResponse(JSON.stringify({ code: 0, data: SAMPLE_SIGNED_ARK_JSON })),
    SAMPLE_SIGNED_ARK_JSON
  );

  assert.equal(
    parseMusicSignResponse(JSON.stringify({ data: SAMPLE_SIGNED_ARK })),
    SAMPLE_SIGNED_ARK_JSON
  );

  assert.equal(
    parseMusicSignResponse(JSON.stringify({ ark: SAMPLE_SIGNED_ARK_JSON })),
    SAMPLE_SIGNED_ARK_JSON
  );

  assert.equal(
    parseMusicSignResponse(JSON.stringify({ ark: SAMPLE_SIGNED_ARK })),
    SAMPLE_SIGNED_ARK_JSON
  );
});

test("parseMusicSignResponse rejects empty, non-JSON, error codes, and malformed Ark objects", () => {
  assert.throws(() => parseMusicSignResponse(""), /Music sign server returned empty response/);
  assert.throws(() => parseMusicSignResponse("   \n\t "), /Music sign server returned empty response/);
  assert.throws(() => parseMusicSignResponse("<html>oops</html>"), /non-JSON response/);
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify({ code: 500, msg: "sign failed" })),
    /Music sign server error 500: sign failed/
  );
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify({ code: -1, message: "bad id" })),
    /Music sign server error -1: bad id/
  );
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify({ app: "com.tencent.structmsg" })),
    /Music sign server returned invalid Ark JSON/
  );
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify({ meta: { music: {} } })),
    /Music sign server returned invalid Ark JSON/
  );
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify({ code: 0, data: "not-json" })),
    /Music sign server returned invalid Ark JSON/
  );
  assert.throws(
    () => parseMusicSignResponse(JSON.stringify([1, 2, 3])),
    /Music sign server returned invalid Ark JSON/
  );
});

test("signMusicCard validates URL configuration and protocol", async () => {
  resetMusicSignConfig();

  await assert.rejects(
    () => signMusicCard({ type: "qq", id: "123" }),
    /Music card signing requires MUSIC_SIGN_URL \(--music-sign-url\) to be configured/
  );

  await assert.rejects(
    () => signMusicCard({ type: "qq", id: "123" }, { url: "not-a-valid-url" }),
    /Invalid MUSIC_SIGN_URL/
  );

  await assert.rejects(
    () => signMusicCard({ type: "qq", id: "123" }, { url: "ftp://example.com/sign" }),
    /Invalid MUSIC_SIGN_URL/
  );
});

test("signMusicCard sends POST JSON with headers, bearer token, and handles responses", async (t) => {
  t.after(() => resetMusicSignConfig());

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => SAMPLE_SIGNED_ARK_JSON,
    };
  };

  setMusicSignConfig({
    url: "https://sign.example.com/music",
    token: "secret-token",
    timeoutMs: 5000,
    fetchImpl: mockFetch,
  });

  const cfg = getMusicSignConfig();
  assert.equal(cfg.url, "https://sign.example.com/music");
  assert.equal(cfg.token, "secret-token");
  assert.equal(cfg.timeoutMs, 5000);

  const result = await signMusicCard({ type: "netease", id: 28949129 });
  assert.equal(result, SAMPLE_SIGNED_ARK_JSON);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://sign.example.com/music");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(JSON.parse(calls[0].init.body), { type: "163", id: "28949129" });
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  // Without token override
  await signMusicCard({ type: "qq", id: "999" }, { token: "" });
  assert.equal(calls[1].init.headers.Authorization, undefined);
});

test("signMusicCard throws clear errors on HTTP 500, HTTP 200 empty body, and oversized responses", async () => {
  await assert.rejects(
    () =>
      signMusicCard(
        { type: "qq", id: "1" },
        {
          url: "http://127.0.0.1:8080/sign",
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            text: async () => "internal failure",
          }),
        }
      ),
    /Music sign server HTTP 500: internal failure/
  );

  await assert.rejects(
    () =>
      signMusicCard(
        { type: "qq", id: "1" },
        {
          url: "http://127.0.0.1:8080/sign",
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            text: async () => "",
          }),
        }
      ),
    /Music sign server returned empty response/
  );

  await assert.rejects(
    () =>
      signMusicCard(
        { type: "qq", id: "1" },
        {
          url: "http://127.0.0.1:8080/sign",
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            text: async () => "a".repeat(262145),
          }),
        }
      ),
    /exceeds 262144 bytes/
  );
});

test("oneBotToNt converts music (qq, 163, custom) and json (string/object) segments and formats raw_message", async () => {
  const receivedPayloads = [];
  const musicSign = {
    url: "http://127.0.0.1:9999/sign",
    fetchImpl: async (_url, init) => {
      receivedPayloads.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: SAMPLE_SIGNED_ARK_JSON }),
      };
    },
  };

  const qqEls = await oneBotToNt([{ type: "music", data: { type: "qq", id: "1001" } }], null, { musicSign });
  assert.equal(qqEls.length, 1);
  assert.equal(qqEls[0].elementType, 10);
  assert.equal(qqEls[0].arkElement.bytesData, SAMPLE_SIGNED_ARK_JSON);

  const neEls = await oneBotToNt([{ type: "music", data: { type: "163", id: "2002" } }], null, { musicSign });
  assert.equal(neEls.length, 1);
  assert.equal(neEls[0].arkElement.bytesData, SAMPLE_SIGNED_ARK_JSON);

  const customEls = await oneBotToNt(
    [
      {
        type: "music",
        data: {
          type: "custom",
          url: "https://example.com/custom",
          audio: "https://example.com/custom.mp3",
          title: "Custom Title",
          content: "Custom Singer",
        },
      },
    ],
    null,
    { musicSign }
  );
  assert.equal(customEls.length, 1);
  assert.equal(customEls[0].arkElement.bytesData, SAMPLE_SIGNED_ARK_JSON);

  assert.deepEqual(receivedPayloads, [
    { type: "qq", id: "1001" },
    { type: "163", id: "2002" },
    {
      type: "custom",
      url: "https://example.com/custom",
      audio: "https://example.com/custom.mp3",
      title: "Custom Title",
      image: "",
      singer: "Custom Singer",
      content: "Custom Singer",
    },
  ]);

  // json segment: string data, object data, missing data
  const jsonStr = JSON.stringify({ app: "com.example.card", meta: {} });
  const jsonEls = await oneBotToNt([
    { type: "json", data: { data: jsonStr } },
    { type: "json", data: { data: { app: "com.example.obj", meta: { k: 1 } } } },
    { type: "json", data: {} },
  ]);
  assert.equal(jsonEls.length, 3);
  assert.equal(jsonEls[0].arkElement.bytesData, jsonStr);
  assert.equal(jsonEls[1].arkElement.bytesData, JSON.stringify({ app: "com.example.obj", meta: { k: 1 } }));
  assert.equal(jsonEls[2].arkElement.bytesData, "{}");

  // segmentsToRawMessage
  assert.equal(segmentsToRawMessage([{ type: "music", data: { type: "qq", id: "1001" } }]), "[音乐]");
});

test("encodeNtElementsToPb encodes arkElement (string and object bytesData) into protobuf field 51 -> 1 with 0x01 + zlib", () => {
  const pbElems = encodeNtElementsToPb([
    { elementType: 10, arkElement: { bytesData: SAMPLE_SIGNED_ARK_JSON } },
    { elementType: 10, arkElement: { bytesData: SAMPLE_SIGNED_ARK } },
    { elementType: 10, arkElement: { bytesData: "" } },
  ]);

  assert.equal(pbElems.length, 2);

  for (const elemBuf of pbElems) {
    const elem = decodePb(elemBuf);
    const lightApp = elem.message(51);
    assert.ok(lightApp, "expected protobuf field 51 (LightAppElem)");
    const raw = lightApp.bytes(1);
    assert.ok(raw.length > 1);
    assert.equal(raw[0], 0x01);
    const inflated = zlib.inflateSync(raw.subarray(1)).toString("utf8");
    assert.equal(inflated, SAMPLE_SIGNED_ARK_JSON);
  }
});
