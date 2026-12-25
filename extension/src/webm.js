// WebM(VP9 영상, Opus 소리)을 mp4 조각으로 옮겨 담는다. 다시 인코딩하지 않는다 — 포장만 바꾼다.
//
// 왜 필요한가: 유튜브는 VP9 와 Opus 를 WebM 으로만 준다. 1440p 이상 라이브, HDR, 프리미엄 1080p 가
// 그렇다(mp4 로 오는 H.264 는 1080p 가 끝이다). 자르고 합치는 쪽(download.js·mp4file.js)은 mp4 조각만
// 안다. 받은 자리에서 mp4 조각으로 바꿔 두면 이어받기·자르기·합치기가 손댈 것 없이 그대로 통한다.
//
// 시각: WebM 은 시각을 1/1000초로 반올림해 적는다(60fps 가 0, 17, 33, 50 …). 그대로 옮기면 장 간격이
// 16·17ms 로 들쭉날쭉한 파일이 되므로, 정확한 간격 위에 있는 시각은 반올림하기 전으로 되돌린다(`clockOf`).
//
// 받은 바이트는 남이 만든 것이다. 크기가 버퍼를 벗어나거나 아는 모양이 아니면 추측하지 않고 던진다.

import { concat, makeBox } from "./mp4mux.js";

/** 영상의 시간 단위. 유튜브가 주는 mp4 라이브 조각과 같다. */
const VIDEO_SCALE = 90000;
/** Opus 의 시간 단위. 원래 소리가 몇 Hz 든 48000 이다. */
const OPUS_SCALE = 48000;
/** 적힌 시각이 원래 시각에서 벗어날 수 있는 폭(ms). 묶음의 시각과 그 안의 차이를 따로 반올림한다(실측 169편). */
const ROUNDING = 1.01;

const ID = {
  SEGMENT: 0x18538067,
  INFO: 0x1549a966,
  TRACKS: 0x1654ae6b,
  TRACK: 0xae,
  ENCODINGS: 0x6d80, // 압축·암호화
  VIDEO: 0xe0,
  COLOUR: 0x55b0,
  MASTERING: 0x55d0,
  PROJECTION: 0x7670,
  CUES: 0x1c53bb6b, // 색인
  CUE: 0xbb,
  CUE_TIME: 0xb3,
  CUE_PLACE: 0xb7,
  CUE_CLUSTER: 0xf1,
  CLUSTER: 0x1f43b675,
  CLUSTER_TIME: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  BLOCK_LENGTH: 0x9b,
  REFERENCE: 0xfb, // 있으면 다른 장을 참조한다 = 키프레임이 아니다
  DISCARD: 0x75a2, // 끝에서 버릴 만큼(ns). Opus 의 마지막 꾸러미에 붙는다
};

/** 안으로 들어가 볼 상자들. 나머지는 통째로 읽거나 건너뛴다. */
const OPEN = new Set([
  ID.SEGMENT, ID.INFO, ID.TRACKS, ID.TRACK, ID.VIDEO, ID.COLOUR, ID.MASTERING, ID.PROJECTION,
  ID.CUES, ID.CUE, ID.CUE_PLACE, ID.CLUSTER,
]);

/** 적힌 그대로 챙겨 둘 값들: 상자 번호 → [이름, 읽는 법]. */
const FIELDS = new Map([
  [0x2ad7b1, ["unitNs", readNumber]], // TimestampScale
  [0x4489, ["length", readFloat]], // Duration
  [0xd7, ["number", readNumber]],
  [0x86, ["codec", readText]],
  [0x63a2, ["setup", readBytes]], // CodecPrivate
  [0x23e383, ["frameNs", readNumber]], // DefaultDuration
  [0xb0, ["width", readNumber]],
  [0xba, ["height", readNumber]],
  [0x55b1, ["matrix", readNumber]],
  [0x55b9, ["range", readNumber]],
  [0x55ba, ["transfer", readNumber]],
  [0x55bb, ["primaries", readNumber]],
  [0x55bc, ["maxLight", readNumber]], // MaxCLL
  [0x55bd, ["maxAverage", readNumber]], // MaxFALL
  // HDR 을 만든 화면의 빨강·초록·파랑·흰색 좌표(x, y)와 최대·최소 밝기
  ...Array.from({ length: 10 }, (_, i) => [0x55d1 + i, [`mastering${i}`, readFloat]]),
  [0x53b8, ["stereo", readNumber]],
  [0x7671, ["projection", readNumber]],
  [0x7672, ["projectionShape", readBytes]],
  [0x7673, ["yaw", readFloat]],
  [0x7674, ["pitch", readFloat]],
  [0x7675, ["roll", readFloat]],
]);

const broken = (why) => new Error(`WebM 조각을 읽지 못했습니다(${why})`);

/**
 * 상자 머리 하나를 읽는다: `{id, from, to, end}`. `to` 는 다음에 읽을 자리, `end` 는 내용이 끝나는 자리다.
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
  if (OPEN.has(id)) return { id, from, to: from, end: unknown ? null : from + size };
  if (unknown || from + size > end) throw broken("상자가 조각을 벗어남");
  return { id, from, to: from + size, end: from + size };
}

function readNumber(bytes, { from, to }) {
  if (to - from > 8) throw broken("숫자 길이");
  let value = 0;
  for (let i = from; i < to; i += 1) value = value * 256 + bytes[i];
  return value;
}

function readSigned(bytes, box) {
  const value = readNumber(bytes, box);
  return bytes[box.from] & 0x80 && box.to > box.from ? value - 256 ** (box.to - box.from) : value;
}

function readFloat(bytes, { from, to }) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + from, to - from);
  if (to - from === 4) return view.getFloat32(0);
  if (to - from === 8) return view.getFloat64(0);
  throw broken("소수 길이");
}

function readText(bytes, { from, to }) {
  return String.fromCharCode(...bytes.subarray(from, Math.min(to, from + 32)));
}

function readBytes(bytes, { from, to }) {
  return bytes.slice(from, to);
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
 * 앞머리든 장 묶음(클러스터)이든 훑어서 트랙 설명·장 목록·색인을 꺼낸다. 시각은 모두 ms 다.
 *
 * 상자는 차례로 이어져 있으므로 들어갈 상자는 머리만 넘기면 된다. 그래서 되부름 없이 한 줄로 훑고,
 * 걸음마다 적어도 두 바이트씩 나아가 어떤 입력에도 끝난다.
 *
 * @param known 앞머리에서 읽어 둔 트랙 설명. 장 묶음만 따로 읽을 때 준다.
 */
function readWebm(bytes, known) {
  const info = { unitNs: 1e6, number: 0, codec: "", frameNs: 0, matrix: 2, range: 0, transfer: 2, primaries: 2, ...known };
  const file = { info, tracks: 0, frames: [], cues: [], origin: 0, end: null };
  const toMs = (units) => (units * info.unitNs) / 1e6;
  let clock = null;

  const add = (box, { sync, length = null, discard = 0 }) => {
    if (clock === null) throw broken("시각 없는 장");
    const block = readBlock(bytes, box, info.number);
    file.frames.push({
      at: toMs(clock + block.shift), length, discard,
      sync: sync ?? (block.flags & 0x80) !== 0,
      from: block.from, to: block.to,
    });
  };

  for (let at = 0; at < bytes.length; ) {
    const box = readHead(bytes, at, bytes.length);
    at = box.to;
    const field = FIELDS.get(box.id);
    if (field) info[field[0]] = field[1](bytes, box);
    else if (box.id === ID.SEGMENT) {
      file.origin = box.from;
      file.end = box.end;
    } else if (box.id === ID.TRACK) file.tracks += 1;
    else if (box.id === ID.ENCODINGS) throw broken("압축하거나 잠근 트랙");
    else if (box.id === ID.CUE_TIME) file.cues.push({ at: toMs(readNumber(bytes, box)), place: null });
    else if (box.id === ID.CUE_CLUSTER) {
      if (!file.cues.length) throw broken("시각 없는 색인");
      file.cues.at(-1).place = file.origin + readNumber(bytes, box);
    } else if (box.id === ID.CLUSTER_TIME) clock = readNumber(bytes, box);
    else if (box.id === ID.SIMPLE_BLOCK) add(box, {});
    else if (box.id === ID.BLOCK_GROUP) {
      // 길이와 참조 표시가 장보다 앞에 올 수도 있어(실제로 그렇게 온다) 다 모은 뒤 담는다.
      let block = null;
      const extra = { sync: true };
      for (let inner = box.from; inner < box.to; ) {
        const part = readHead(bytes, inner, box.to);
        inner = part.to;
        if (part.id === ID.BLOCK) block = part;
        else if (part.id === ID.BLOCK_LENGTH) extra.length = toMs(readNumber(bytes, part));
        else if (part.id === ID.REFERENCE) extra.sync = false;
        else if (part.id === ID.DISCARD) extra.discard = readSigned(bytes, part) / 1e6;
      }
      if (block) add(block, extra);
    }
  }
  return file;
}

/**
 * ms 로 반올림된 시각을 눈금으로 옮기는 자. `step`(눈금)의 배수에서 반올림 폭 안이면 그 배수로 본다.
 *
 * 시각 하나만 보고 정하므로 어느 조각에서 읽어도 같은 시각은 같은 눈금이 된다 — 이음매가 어긋나지 않는다.
 * 옮기는 폭이 애초의 반올림 폭과 같아서, 간격이 고르지 않은 영상에서도 적힌 것보다 틀려지지 않는다.
 */
function clockOf(scale, step) {
  return (ms) => {
    const raw = (ms * scale) / 1000;
    const near = Math.round(raw / step) * step;
    return Math.round(Math.abs(near - raw) <= (ROUNDING * scale) / 1000 ? near : raw);
  };
}

/**
 * 주사율을 분수(`num/den`)로. 아는 주사율이 아니면 null.
 *
 * WebM 은 한 장의 길이를 ns 로 버림해 적는다(60fps 가 16666666). 그대로 곱하면 10시간 방송에서
 * 1.4ms 밀리므로, 정수 주사율과 NTSC 주사율(59.94 = 60000/1001)로 바로잡는다.
 */
function frameRate(frameNs) {
  const fps = 1e9 / frameNs;
  const known = [{ num: Math.round(fps), den: 1 }, { num: Math.round(fps * 1.001) * 1000, den: 1001 }];
  return known.find(({ num, den }) => num > 0 && Math.abs(num / den - fps) < fps * 1e-5) ?? null;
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

/**
 * VP9 장의 첫 바이트에서 종류(profile)와 색 깊이를 읽는다. 조각은 늘 키프레임으로 시작하고, 유튜브는
 * 8비트(profile 0)와 HDR(profile 2)만 준다. 그 밖이면 코덱 설명이 틀린 말이 되므로 던진다.
 */
function pictureKind(bytes, { sync, from }) {
  const head = bytes[from];
  const profile = ((head >> 5) & 1) | ((head >> 3) & 2);
  if (!sync || (head & 0xcc) !== 0x80 || profile & 1) throw broken("4:2:0 VP9 키프레임으로 시작하지 않음");
  return { profile, depth: profile ? (bytes[from + 4] & 0x80 ? 12 : 10) : 8 };
}

/** 앞머리에 적힌 종류. `CodecPrivate` 가 없는 영상은 유튜브가 알려준 코덱 이름으로 안다. */
function declaredKind({ setup = [] }, codec) {
  const notes = {};
  for (let at = 0; at + 2 < setup.length; at += 2 + setup[at + 1]) notes[setup[at]] = setup[at + 2];
  const profile = notes[1] ?? (/^vp0?9\.0?2/.test(codec) ? 2 : 0);
  return { profile, depth: notes[3] ?? (profile ? 10 : 8), level: notes[2], chroma: notes[4] };
}

/** 360° 영상을 펼치는 법. WebM 은 mp4 상자의 내용을 그대로 옮겨 적어 두므로 상자만 다시 씌운다. */
function sphereBoxes({ stereo = 0, projection, projectionShape, yaw = 0, pitch = 0, roll = 0 }) {
  const kind = { 1: "equi", 2: "cbmp", 3: "mshp" }[projection];
  // Spherical Video V2에서 경계가 생략된 정거원통도법 영상은 화면 전체를 쓴다.
  // 큐브맵과 메시에는 원본의 매핑 정보가 반드시 있어야 한다.
  const shape = projectionShape ?? (projection === 1 ? new Uint8Array(20) : null);
  if (!kind || !shape) return [];
  // WebM의 도 단위 실수를 prhd의 부호 있는 16.16 고정소수점으로 옮긴다.
  const pose = [yaw, pitch, roll].map((angle) => Math.round(angle * 65536));
  const eyes = { 1: 2, 3: 1 }[stereo] ?? 0; // 좌우로 나눈 것 = 2, 위아래로 나눈 것 = 1
  return [
    makeBox("st3d", u32(0), u8(eyes)),
    makeBox("sv3d", makeBox("svhd", u32(0), u8(0)),
      makeBox("proj", makeBox("prhd", u32(0, ...pose)), makeBox(kind, shape))),
  ];
}

/** HDR 을 만든 화면의 색·밝기. 화면마다 밝기를 맞추는 데 쓰인다. 순서는 초록·파랑·빨강·흰색이다. */
function lightBoxes(info) {
  const boxes = [];
  const mastering = Array.from({ length: 10 }, (_, i) => info[`mastering${i}`]);
  if (mastering.every(Number.isFinite)) {
    boxes.push(makeBox("mdcv",
      u16(...[2, 3, 4, 5, 0, 1, 6, 7].map((i) => Math.round(mastering[i] * 50000))),
      u32(Math.round(mastering[8] * 10000), Math.round(mastering[9] * 10000))));
  }
  if (info.maxLight) boxes.push(makeBox("clli", u16(info.maxLight, info.maxAverage ?? 0)));
  return boxes;
}

function describeVp9(info, kind, live) {
  const { width, height } = info;
  if (!(width > 0 && width <= 16384 && height > 0 && height <= 16384)) throw broken("화면 크기");
  const full = info.range === 2 ? 1 : 0;
  const vpcC = makeBox("vpcC", u32(0x01000000),
    u8(kind.profile, kind.level ?? levelOf(info), (kind.depth << 4) | ((kind.chroma ?? 1) << 1) | full,
      info.primaries, info.transfer, info.matrix, 0, 0));
  const colr = makeBox("colr", text("nclx"), u16(info.primaries, info.transfer, info.matrix), u8(full << 7));
  const entry = makeBox("vp09", new Uint8Array(6), u16(1), new Uint8Array(16), u16(width, height),
    u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(0x18, 0xffff),
    vpcC, colr, ...lightBoxes(info), ...sphereBoxes(info));

  // 한 장이 정수 눈금이 되는 시간 단위를 쓴다(59.94fps 는 60000 에 한 장 1001). 라이브만은 전에 받아 둔
  // 조각과 이어지도록 늘 90000 이다.
  const rate = frameRate(info.frameNs);
  const scale = live || !rate ? VIDEO_SCALE : rate.den === 1 ? rate.num * 1000 : rate.num;
  return {
    scale,
    clock: clockOf(scale, scale * (rate ? rate.den / rate.num : info.frameNs / 1e9)),
    frameMs: info.frameNs / 1e6,
    init: buildInit({ scale, entry, width, height }),
  };
}

function describeOpus({ setup: head }) {
  const channels = head?.[9];
  const size = head?.[18] ? 21 + channels : 19; // 스테레오가 아니면 뒤에 스피커 배치표가 붙는다
  if (!channels || head.length < size || readText(head, { from: 0, to: 8 }) !== "OpusHead" || head[8] >> 4) {
    throw broken("Opus 설명");
  }
  // 내용은 같고 숫자만 큰 자리부터 적는다. 다만 디코더가 자리를 잡느라 버리는 길이(PreSkip)는 0 으로 둔다.
  // 우리 파일은 원본의 첫머리에서 시작하지 않고, 0 이 아니면 크롬이 소리를 늦춘다(download.js 의 `cutPiece`).
  const dOps = makeBox("dOps", u8(0, channels, 0, 0, head[15], head[14], head[13], head[12], head[17], head[16]),
    head.subarray(18, size));
  const entry = makeBox("Opus", new Uint8Array(6), u16(1), new Uint8Array(8), u16(channels, 16, 0, 0), u32(OPUS_SCALE * 65536), dOps);
  return {
    scale: OPUS_SCALE,
    clock: clockOf(OPUS_SCALE, 120), // 꾸러미 길이는 모두 2.5ms 의 배수다
    frameMs: 20,
    // 그 길이는 편집 목록에 적어 둔다. 원본의 0초가 어디인지 알려 준다.
    init: buildInit({ scale: OPUS_SCALE, entry, skip: head[10] | (head[11] << 8) }),
  };
}

function describe(info, kind, live) {
  if (info.codec === "V_VP9") return describeVp9(info, kind, live);
  if (info.codec === "A_OPUS") return describeOpus(info);
  throw broken("모르는 코덱");
}

/** 앞머리(ftyp+moov). 샘플 표는 비워 둔다 — 합칠 때 mp4file.js 가 진짜 표로 갈아 끼운다. */
function buildInit({ scale, entry, width = 0, height = 0, skip = 0 }) {
  const video = width > 0;
  const stbl = makeBox("stbl", makeBox("stsd", u32(0, 1), entry));
  const dinf = makeBox("dinf", makeBox("dref", u32(0, 1), makeBox("url ", u32(1))));
  const mdia = makeBox("mdia",
    makeBox("mdhd", u32(0, 0, 0, scale, 0), u16(0x55c4, 0)), // 0x55c4 = 언어 "und"
    makeBox("hdlr", u32(0, 0), text(video ? "vide" : "soun"), new Uint8Array(12), text(video ? "VideoHandler\0" : "SoundHandler\0")),
    makeBox("minf", video ? makeBox("vmhd", u32(1, 0, 0)) : makeBox("smhd", u32(0, 0)), dinf, stbl));
  const volume = video ? 0 : 0x01000000;
  const tkhd = makeBox("tkhd", u32(3, 0, 0, 1, 0, 0, 0, 0, 0, volume, ...STRAIGHT, width * 65536, height * 65536));
  const edts = skip ? [makeBox("edts", makeBox("elst", u32(0, 1, 0, skip, 0x10000)))] : [];
  const mvhd = makeBox("mvhd", u32(0, 0, 0, scale, 0, 0x10000, 0x1000000, 0, 0, ...STRAIGHT, 0, 0, 0, 0, 0, 0, 2));
  return concat([
    makeBox("ftyp", text("isom"), u32(0x200), text("isomiso2mp41")),
    makeBox("moov", mvhd, makeBox("mvex", makeBox("trex", u32(0, 1, 1, 0, 0, 0))), makeBox("trak", tkhd, ...edts, mdia)),
  ]);
}

/**
 * 본체(moof+mdat). 장은 디코딩 순서가 곧 화면 순서다 — VP9 는 순서를 바꾸지 않는다.
 *
 * @param until 다음 조각이 시작하는 눈금. 모르면(라이브, 파일의 마지막 조각) 마지막 장의 길이로 잰다.
 */
function buildFragment(bytes, frames, { scale, clock, frameMs }, until) {
  const last = frames.at(-1);
  const times = frames.map((frame) => clock(frame.at));
  // 버릴 길이는 ns 로 정확히 적혀 있어 간격에 맞추지 않는다.
  times.push(until ?? (last.discard
    ? times.at(-1) + Math.round(((frameMs - last.discard) * scale) / 1000)
    : clock(last.at + (last.length ?? frameMs))));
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
  const { info, tracks, frames } = readWebm(bytes);
  if (tracks !== 1 || !frames.length) throw broken("트랙 하나에 담긴 장이 없음");
  const track = describe(info, info.codec === "V_VP9" ? pictureKind(bytes, frames[0]) : null, true);
  return concat([track.init, buildFragment(bytes, frames, track)]);
}

/**
 * 일반 영상 WebM 의 앞머리(트랙 설명 + 색인)를 읽는다. mp4 의 앞머리를 읽은 것과 같은 모양으로 준다.
 *
 * mp4 의 색인은 조각마다 크기와 길이를 적지만, WebM 의 색인(Cues)은 장 묶음이 시작하는 자리와 시각만
 * 적는다. 그래서 끝은 다음 묶음의 시작에서 얻는다.
 *
 * @returns {{init: Uint8Array, segments: Array, toMp4: function}} `toMp4(조각 바이트, 조각)` 은 mp4 조각을 준다.
 */
export function readWebmIndex(head, { codec, contentLength }) {
  const { info, tracks, cues, origin, end } = readWebm(head);
  if (tracks !== 1 || !cues.length) throw broken("트랙 하나의 색인이 아님");
  const kind = info.codec === "V_VP9" ? declaredKind(info, codec) : null;
  const track = describe(info, kind);
  const fileEnd = end ?? contentLength;

  const segments = cues.map((cue, i) => {
    const next = cues[i + 1];
    const tick = track.clock(cue.at);
    const until = next ? track.clock(next.at) : null;
    const over = until ?? Math.max(tick + 1, track.clock((info.length * info.unitNs) / 1e6) || 0);
    const segment = {
      start: cue.place, end: (next ? next.place : fileEnd) - 1,
      time: tick / track.scale, duration: (over - tick) / track.scale,
      tick, until,
    };
    if (!(segment.start > origin && segment.end > segment.start && over > tick)) throw broken("색인");
    return segment;
  });

  return {
    init: track.init,
    segments,
    toMp4(bytes, segment) {
      const { frames } = readWebm(bytes, info);
      if (!frames.length || track.clock(frames[0].at) !== segment.tick) throw broken("색인과 다른 조각");
      if (kind) {
        const seen = pictureKind(bytes, frames[0]);
        if (seen.profile !== kind.profile || seen.depth !== kind.depth) throw broken("앞머리와 다른 VP9");
      }
      return buildFragment(bytes, frames, track, segment.until);
    },
  };
}
