// WebM(VP9) 조각을 mp4 조각으로 옮겨 담는다. 다시 인코딩하지 않는다 — 포장만 바꾼다.
//
// 왜 필요한가: 유튜브 라이브는 1440p 이상을 **VP9 로만** 주고, VP9 는 WebM 에 담겨 온다
// (mp4 로 오는 H.264 는 1080p 가 끝이다). 자르고 합치는 쪽(download.js·mp4file.js)은 mp4 조각만
// 알아서, 전에는 WebM 을 통째로 뺐고 QHD·4K 방송이 1080p 까지로 보였다.
//
// 받은 자리에서 mp4 조각으로 바꿔 두면 이어받기·자르기·합치기가 손댈 것 없이 그대로 통한다.
//
// 시각: WebM 은 시각을 1/1000초로 반올림해 적는다(60fps 가 0, 17, 33, 50 …). 같은 번호의 mp4 조각과
// 견주면 장은 똑같고 시각만 ±0.33ms 다르다(실측 7조각, 794장). 그대로 옮기면 장 간격이 16·17ms 로
// 들쭉날쭉한 파일이 되므로, 장이 정확한 간격 위에 있으면 원래 시각으로 되돌린다(`exactTimes`).
//
// 받은 바이트는 남이 만든 것이다. 크기가 버퍼를 벗어나거나 아는 모양이 아니면 추측하지 않고 던진다.

import { concat, makeBox } from "./mp4mux.js";

/** 짓는 mp4 의 시간 단위. 유튜브 라이브의 mp4 조각과 같다. 1ms 가 90, 60fps 한 장이 1500 이다. */
const TIMESCALE = 90000;
const PER_MS = TIMESCALE / 1000;

const ID = {
  SEGMENT: 0x18538067,
  INFO: 0x1549a966,
  TIME_UNIT: 0x2ad7b1, // TimestampScale(ns)
  TRACKS: 0x1654ae6b,
  TRACK: 0xae,
  TRACK_NUMBER: 0xd7,
  CODEC: 0x86,
  FRAME_LENGTH: 0x23e383, // DefaultDuration(ns)
  ENCODINGS: 0x6d80, // 압축·암호화
  VIDEO: 0xe0,
  WIDTH: 0xb0,
  HEIGHT: 0xba,
  COLOUR: 0x55b0,
  MATRIX: 0x55b1,
  RANGE: 0x55b9,
  TRANSFER: 0x55ba,
  PRIMARIES: 0x55bb,
  CLUSTER: 0x1f43b675,
  CLUSTER_TIME: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  BLOCK_LENGTH: 0x9b,
  REFERENCE: 0xfb, // 있으면 다른 장을 참조한다 = 키프레임이 아니다
};

/** 안으로 들어가 볼 상자들. 나머지는 통째로 읽거나 건너뛴다. */
const OPEN = new Set([ID.SEGMENT, ID.INFO, ID.TRACKS, ID.TRACK, ID.VIDEO, ID.COLOUR, ID.CLUSTER]);

const broken = (why) => new Error(`WebM 조각을 읽지 못했습니다(${why})`);

/**
 * 상자 머리 하나를 읽는다: `{id, from, to}`. `to` 는 내용이 끝나는 자리다.
 *
 * 라이브 조각은 Segment·Cluster 의 크기를 "모름"(전부 1)으로 적는다. 이 둘은 안으로 들어가기만
 * 하면 되니 상관없고, 다른 상자가 그러면 어디까지인지 알 수 없으므로 던진다.
 */
function readHead(bytes, at, end) {
  const idSize = Math.clz32(bytes[at]) - 23;
  if (idSize > 4 || at + idSize >= end) throw broken("상자 이름");
  let id = 0;
  for (let i = 0; i < idSize; i += 1) id = id * 256 + bytes[at + i];

  const sizeAt = at + idSize;
  const width = Math.clz32(bytes[sizeAt]) - 23;
  if (width > 8 || sizeAt + width > end) throw broken("상자 크기");
  let size = bytes[sizeAt] & (0xff >> width);
  let unknown = size === 0xff >> width;
  for (let i = 1; i < width; i += 1) {
    size = size * 256 + bytes[sizeAt + i];
    unknown &&= bytes[sizeAt + i] === 0xff;
  }

  const from = sizeAt + width;
  if (OPEN.has(id)) return { id, from, to: from };
  if (unknown || from + size > end) throw broken("상자가 조각을 벗어남");
  return { id, from, to: from + size };
}

function readNumber(bytes, { from, to }) {
  if (to - from > 8) throw broken("숫자 길이");
  let value = 0;
  for (let i = from; i < to; i += 1) value = value * 256 + bytes[i];
  return value;
}

/** 장 하나(블록). 앞머리는 트랙 번호, 상자 묶음 시각과의 차이(부호 있는 16비트), 표시 1바이트다. */
function readBlock(bytes, { from, to }, trackNumber) {
  if (to - from < 5) throw broken("빈 장");
  // 트랙 번호는 126 까지 한 바이트다. 유튜브는 늘 1 이다.
  if (bytes[from] !== (0x80 | trackNumber)) throw broken("모르는 트랙");
  const flags = bytes[from + 3];
  if (flags & 0x06) throw broken("여러 장을 묶은 블록");
  return { shift: ((bytes[from + 1] << 24) | (bytes[from + 2] << 16)) >> 16, flags, from: from + 4, to };
}

/**
 * 조각을 풀어 트랙 설명과 장 목록을 꺼낸다. `at` 은 장의 시각(ms), `length` 는 적혀 있을 때만 있다.
 *
 * 상자는 차례로 이어져 있으므로 들어갈 상자는 머리만 넘기면 된다. 그래서 되부름 없이 한 줄로 훑고,
 * 걸음마다 적어도 두 바이트씩 나아가 어떤 입력에도 끝난다.
 */
function readWebm(bytes) {
  const track = { tracks: 0, number: 0, codec: "", frameNs: 0, width: 0, height: 0, matrix: 2, range: 0, transfer: 2, primaries: 2 };
  const frames = [];
  let unitMs = 1;
  let clock = null;

  const add = (box, { sync, length = null }) => {
    if (clock === null) throw broken("시각 없는 장");
    const block = readBlock(bytes, box, track.number);
    frames.push({
      at: (clock + block.shift) * unitMs,
      length: length === null ? null : length * unitMs,
      sync: sync ?? (block.flags & 0x80) !== 0,
      from: block.from,
      to: block.to,
    });
  };

  for (let at = 0; at < bytes.length; ) {
    const box = readHead(bytes, at, bytes.length);
    at = box.to;
    if (box.id === ID.TIME_UNIT) unitMs = readNumber(bytes, box) / 1e6;
    else if (box.id === ID.TRACK) track.tracks += 1;
    else if (box.id === ID.TRACK_NUMBER) track.number = readNumber(bytes, box);
    else if (box.id === ID.CODEC) track.codec = String.fromCharCode(...bytes.subarray(box.from, Math.min(box.to, box.from + 32)));
    else if (box.id === ID.FRAME_LENGTH) track.frameNs = readNumber(bytes, box);
    else if (box.id === ID.WIDTH) track.width = readNumber(bytes, box);
    else if (box.id === ID.HEIGHT) track.height = readNumber(bytes, box);
    else if (box.id === ID.MATRIX) track.matrix = readNumber(bytes, box);
    else if (box.id === ID.RANGE) track.range = readNumber(bytes, box);
    else if (box.id === ID.TRANSFER) track.transfer = readNumber(bytes, box);
    else if (box.id === ID.PRIMARIES) track.primaries = readNumber(bytes, box);
    else if (box.id === ID.ENCODINGS) throw broken("압축하거나 잠근 트랙");
    else if (box.id === ID.CLUSTER_TIME) clock = readNumber(bytes, box);
    else if (box.id === ID.SIMPLE_BLOCK) add(box, {});
    else if (box.id === ID.BLOCK_GROUP) {
      // 길이와 참조 표시가 장보다 앞에 올 수도 있어(실제로 그렇게 온다) 다 모은 뒤 담는다.
      let block = null;
      const extra = { sync: true };
      for (let inner = box.from; inner < box.to; ) {
        const part = readHead(bytes, inner, box.to);
        inner = part.to;
        if (part.id === ID.BLOCK) block = part;
        else if (part.id === ID.BLOCK_LENGTH) extra.length = readNumber(bytes, part);
        else if (part.id === ID.REFERENCE) extra.sync = false;
      }
      if (block) add(block, extra);
    }
  }

  if (track.tracks !== 1 || track.codec !== "V_VP9") throw broken("VP9 영상 하나가 아님");
  if (!(track.width > 0 && track.width <= 16384 && track.height > 0 && track.height <= 16384)) throw broken("화면 크기");
  if (!(unitMs > 0) || !frames.length) throw broken("장이 없음");
  // VP9 는 첫 바이트에 종류(profile)를 적는다. 0(8비트 4:2:0)이 아니면 아래 코덱 설명이 틀린 말이 된다.
  if (!frames[0].sync || (bytes[frames[0].from] & 0xf0) !== 0x80) throw broken("8비트 VP9 키프레임으로 시작하지 않음");
  return { track, frames };
}

/**
 * 한 장의 길이(눈금). 아는 주사율이 아니면 null.
 *
 * WebM 은 한 장의 길이를 ns 로 버림해 적는다(60fps 가 16666666). 그대로 곱하면 10시간 방송에서
 * 1.4ms 밀리므로, 정수 주사율과 NTSC 주사율(59.94 = 60000/1001)로 바로잡는다.
 */
function frameTicks(frameNs) {
  const fps = 1e9 / frameNs;
  const known = [Math.round(fps), (Math.round(fps * 1.001) * 1000) / 1001];
  const rate = known.find((value) => value > 0 && Math.abs(value - fps) < value * 1e-5);
  return rate ? TIMESCALE / rate : null;
}

/**
 * ms 로 반올림된 시각들을 눈금으로 옮긴다.
 *
 * 유튜브 라이브의 장은 방송 0초부터 `n × 한 장 길이` 위에 놓인다. 모든 시각이 그 자리에서 반올림 폭
 * (0.5ms) 안이면 반올림하기 전으로 되돌린다. 하나라도 벗어나면 짐작하지 않고 적힌 ms 를 그대로 쓴다.
 */
function exactTimes(stamps, step) {
  if (step) {
    const counts = stamps.map((ms) => Math.round((ms * PER_MS) / step));
    // 눈금 하나(11µs)는 계산 오차 몫이다.
    if (stamps.every((ms, i) => Math.abs(counts[i] * step - ms * PER_MS) <= PER_MS / 2 + 1)) {
      return counts.map((count) => Math.round(count * step));
    }
  }
  return stamps.map((ms) => Math.round(ms * PER_MS));
}

const u8 = (...values) => new Uint8Array(values);
const u16 = (...values) => new Uint8Array(values.flatMap((n) => [(n >>> 8) & 255, n & 255]));
const u32 = (...values) => new Uint8Array(values.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]));
const text = (value) => new TextEncoder().encode(value);
/** 3×3 단위 행렬. 화면을 돌리거나 늘리지 않는다는 뜻이다. */
const STRAIGHT = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

// VP9 등급: [등급, 초당 화소 수 상한, 한 장 화소 수 상한]. 재생기가 풀 수 있는지 가늠하는 값이다.
const LEVELS = [
  [10, 829440, 36864], [11, 2764800, 73728], [20, 4608000, 122880], [21, 9216000, 245760],
  [30, 20736000, 552960], [31, 36864000, 983040], [40, 83558400, 2228224], [41, 160432128, 2228224],
  [50, 311951360, 8912896], [51, 588251136, 8912896], [52, 1176502272, 8912896],
  [60, 1176502272, 35651584], [61, 2353004544, 35651584], [62, 4706009088, 35651584],
];

function levelOf({ width, height, frameNs }) {
  const picture = width * height;
  const rate = frameNs ? (picture * 1e9) / frameNs : 0;
  // 한 장 길이가 버림이라 초당 화소 수가 상한을 아주 조금 넘을 수 있다.
  return (LEVELS.find(([, perSecond, perPicture]) => rate <= perSecond * 1.0001 && picture <= perPicture) ?? LEVELS.at(-1))[0];
}

/** 앞머리(ftyp+moov). 샘플 표는 비워 둔다 — 합칠 때 mp4file.js 가 진짜 표로 갈아 끼운다. */
function buildInit(track) {
  const full = track.range === 2 ? 1 : 0;
  // 코덱 설명. 유튜브가 8비트 4:2:0(profile 0)으로만 주는 것을 앞에서 확인했다.
  const vpcC = makeBox("vpcC", u32(0x01000000),
    u8(0, levelOf(track), (8 << 4) | (1 << 1) | full, track.primaries, track.transfer, track.matrix, 0, 0));
  const colr = makeBox("colr", text("nclx"), u16(track.primaries, track.transfer, track.matrix), u8(full << 7));
  const vp09 = makeBox("vp09", new Uint8Array(6), u16(1), new Uint8Array(16), u16(track.width, track.height),
    u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(0x18, 0xffff), vpcC, colr);
  const stbl = makeBox("stbl", makeBox("stsd", u32(0, 1), vp09));
  const dinf = makeBox("dinf", makeBox("dref", u32(0, 1), makeBox("url ", u32(1))));
  const mdia = makeBox("mdia",
    makeBox("mdhd", u32(0, 0, 0, TIMESCALE, 0), u16(0x55c4, 0)), // 0x55c4 = 언어 "und"
    makeBox("hdlr", u32(0, 0), text("vide"), new Uint8Array(12), text("VideoHandler\0")),
    makeBox("minf", makeBox("vmhd", u32(1, 0, 0)), dinf, stbl));
  const tkhd = makeBox("tkhd", u32(3, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...STRAIGHT, track.width * 65536, track.height * 65536));
  const mvhd = makeBox("mvhd", u32(0, 0, 0, TIMESCALE, 0, 0x10000, 0x1000000, 0, 0, ...STRAIGHT, 0, 0, 0, 0, 0, 0, 2));
  return concat([
    makeBox("ftyp", text("isom"), u32(0x200), text("isomiso2mp41")),
    makeBox("moov", mvhd, makeBox("mvex", makeBox("trex", u32(0, 1, 1, 0, 0, 0))), makeBox("trak", tkhd, mdia)),
  ]);
}

/** 본체(moof+mdat). 장은 디코딩 순서가 곧 화면 순서다 — VP9 는 순서를 바꾸지 않는다. */
function buildFragment(bytes, frames, times) {
  const samples = frames.flatMap((frame, i) => {
    const length = times[i + 1] - times[i];
    if (!(length > 0)) throw broken("장의 시각이 이어지지 않음");
    // 표시의 0x10000 은 "키프레임이 아니다". 나머지는 다른 장을 참조하는지의 뜻이다.
    return [length, frame.to - frame.from, frame.sync ? 0x02000000 : 0x01010000];
  });
  const start = new Uint8Array(8);
  new DataView(start.buffer).setBigUint64(0, BigInt(times[0]));
  const moof = (dataAt) => makeBox("moof", makeBox("mfhd", u32(0, 1)), makeBox("traf",
    makeBox("tfhd", u32(0x020000, 1)),
    makeBox("tfdt", u32(0x01000000), start),
    makeBox("trun", u32(0x000701, frames.length, dataAt, ...samples))));
  return concat([
    moof(moof(0).length + 8),
    makeBox("mdat", ...frames.map((frame) => bytes.subarray(frame.from, frame.to))),
  ]);
}

/**
 * 라이브 WebM 조각 하나를 mp4 라이브 조각(`ftyp`+`moov`+`moof`+`mdat`)으로 바꾼다.
 * 유튜브가 주는 mp4 라이브 조각과 같은 모양이라 그 뒤로는 어느 쪽에서 왔는지 가릴 일이 없다.
 */
export function liveWebmToMp4(bytes) {
  const { track, frames } = readWebm(bytes);
  const last = frames.at(-1);
  // 마지막 장의 길이는 따로 적혀 온다. 없으면 한 장의 길이로 본다.
  const end = last.at + (last.length ?? track.frameNs / 1e6);
  const times = exactTimes([...frames.map((frame) => frame.at), end], frameTicks(track.frameNs));
  return concat([buildInit(track), buildFragment(bytes, frames, times)]);
}
