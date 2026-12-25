// 유튜브가 주는 것과 같은 모양의 작은 파일들을 짓고, 완성본을 재생기처럼 읽는다.
//
// 장(프레임)과 소리 꾸러미마다 몇 번째인지를 내용에 적어 둔다. 그래서 완성본에서 "어느 장이 언제
// 나오는가"를 코덱 없이 그대로 확인할 수 있다.
import { concat, listBoxes, makeBox } from "../src/mp4mux.js";

/** 숫자를 큰 자리부터 담는다. */
export function big(value, width) {
  const out = [];
  for (let left = value, i = 0; i < width; i += 1, left = Math.floor(left / 256)) out.unshift(left % 256);
  return out;
}
const u32 = (...values) => new Uint8Array(values.flatMap((value) => big(value, 4)));
const text = (value) => new TextEncoder().encode(value);
const float = (value) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setFloat32(0, value);
  return out;
};

// ── WebM ────────────────────────────────────────────────────────────

const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const idBytes = (id) => big(id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1);

/** 상자 하나. 크기는 늘 4바이트로 적는다. */
export const ebml = (id, ...parts) => {
  const body = concat(parts.map((part) => new Uint8Array(part)));
  return concat([new Uint8Array([...idBytes(id), ...big(0x10000000 + body.length, 4)]), body]);
};
/** 크기를 모르는 상자의 머리. */
export const openEbml = (id) => new Uint8Array([...idBytes(id), ...UNKNOWN]);
export const block = (shift, flags, payload) => [0x81, ...big(shift & 0xffff, 2), flags, ...payload];

/** VP9 장의 내용: 앞머리 1바이트, 약속된 3바이트, 색 깊이 자리, 그리고 몇 번째 장인지. */
export const picture = (n, { profile = 0, sync = false, depth = 8 } = {}) => [
  0x82 | ((profile & 1) << 5) | ((profile & 2) << 3) | (sync ? 0 : 0x04),
  0x49, 0x83, 0x42, depth === 12 ? 0x80 : 0, ...big(n, 4), ...new Array(n % 7).fill(n % 251),
];

/** 소리 꾸러미의 내용. */
const packet = (n) => [0xfc, 0, 0, 0, 0, ...big(n, 4), ...new Array(n % 5).fill(n % 249)];

export const OPUS_HEAD = (channels = 2, tail = []) => [
  ...text("OpusHead"), 1, channels, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, tail.length ? 1 : 0, ...tail,
];

/** 트랙 설명. */
export function webmTrack({ kind, frameNs, setup, colour = [1, 1, 1, 1], light = [], sphere = [], extra = [], width, height, codec }) {
  const [matrix, range, transfer, primaries] = colour;
  return ebml(0x1654ae6b, ebml(0xae,
    ebml(0xd7, [1]),
    ...(frameNs ? [ebml(0x23e383, big(frameNs, 4))] : []),
    ebml(0x86, text(codec ?? (kind === "opus" ? "A_OPUS" : "V_VP9"))),
    ...(setup ? [ebml(0x63a2, setup)] : []),
    ...(kind === "opus" ? [ebml(0xe1, ebml(0x9f, [2]))] : [ebml(0xe0, ebml(0xb0, big(width, 2)), ebml(0xba, big(height, 2)),
      ebml(0x55b0, ebml(0x55b1, [matrix]), ebml(0x55b9, [range]), ebml(0x55ba, [transfer]), ebml(0x55bb, [primaries]), ...light),
      ...sphere)]),
    ...extra));
}

/**
 * 일반 영상 WebM 파일 하나. 유튜브처럼 `앞머리, 색인, 장 묶음들` 차례이고 시각은 두 번 반올림돼 있다
 * (묶음의 시각과 그 안의 차이를 따로 반올림한다).
 *
 * @param per 묶음 하나에 담을 장 수
 * @returns {{bytes: Uint8Array, format: object}} `format` 은 player 응답에 실리는 모양이다
 */
export function webmFile({
  kind = "vp9", fps = 30, count = 300, per = 150, codec, profile = 0, depth = 8, width = 640, height = 360,
  exact = (n) => (n * 1000) / fps, frameNs = Math.floor(1e9 / fps), setup, discard = 0, format = {}, ...track
}) {
  const opus = kind === "opus";
  const at = opus ? (n) => n * 20 : exact;
  const body = opus ? packet : (n, sync) => picture(n, { profile, sync, depth });
  const clusters = [];
  for (let first = 0; first < count; first += per) {
    const base = Math.round(at(first));
    const blocks = [];
    for (let n = first; n < Math.min(count, first + per); n += 1) {
      const shift = Math.round(at(n) - base);
      if (discard && n === count - 1) {
        blocks.push(ebml(0xa0, ebml(0xa1, block(shift, 0, body(n, false))), ebml(0x75a2, big(discard, 4))));
      } else blocks.push(ebml(0xa3, block(shift, opus || n === first ? 0x80 : 0, body(n, n === first))));
    }
    clusters.push({ time: base, bytes: ebml(0x1f43b675, ebml(0xe7, big(base, 4)), ...blocks) });
  }
  const length = opus ? count * 20 - discard / 1e6 : at(count);
  const front = concat([
    ebml(0x1549a966, ebml(0x2ad7b1, big(1000000, 3)), ebml(0x4489, float(length))),
    webmTrack({ kind, frameNs: opus ? 0 : frameNs, setup: setup ?? (opus ? OPUS_HEAD() : undefined), width, height, ...track }),
  ]);
  // 색인에 묶음의 자리를 적으려면 색인의 크기부터 알아야 한다. 자리의 폭은 늘 같다.
  const cuesFor = (places) => ebml(0x1c53bb6b, ...clusters.map(({ time }, i) => ebml(0xbb,
    ebml(0xb3, big(time, 4)), ebml(0xb7, ebml(0xf7, [1]), ebml(0xf1, big(places[i], 4))))));
  const cueSize = cuesFor(clusters.map(() => 0)).length;
  let place = front.length + cueSize;
  const cues = cuesFor(clusters.map(({ bytes }) => (place += bytes.length) - bytes.length));
  const start = ebml(0x1a45dfa3, ebml(0x4282, text("webm")));
  const segment = ebml(0x18538067, front, cues, ...clusters.map(({ bytes }) => bytes));
  const bytes = concat([start, segment]);
  const cueAt = start.length + 8 + front.length;
  return withFormat(bytes, cueAt, cueAt + cueSize, {
    mimeType: opus ? 'audio/webm; codecs="opus"' : `video/webm; codecs="${codec ?? (profile ? "vp9.2" : "vp9")}"`,
    ...(opus ? { audioChannels: 2 } : { width, height, fps: Math.round(fps), qualityLabel: `${height}p${profile ? " HDR" : ""}` }),
    ...format,
  });
}

// ── mp4 ─────────────────────────────────────────────────────────────

/** 유튜브 H.264 처럼 B프레임이 겹겹이 낀 디코딩 순서(화면에 나올 차례로 적는다): 0 4 2 1 3 8 6 5 7 … */
const pyramid = (count) => {
  const order = [0];
  for (let base = 0; order.length < count; base += 4) order.push(base + 4, base + 2, base + 1, base + 3);
  return order;
};

/**
 * 색인(sidx)이 있는 mp4 파일 하나.
 *
 * @param per 조각 하나에 담을 샘플 수. B프레임이 있으면 4의 배수 + 1 이어야 한다.
 * @param length 샘플 하나의 길이(눈금)
 * @param skip 앞에서 건너뛰라고 적힌 만큼(눈금). AAC 가 1024 다.
 */
export function mp4File({
  kind = "vide", scale = 15360, length = 512, count = 610, per = 61, reorder = false, skip = 0,
  codec = kind === "vide" ? "avc1.64001f" : "mp4a.40.2", height = 360, format = {},
}) {
  const init = mp4Init({ kind, scale, skip });
  const fragments = [];
  for (let first = 0; first < count; first += per) {
    const size = Math.min(per, count - first);
    const order = reorder ? pyramid(size) : Array.from({ length: size }, (_, i) => i);
    const samples = order.map((show, i) => ({
      number: first + show, length, sync: kind !== "vide" || i === 0, cto: reorder ? (show + 2 - i) * length : 0,
    }));
    fragments.push({ bytes: mp4Fragment(samples, first * length), length: size * length });
  }
  const sidx = makeBox("sidx", u32(0, 1, scale, 0, 0, fragments.length),
    ...fragments.map((part) => u32(part.bytes.length, part.length, 0x90000000)));
  const bytes = concat([init, sidx, ...fragments.map((part) => part.bytes)]);
  return withFormat(bytes, init.length, init.length + sidx.length, {
    mimeType: `${kind === "vide" ? "video" : "audio"}/mp4; codecs="${codec}"`,
    ...(kind === "vide"
      ? { width: (height * 16) / 9, height, fps: Math.round(scale / length), qualityLabel: `${height}p` }
      : { audioChannels: 2 }),
    ...format,
  });
}

function mp4Init({ kind, scale, skip }) {
  const edts = skip ? [makeBox("edts", makeBox("elst", u32(0, 1, 0, skip, 0x10000)))] : [];
  const stbl = makeBox("stbl", makeBox("stsd", u32(0, 1), makeBox("mock", new Uint8Array(8))));
  return concat([
    makeBox("ftyp", text("isom"), u32(0x200)),
    makeBox("moov",
      makeBox("mvhd", u32(0, 0, 0, 1000, 0, 0x10000), new Uint8Array(76), u32(2)),
      makeBox("trak", makeBox("tkhd", u32(3, 0, 0, 1, 0, 0), new Uint8Array(60)), ...edts,
        makeBox("mdia", makeBox("mdhd", u32(0, 0, 0, scale, 0, 0)),
          makeBox("hdlr", u32(0, 0), text(kind), new Uint8Array(13)),
          makeBox("minf", makeBox("dinf"), stbl)))),
  ]);
}

function mp4Fragment(samples, base) {
  const bodies = samples.map(({ number }) => new Uint8Array(packet(number)));
  const moof = (at) => makeBox("moof", makeBox("traf",
    makeBox("tfhd", u32(0x020000, 1)), makeBox("tfdt", u32(0, base)),
    makeBox("trun", u32(0xf01, samples.length, at, ...samples.flatMap((sample, i) =>
      [sample.length, bodies[i].length, sample.sync ? 0 : 0x10000, sample.cto])))));
  return concat([moof(moof(0).length + 8), makeBox("mdat", ...bodies)]);
}

let made = 0;
/** 파일과, 그 파일을 가리키는 player 응답의 포맷 하나. `indexAt`~`indexEnd` 가 색인 자리다. */
function withFormat(bytes, indexAt, indexEnd, rest) {
  made += 1;
  const format = {
    itag: 1000 + made, bitrate: 1000 * made, lastModified: String(1700000000000000 + made),
    initRange: { start: "0", end: String(indexAt - 1) },
    indexRange: { start: String(indexAt), end: String(indexEnd - 1) },
    contentLength: String(bytes.length),
    ...rest,
  };
  return { bytes, format };
}

/** player 응답. `sabrUrl` 을 주면 그 주소로 조각을 내어준다고 적는다(설정은 `CONFIG` 다). */
export const answer = (adaptiveFormats, sabrUrl) => ({
  playabilityStatus: { status: "OK" },
  streamingData: { adaptiveFormats, serverAbrStreamingUrl: sabrUrl },
  playerConfig: { mediaCommonConfig: { mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: CONFIG } } },
  videoDetails: { title: "제목", lengthSeconds: "20" },
});
export const CONFIG = "AQID";

// ── 완성본 읽기 ─────────────────────────────────────────────────────

/**
 * 완성본을 재생기처럼 읽는다. 트랙마다:
 *   samples  디코딩 순서의 샘플 `{number, dts, cts, sync}`(눈금)
 *   edits    편집 목록 `{mediaTime(트랙 눈금), seconds}`
 *   shown    화면(귀)에 나오는 차례대로 `{number, at, lasts}`. 완성본의 시각과 나와 있는 동안(초)이다
 *   seconds  tkhd 에 적힌 길이
 */
export function readTracks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const inside = (box, ...path) => path.reduce(
    (outer, type) => outer && listBoxes(bytes, outer.start + 8, outer.end).find((one) => one.type === type), box);
  const rows = (box, width) => (box
    ? Array.from({ length: view.getUint32(box.start + 12) }, (_, i) => box.start + 16 + i * width) : []);
  const expand = (box, read) => rows(box, 8).flatMap((at) => new Array(view.getUint32(at)).fill(read(at + 4)));

  const moov = listBoxes(bytes).find((box) => box.type === "moov");
  const movieScale = view.getUint32(inside(moov, "mvhd").start + 20);
  return listBoxes(bytes, moov.start + 8, moov.end).filter((box) => box.type === "trak").map((trak) => {
    const stbl = inside(trak, "mdia", "minf", "stbl");
    const scale = view.getUint32(inside(trak, "mdia", "mdhd").start + 20);
    const lengths = expand(inside(stbl, "stts"), (at) => view.getUint32(at));
    const shifts = expand(inside(stbl, "ctts"), (at) => view.getInt32(at));
    const syncs = inside(stbl, "stss") && new Set(rows(inside(stbl, "stss"), 4).map((at) => view.getUint32(at) - 1));
    const stsz = inside(stbl, "stsz").start;
    const sizeOf = (i) => view.getUint32(stsz + 12) || view.getUint32(stsz + 20 + i * 4);
    const wide = inside(stbl, "co64");
    const chunks = wide
      ? rows(wide, 8).map((at) => Number(view.getBigUint64(at)))
      : rows(inside(stbl, "stco"), 4).map((at) => view.getUint32(at));
    const runs = rows(inside(stbl, "stsc"), 12).map((at) => ({ from: view.getUint32(at) - 1, count: view.getUint32(at + 4) }));

    const samples = [];
    let dts = 0;
    chunks.forEach((offset, chunk) => {
      let at = offset;
      for (let left = runs.findLast((run) => run.from <= chunk).count; left > 0; left -= 1) {
        const i = samples.length;
        samples.push({
          number: sizeOf(i) < 9 ? null : view.getUint32(at + 5),
          dts, cts: dts + (shifts[i] ?? 0), length: lengths[i], sync: !syncs || syncs.has(i),
        });
        at += sizeOf(i);
        dts += lengths[i];
      }
    });
    const edits = rows(inside(trak, "edts", "elst"), 12).map((at) => (
      { mediaTime: view.getInt32(at + 4), seconds: view.getUint32(at) / movieScale }
    ));
    const inOrder = samples.toSorted((a, b) => a.cts - b.cts);
    const shown = [];
    let from = 0;
    for (const { mediaTime, seconds } of edits) {
      const close = mediaTime + seconds * scale;
      inOrder.forEach((sample, i) => {
        // 소리는 자기 길이만큼, 화면은 다음 장이 나올 때까지 이어진다.
        const until = Math.min(close, inOrder[i + 1]?.cts ?? sample.cts + sample.length);
        const since = Math.max(mediaTime, sample.cts);
        if (until - since < 1e-6) return;
        shown.push({ number: sample.number, at: from + (since - mediaTime) / scale, lasts: (until - since) / scale });
      });
      from += seconds;
    }
    return {
      kind: String.fromCharCode(...bytes.subarray(inside(trak, "mdia", "hdlr").start + 16, inside(trak, "mdia", "hdlr").start + 20)),
      scale, samples, edits, shown,
      seconds: view.getUint32(inside(trak, "tkhd").start + 28) / movieScale,
    };
  });
}

// ── SABR 서버 ───────────────────────────────────────────────────────

/** protobuf 를 `{번호: [값, …]}` 으로 읽는다. */
function readMessage(bytes) {
  const out = {};
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let unit = 1; ; unit *= 128) {
      const byte = bytes[at];
      at += 1;
      value += (byte & 0x7f) * unit;
      if (!(byte & 0x80)) return value;
    }
  };
  while (at < bytes.length) {
    const key = varint();
    const length = varint();
    if (key % 8 === 2) at += length;
    (out[Math.floor(key / 8)] ??= []).push(key % 8 === 2 ? bytes.slice(at - length, at) : length);
  }
  return out;
}

const varint = (value) => (value < 128 ? [value] : [(value % 128) | 0x80, ...varint(Math.floor(value / 128))]);
export const numberField = (field, value) => [...varint(field * 8), ...varint(value)];
export const bytesField = (field, value) => {
  const body = typeof value === "string" ? text(value) : value;
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
};
/** 유튜브 고유의 길이 표기. 흔한 varint 와 다르다. */
const umpLength = (n) => (n < 128 ? [n] : n < 16384 ? [0x80 | (n & 63), n >> 6]
  : n < 2097152 ? [0xc0 | (n & 31), (n >> 5) & 255, n >> 13] : [0xf0, n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24]);
export const umpPart = (type, body) => new Uint8Array([...umpLength(type), ...umpLength(body.length), ...body]);

/**
 * SABR 로 파일들을 내어주는 가짜 서버. 진짜처럼 답마다 앞머리를 다시 주고, 재생 위치를 담은 조각부터
 * 한 번에 `ahead` 초어치를 주며, 여러 트랙의 덩어리를 잘게 섞어 보낸다.
 *
 * @param files `{bytes, format, index}` 들. `index` 는 `readIndex` 의 결과다
 * @param twist `(몇 번째 요청, 요청) => 답(바이트) | null`. 특별한 답을 주고 싶을 때 쓴다
 */
export function sabrServer(files, { ahead = 4, twist } = {}) {
  const asked = [];
  const post = async (url, body) => {
    const message = readMessage(body);
    const wanted = [...(message[16] ?? []), ...(message[17] ?? [])].map((bytes) => {
      const { 1: [itag], 2: [lastModified], 3: tags } = readMessage(bytes);
      return { itag, lastModified, xtags: tags && new TextDecoder().decode(tags[0]) };
    });
    const state = readMessage(message[1][0]);
    const context = readMessage(message[19][0]);
    const query = {
      url: new URL(url), time: state[28][0] / 1000, wanted, audioOnly: state[40]?.[0] === 1, config: message[5][0],
      poToken: context[2]?.[0], contexts: (context[5] ?? []).map(readMessage),
    };
    asked.push(query);
    const special = twist?.(asked.length - 1, query);
    if (special) return special;
    const streams = [];
    for (const want of wanted) {
      const file = files.find(({ format }) =>
        format.itag === want.itag && Number(format.lastModified) === want.lastModified && format.xtags === want.xtags);
      if (!file) continue;
      const send = (start, end) => streams.push({ file, start, bytes: file.bytes.subarray(start, end + 1) });
      send(0, Number(file.format.indexRange.end));
      for (const segment of file.index.segments) {
        if (segment.time + segment.duration > query.time && segment.time < query.time + ahead) send(segment.start, segment.end);
      }
    }
    return concat(sabrAnswer(streams));
  };
  return { asked, post };
}

/** 덩어리들을 한 토막씩 번갈아 담은 답. */
export function sabrAnswer(streams, piece = 700) {
  const parts = streams.map(({ file: { format }, start, bytes }, id) => umpPart(20, [
    ...numberField(1, id), ...numberField(3, format.itag), ...numberField(4, Number(format.lastModified)),
    ...(start ? numberField(6, start) : []), ...numberField(14, bytes.length),
  ]));
  for (let at = 0; streams.some(({ bytes }) => at < bytes.length); at += piece) {
    streams.forEach(({ bytes }, id) => {
      if (at < bytes.length) parts.push(umpPart(21, [id, ...bytes.subarray(at, at + piece)]));
    });
  }
  streams.forEach((_, id) => parts.push(umpPart(22, [id])));
  return parts;
}
