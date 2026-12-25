// 정밀 이어붙이기를 실제 받기부터 완성 파일까지 검사한다. 네트워크와 브라우저 디코더만 대신한다.
import { assert, assertAlmostEquals, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { canPreciseJoin, createControl, downloadSection, Stopped } from "../src/download.js";
import { readFormats } from "../src/innertube.js";
import { readIndex } from "../src/mp4index.js";
import { concat, findPath, listBoxes } from "../src/mp4mux.js";
import { directTransport, useTransport } from "../src/net.js";
import { openMemory } from "../src/store.js";
import { planPcm } from "../src/pcm.js";
import { answer, OPUS_HEAD, sabrServer, webmFile } from "./media-fixture.js";

const RATE = 48000;
const SKIP = 312;
const PACKET = 960;
const TWO = [{ start: 0, end: 1 }, { start: 2, end: 2.004 }];
const bytesOf = (file) => file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
const textAt = (bytes, at) => String.fromCharCode(...bytes.subarray(at, at + 4));

// 원본 시점과 채널을 32비트 실수로 정확히 구분한다. 양수와 음수 모두 쓴다.
const valueAt = (n, channel) => (channel % 2 ? -1 : 1) * (n * 8 + channel + 1) / 8388608;

/** media-fixture의 패킷 번호를 풀어 실제 WebCodecs처럼 나중에 콜백으로 돌려준다. */
function fakeDecoder(stats, fault, control) {
  return class {
    state = "unconfigured";
    decodeQueueSize = 0;
    packets = [];
    constructor(callbacks) {
      this.callbacks = callbacks;
      stats.decoders.push(this);
    }
    configure(config) {
      assertEquals(config.codec, "opus");
      assertEquals(config.sampleRate, RATE);
      // PreSkip은 구간 시작점을 계산할 때 한 번만 적용한다.
      if (config.description) assertEquals([...config.description.slice(10, 12)], [0, 0]);
      this.channels = config.numberOfChannels;
      this.state = "configured";
    }
    decode({ type, timestamp, data }) {
      assertEquals(type, "key");
      assertEquals(timestamp, this.packets.length * 20000);
      const packet = new DataView(data.buffer, data.byteOffset).getUint32(5);
      this.packets.push(packet);
      this.decodeQueueSize++;
      queueMicrotask(() => {
        this.decodeQueueSize--;
        if (this.state === "closed") return;
        if (fault === "거절") {
          this.close();
          this.callbacks.error(new Error("디코딩 거절"));
          return;
        }
        if (fault === "취소") control.stop();
        if (fault !== "누락") {
          stats.frames++;
          this.callbacks.output({
            sampleRate: fault === "주파수" ? 44100 : RATE,
            numberOfChannels: fault === "채널" ? 1 : this.channels,
            numberOfFrames: PACKET,
            copyTo(plane, { format, planeIndex, frameOffset, frameCount }) {
              assertEquals(format, "f32-planar");
              assert(frameOffset >= 0 && frameOffset + frameCount <= PACKET);
              for (let i = 0; i < frameCount; i++) plane[i] = valueAt(packet * PACKET + frameOffset + i, planeIndex);
            },
            close() { stats.closed++; },
          });
        }
        this.ondequeue?.();
      });
    }
    async flush() {
      await Promise.resolve();
      if (fault === "마지막 취소" && stats.decoders.length === TWO.length) control.stop();
      if (fault === "마무리") throw new Error("디코더 마무리 실패");
    }
    close() {
      assert(this.state !== "closed");
      this.state = "closed";
    }
  };
}

async function exercise({ channels = 2, live = false, sabr = false, fault, skip = SKIP, videoPer = 30 }, work) {
  const setup = OPUS_HEAD(channels, channels === 6 ? [4, 2, 0, 4, 1, 2, 3, 5] : []);
  setup[10] = skip & 255;
  setup[11] = skip >> 8;
  const audio = webmFile({ kind: "opus", count: 800, per: 50, setup, format: { audioChannels: channels } });
  const files = [audio, webmFile({ count: 480, per: videoPer })];
  const formats = readFormats(answer(files.map(({ format }) => sabr ? format :
    { ...format, url: "https://r1.googlevideo.com/v?itag=" + format.itag }), "https://r1.googlevideo.com/sabr"),
    [], (url) => Promise.resolve({ url, config: new Uint8Array([1, 2, 3]), poToken: null }));
  for (const file of files) {
    const format = file === audio ? formats.audio[0] : formats.video[0];
    file.index = readIndex(format, file.bytes.slice(0, format.indexRange.end + 1));
  }
  const server = sabrServer(files);
  const audioFormat = { ...formats.audio[0], ...(live && { indexRange: null, segmentSeconds: 1 }) };
  const stats = { decoders: [], frames: 0, closed: 0, aborted: 0, saved: 0, requests: 0 };
  const store = openMemory();
  const output = store.output;
  store.output = async () => {
    const sink = await output();
    return {
      write: sink.write,
      close() { stats.saved++; return sink.close(); },
      abort() { stats.aborted++; return sink.abort(); },
    };
  };
  const control = createControl();
  const save = (options = {}) => downloadSection({ preciseJoin: true, audioFormat, clips: TWO, control, store, ...options });
  const previous = ["AudioDecoder", "EncodedAudioChunk"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  try {
    globalThis.AudioDecoder = fakeDecoder(stats, fault, control);
    globalThis.EncodedAudioChunk = class {
      constructor(init) { Object.assign(this, init); }
    };
    useTransport({
      head: () => Promise.resolve(null),
      post(url, body) { stats.requests++; return Promise.resolve(server.post(url, body)); },
      bytes(url, { Range }) {
        stats.requests++;
        const params = new URL(url).searchParams;
        if (live) {
          const { start, end } = audio.index.segments[Number(params.get("sq"))];
          const head = audio.bytes.slice(0, audio.index.segments[0].start);
          return Promise.resolve(concat([head, audio.bytes.slice(start, end + 1)]));
        }
        const file = files.find(({ format }) => format.itag === Number(params.get("itag")));
        const [, start, end] = Range.match(/bytes=(\d+)-(\d+)/).map(Number);
        return Promise.resolve(file.bytes.slice(start, end + 1));
      },
    });
    await work({ save, stats, audioFormat, videoFormat: formats.video[0] });
    assertEquals(stats.frames, stats.closed);
    assert(stats.decoders.every((decoder) => decoder.state === "closed"));
  } finally {
    useTransport(directTransport());
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

/** 원본의 절대 샘플 번호로 모든 시점·채널을 대조한다. 구간별 반올림 오차도 잡는다. */
function checkPcm(bytes, clips, channels, offset = 0, skip = SKIP) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let micros = 0;
  let at = 0;
  for (const { start, end } of clips) {
    const first = Math.round((start + offset) * RATE) + skip;
    const before = at;
    micros += Math.round((end - start) * 1e6);
    const until = Math.round(micros * RATE / 1e6);
    for (; at < until; at++) {
      for (let ch = 0; ch < channels; ch++) {
        const got = view.getFloat32((at * channels + ch) * 4, true);
        const wanted = valueAt(first + at - before, ch);
        if (got !== wanted) assertEquals(got, wanted, `구간 ${start}초, 출력 ${at}번째, 채널 ${ch}`);
      }
    }
  }
  assertEquals(bytes.length, at * channels * 4);
}

function waveData(bytes, channels) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  assertEquals([0, 8, 12].map((at) => textAt(bytes, at)), ["RIFF", "WAVE", "fmt "]);
  assertEquals(dv.getUint32(4, true), bytes.length - 8);
  assertEquals(dv.getUint16(20, true), channels === 6 ? 0xfffe : 3);
  assertEquals(dv.getUint16(22, true), channels);
  assertEquals(dv.getUint32(24, true), RATE);
  assertEquals(dv.getUint16(34, true), 32);
  const fact = 20 + dv.getUint32(16, true);
  assertEquals([textAt(bytes, fact), textAt(bytes, fact + 12)], ["fact", "data"]);
  const data = bytes.subarray(fact + 20);
  assertEquals(dv.getUint32(fact + 8, true) * channels * 4, data.length);
  assertEquals(dv.getUint32(fact + 16, true), data.length);
  return data;
}

/** 영상과 번갈아 쓰인 PCM을 MP4의 실제 덩어리 표로 읽는다. */
function mp4Data(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const moov = findPath(bytes, ["moov"]);
  const tracks = listBoxes(bytes, moov.start + 8, moov.end).filter(({ type }) => type === "trak");
  assertEquals(tracks.length, 2);
  const stbl = findPath(bytes, ["mdia", "minf", "stbl"], tracks[1].start + 8, tracks[1].end);
  const box = (type) => findPath(bytes, [type], stbl.start + 8, stbl.end).start;
  const entry = box("stsd") + 16;
  assertEquals(textAt(bytes, entry + 4), "fpcm");
  assertEquals([dv.getUint16(entry + 24), dv.getUint16(entry + 32)], [2, RATE]);
  const config = findPath(bytes, ["pcmC"], entry + 36, entry + dv.getUint32(entry));
  assertEquals([...bytes.slice(config.start + 12, config.end)], [1, 32]);
  const stride = dv.getUint32(box("stsz") + 12);
  assertEquals(stride, 8);
  const count = dv.getUint32(box("stsz") + 16);
  assertEquals([dv.getUint32(box("stts") + 16), dv.getUint32(box("stts") + 20)], [count, 1]);
  const stsc = box("stsc");
  const stco = box("stco");
  const chunks = [];
  let row = 0;
  for (let i = 1; i <= dv.getUint32(stco + 12); i++) {
    if (row < dv.getUint32(stsc + 12) && dv.getUint32(stsc + 16 + row * 12) === i) row++;
    const start = dv.getUint32(stco + 12 + i * 4);
    const frames = dv.getUint32(stsc + 20 + (row - 1) * 12);
    chunks.push(bytes.subarray(start, start + frames * stride));
  }
  const result = concat(chunks);
  assertEquals(result.length, count * stride);
  return result;
}

Deno.test("유튜브 AAC의 실제 디코더 설정과 샘플 단위를 읽고 깨진 설명은 거부한다", async () => {
  const init = await Deno.readFile(new URL("fixtures/itag140-index.bin", import.meta.url));
  const track = {
    init, precise: { codec: "mp4a.40.2" }, firstTime: 3082240 / 44100, timescale: 44100, c0: 0, samples: [{ cts: 0 }],
  };
  const { pcm } = planPcm(track, 83.07, 83.89, 0);
  assertEquals([pcm.start, pcm.count], [581147, 36162]);
  assertEquals([pcm.config.sampleRate, pcm.config.numberOfChannels], [44100, 2]);
  assertEquals([...pcm.config.description.slice(0, 2)], [0x12, 0x10]);
  const entry = findPath(init, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
  const esds = findPath(init, ["esds"], entry.start + 16 + 36, entry.end);
  init.fill(0xff, esds.start + 13, esds.start + 17);
  assertThrows(() => planPcm(track, 83.07, 83.89, 0), Error, "원본 소리 정보");
});

Deno.test("영상 키프레임이 멀어도 MP4와 WAV는 같은 패킷에서 소리를 풀기 시작한다", async () => {
  await exercise({ videoPer: 240 }, async ({ save, videoFormat, stats }) => {
    const clips = [{ start: 6.23, end: 6.51 }, { start: 14.33, end: 14.57 }];
    const both = await save({ videoFormat, clips });
    const audio = await save({ clips });
    const starts = stats.decoders.map((d) => d.packets[0]);
    assertEquals(starts.slice(0, 2), starts.slice(2));
    assertEquals(mp4Data(await bytesOf(both.file)), waveData(await bytesOf(audio.file), 2));
  });
});

Deno.test("정밀 WAV는 0초와 조각 끝에서 PreSkip을 한 번만 적용하고 마지막 4ms도 담는다", async () => {
  for (const [channels, skip] of [[1, 0], [2, SKIP], [6, SKIP]]) {
    await exercise({ channels, skip }, async ({ save, stats }) => {
      const { file, mediaStart, mediaEnd, mediaSeconds } = await save();
      assertEquals(file.type, "audio/wav");
      assertEquals([mediaStart, mediaEnd], [0, 2.004]);
      assertAlmostEquals(mediaSeconds, 1.004);
      checkPcm(waveData(await bytesOf(file), channels), TWO, channels, 0, skip);
      assertEquals(stats.decoders.length, 2);
      assert(stats.decoders[1].packets[0] < 100, "조각 경계 앞의 소리부터 디코딩해야 한다");
      assertEquals([stats.saved, stats.aborted], [1, 0]);
    });
  }
});

Deno.test("주소와 SABR에서 열두 구간을 이어도 MP4와 WAV의 모든 소리 샘플이 일치한다", async () => {
  // 매 구간을 따로 반올림하면 한 샘플 미만의 오차가 쌓인다. 첫 구간은 1초를 넘어 두 덩어리가 된다.
  const clips = [
    { start: 0.17, end: 1.997 },
    ...Array.from({ length: 10 }, (_, i) => ({ start: i + 3, end: i + 3.031008 })),
    { start: 14.2, end: 14.202 },
  ];
  for (const sabr of [false, true]) {
    await exercise({ sabr }, async ({ save, videoFormat, stats }) => {
      const both = await save({ videoFormat, clips: clips.toReversed() });
      assertEquals(both.file.type, "video/mp4");
      const pcm = mp4Data(await bytesOf(both.file));
      checkPcm(pcm, clips, 2);
      const audio = await save({ clips });
      const wave = waveData(await bytesOf(audio.file), 2);
      checkPcm(wave, clips, 2);
      assertEquals(both.mediaSeconds, audio.mediaSeconds);
      assertEquals(stats.decoders.length, clips.length * 2);
    });
  }
});

Deno.test("라이브의 플레이어 위치 보정과 Opus PreSkip을 중복 적용하지 않는다", async () => {
  await exercise({ live: true }, async ({ save }) => {
    const liveOffset = 4;
    const { file, mediaStart, mediaEnd } = await save({ liveOffset });
    assertEquals(mediaStart, 0);
    assertAlmostEquals(mediaEnd, 2.004);
    checkPcm(waveData(await bytesOf(file), 2), TWO, 2, liveOffset);
  });
});

Deno.test("정밀 받기 중 취소·디코더 오류·부족한 샘플은 불완전한 결과물을 남기지 않는다", async () => {
  for (const [fault, message] of [
    ["취소", "멈췄습니다"], ["마지막 취소", "멈췄습니다"],
    ["거절", "소리를 풀지 못했습니다"], ["누락", "끝까지 소리 샘플"],
    ["주파수", "샘플레이트"], ["채널", "채널 수"], ["마무리", "디코더 마무리 실패"],
  ]) {
    await exercise({ fault }, async ({ save, stats }) => {
      await assertRejects(() => save(), fault.endsWith("취소") ? Stopped : Error, message);
      assertEquals([stats.saved, stats.aborted], [0, 1], fault);
    });
  }
});

Deno.test("정밀 받기는 떨어진 구간과 지원하는 소리·디코더가 있을 때만 요청한다", async () => {
  await exercise({}, async ({ save, stats, audioFormat }) => {
    for (const codec of ["mp4a", "mp4a.40.2", "mp4a.40.5", "mp4a.40.29", "opus"]) {
      for (const channels of [1, 2, 6]) assert(canPreciseJoin({ codec, channels }, TWO));
    }
    for (const options of [
      { clips: TWO.slice(0, 1) }, { clips: [TWO[0], { start: 1, end: 2 }] },
      { clips: [TWO[0], { start: 0.5, end: 2 }] }, { audioFormat: null },
      { audioFormat: { ...audioFormat, codec: "ac-3" } }, { audioFormat: { ...audioFormat, channels: 4 } },
    ]) {
      await assertRejects(() => save(options), Error, "정밀 이어붙이기");
    }
    for (const name of ["AudioDecoder", "EncodedAudioChunk"]) {
      const prior = globalThis[name];
      delete globalThis[name];
      await assertRejects(() => save(), Error, "디코더를 지원하지 않습니다");
      globalThis[name] = prior;
    }
    assertEquals(stats.requests, 0);
  });
});
