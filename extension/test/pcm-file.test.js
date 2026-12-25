// deno test --allow-read extension/test/pcm-file.test.js
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";

import { buildHead, fillChunkOffsets, mdatHeader, waveHeader } from "../src/mp4file.js";
import { concat, findPath, listBoxes } from "../src/mp4mux.js";
import { mp4File, readTracks } from "./media-fixture.js";

// 원본의 시간 단위와 앞에서 버릴 길이는 디코딩을 끝낸 PCM에 적용하면 안 된다.
const init = mp4File({ kind: "soun", count: 1, scale: 24000, skip: 1024 }).bytes;
const pcm = { init, pcm: true, timescale: 44100, channels: 2, chunks: [3, 3, 1], length: 7, mediaTime: 0 };
const words = (bytes, start, count) => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: count }, (_, i) => dv.getUint32(start + 4 * i));
};
const text = (bytes, start, count) => new TextDecoder().decode(bytes.subarray(start, start + count));
const tablePath = ["moov", "trak", "mdia", "minf", "stbl"];

for (const channels of [1, 2, 6]) {
  Deno.test(`MP4 PCM ${channels}채널 — 프레임은 채널당 한 샘플이며 길이는 한 눈금이다`, () => {
    const rate = channels === 2 ? 44100 : 48000;
    const head = buildHead([{ ...pcm, timescale: rate, channels }]);
    const stbl = findPath(head, tablePath);
    const inside = (name) => findPath(head, [name], stbl.start + 8, stbl.end).start;
    assertEquals(listBoxes(head, stbl.start + 8, stbl.end).map((b) => b.type), ["stsd", "stts", "stsc", "stsz", "stco"]);
    const entry = inside("stsd") + 16;
    assertEquals(text(head, entry + 4, 4), "fpcm");
    assertEquals(words(head, entry + 24, 3), [channels * 65536 + 16, 0, rate * 65536]);
    const config = (type) => findPath(head, [type], entry + 36, inside("stts")).start + 12;
    const layout = config("chnl");
    const expected = channels === 6 ? [1, 0, 0, 1, 2, 3, 8, 9] : [1, channels];
    assertEquals([...head.slice(layout, layout + expected.length)], expected);
    assertEquals([...head.slice(config("pcmC"), config("pcmC") + 2)], [1, 32]);
    assertEquals(words(head, inside("stts") + 12, 3), [1, 7, 1]);
    assertEquals(words(head, inside("stsc") + 12, 7), [2, 1, 3, 1, 3, 1, 1]);
    assertEquals(words(head, inside("stsz") + 12, 2), [channels * 4, 7]);
    const sound = new Uint8Array(7 * channels * 4);
    const mdat = mdatHeader(sound.length);
    const start = head.length + mdat.length;
    fillChunkOffsets(head, [[start, start + channels * 12, start + channels * 24]]);
    const [track] = readTracks(concat([head, mdat, sound]));
    assertEquals(track.edits, [{ mediaTime: 0, seconds: 7 / rate }]);
    assertEquals(track.scale, rate);
    assertEquals(track.shown.length, 7);
  });

  Deno.test(`WAV ${channels}채널 — RIFF 크기, IEEE float 형식과 프레임 수`, () => {
    const frames = 363825;
    const header = waveHeader(44100, channels, frames);
    const dv = new DataView(header.buffer);
    const stride = channels * 4;
    assertEquals(text(header, 0, 4), "RIFF");
    assertEquals(dv.getUint32(4, true), header.length - 8 + frames * stride);
    assertEquals(text(header, 8, 8), "WAVEfmt ");
    const fmt = dv.getUint32(16, true);
    assertEquals(fmt, channels === 6 ? 40 : 18);
    assertEquals(dv.getUint16(20, true), channels === 6 ? 0xfffe : 3);
    assertEquals(dv.getUint16(22, true), channels);
    assertEquals(dv.getUint32(24, true), 44100);
    assertEquals(dv.getUint32(28, true), 44100 * stride);
    assertEquals(dv.getUint16(32, true), stride);
    assertEquals(dv.getUint16(34, true), 32);
    assertEquals(dv.getUint16(36, true), fmt - 18);
    if (channels === 6) {
      assertEquals(dv.getUint16(38, true), 32);
      assertEquals(dv.getUint32(40, true), 0x3f);
      assertEquals([...header.slice(44, 60)], [3, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113]);
    }
    assertEquals(text(header, 20 + fmt, 4), "fact");
    assertEquals(dv.getUint32(24 + fmt, true), 4);
    assertEquals(dv.getUint32(28 + fmt, true), frames);
    assertEquals(text(header, 32 + fmt, 4), "data");
    assertEquals(dv.getUint32(36 + fmt, true), frames * stride);
    assertEquals(header.length, 40 + fmt);
  });
}

Deno.test("영상 옆의 PCM은 영화 시간 단위로 딱 나누어지지 않아도 끝 프레임을 지킨다", () => {
  const video = {
    init: mp4File({ count: 1, scale: 1000 }).bytes, timescale: 1000, chunks: [1], mediaTime: 0, length: 1,
    samples: [{ duration: 1, size: 2, sync: true, cto: 0 }],
  };
  const head = buildHead([video, pcm]);
  const mdat = mdatHeader(2 + 7 * 8);
  const start = head.length + mdat.length;
  fillChunkOffsets(head, [[start], [start + 2, start + 26, start + 50]]);
  const [picture, sound] = readTracks(concat([head, mdat, new Uint8Array(58)]));
  assertEquals(picture.shown.length, 1);
  assertEquals(sound.shown.length, 7);
  assertEquals(sound.samples.at(-1).dts, 6);
  assertEquals(sound.seconds, 0.001);
});

Deno.test("4GB를 넘는 PCM도 프레임 수와 무관하게 작은 머리와 64비트 덩어리 표를 쓴다", () => {
  const length = 600_000_000;
  const head = buildHead([{ ...pcm, length, chunks: [length - 1, 1] }], true);
  assert(head.length < 1024);
  const mdat = mdatHeader(length * 8);
  const start = head.length + mdat.length;
  const end = start + (length - 1) * 8;
  fillChunkOffsets(head, [[start, end]]);
  const co64 = findPath(head, [...tablePath, "co64"]);
  assertEquals(new DataView(head.buffer).getBigUint64(co64.start + 24), BigInt(end));
  assertEquals(words(head, findPath(head, [...tablePath, "stsz"]).start + 12, 2), [8, length]);
  const limit = Math.floor((0xffffffff - (waveHeader(44100, 2, 1).length - 8)) / 8);
  waveHeader(44100, 2, limit);
  assertThrows(() => waveHeader(44100, 2, limit + 1), Error, "4GB");
});

Deno.test("PCM 길이와 덩어리 수, 주파수, 채널 수가 맞지 않으면 잘못된 파일을 만들지 않는다", () => {
  for (const patch of [
    { chunks: [7, 0] }, { chunks: [6] }, { chunks: [3.5, 3.5] }, { length: 0x100000000, chunks: [0x100000000] },
    { timescale: 65536 }, { timescale: 0 }, { channels: 3 },
  ]) assertThrows(() => buildHead([{ ...pcm, ...patch }]), Error, "PCM");
  for (const args of [[44100, 3, 1], [0, 1, 1], [48000, 2, 0], [48000, 2, 1.5]]) {
    assertThrows(() => waveHeader(...args), Error, "PCM");
  }
});
