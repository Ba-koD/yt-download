// 정밀 이어붙이기. 압축 패킷은 앞 구간과 섞지 않고 구간마다 원본 앞부분부터 풀어 준다.
// 이음매에서 페이드나 리샘플링을 하지 않는다. 디코더가 준 32비트 실수 값을 그대로 쓴다.
import { findPath, listBoxes } from "./mp4mux.js";

const invalid = () => new Error("정밀 이어붙이기에 필요한 원본 소리 정보를 읽지 못했습니다");

/** esds의 ES_Descriptor → DecoderConfigDescriptor → AudioSpecificConfig. */
function aacDescription(init, box) {
  if (!box) throw invalid();
  let at = box.start + 12;
  let end = box.end;
  const enter = (tag) => {
    if (at >= end || init[at++] !== tag) throw invalid();
    let size = 0;
    for (let i = 0; i < 4 && at < end; i += 1) {
      const byte = init[at++];
      size = size * 128 + (byte & 127);
      if (byte & 128) continue;
      if (!size || at + size > end) throw invalid();
      end = at + size;
      return;
    }
    throw invalid();
  };
  enter(3);
  at += 2;
  const flags = init[at++];
  if (flags & 128) at += 2;
  if (flags & 64) at += 1 + init[at];
  if (flags & 32) at += 2;
  enter(4);
  at += 13;
  enter(5);
  if (end - at < 2) throw invalid();
  return init.slice(at, end);
}

function decoderConfig({ init, precise, timescale }) {
  const stsd = findPath(init, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
  const entry = stsd && listBoxes(init, stsd.start + 16, stsd.end)[0];
  if (!entry || entry.size < 36) throw invalid();
  const view = new DataView(init.buffer, init.byteOffset, init.byteLength);
  const numberOfChannels = precise.channels || view.getUint16(entry.start + 24);
  const sampleRate = view.getUint16(entry.start + 32) || timescale;
  if (![1, 2, 6].includes(numberOfChannels) || !(sampleRate > 0)) throw invalid();
  const config = { numberOfChannels, sampleRate };
  if (entry.type === "mp4a") {
    const description = aacDescription(init, findPath(init, ["esds"], entry.start + 36, entry.end));
    const codec = precise.codec === "mp4a" ? "mp4a.40." + (description[0] >> 3) : precise.codec;
    return { ...config, codec, description };
  }
  if (entry.type !== "Opus") throw invalid();
  // dOps의 PreSkip은 이미 트랙의 c0 또는 firstTime에 들어 있다. 여기서 다시 버리지 않는다.
  const box = findPath(init, ["dOps"], entry.start + 36, entry.end);
  if (!box || box.size < 19 || init[box.start + 9] !== numberOfChannels) throw invalid();
  const d = init.subarray(box.start + 8, box.end);
  const description = new Uint8Array(8 + d.length);
  description.set(new TextEncoder().encode("OpusHead"));
  description.set([1, numberOfChannels, 0, 0, d[7], d[6], d[5], d[4], d[9], d[8]], 8);
  description.set(d.subarray(10), 18);
  return { ...config, codec: "opus", description };
}

/** 머리를 쓸 때부터 PCM의 크기를 알아야 한다. 누적 끝점을 반올림해 샘플 미만의 오차가 쌓이지 않게 한다. */
export function planPcm(track, from, to, done) {
  const config = decoderConfig(track);
  const { sampleRate: rate, numberOfChannels: channels } = config;
  const start = Math.round((from - track.firstTime + (track.c0 - track.samples[0].cts) / track.timescale) * rate);
  const count = Math.round((done + (to - from)) * rate) - Math.round(done * rate);
  if (start < 0 || count <= 0) throw invalid();
  const pcm = { track, config, start, count };
  const runs = [];
  for (let at = 0; at < count; at += rate) {
    const length = Math.min(count - at, rate);
    runs.push({ pcm, count: length, bytes: length * channels * 4, time: from + at / rate });
  }
  return { pcm, runs };
}

/** 한 번에 1초씩 내보낸다. 구간 전체를 펼치지 않고 디코더가 따라올 때까지만 기다린다. */
export const decodePcm = async function* ({ track, config, start, count }, readMedia, control) {
  const { sampleRate: rate, numberOfChannels: channels } = config;
  const ready = [];
  const stop = start + count;
  let position = 0;
  let block;
  let used = 0;
  let failure;
  let notify;
  const decoder = new AudioDecoder({
    error(error) {
      failure = new Error("이 브라우저에서 " + config.codec + " 소리를 풀지 못했습니다. 다른 소리를 선택해 주세요", { cause: error });
      notify?.();
    },
    output(frame) {
      try {
        if (failure) return;
        if (frame.sampleRate !== rate || frame.numberOfChannels !== channels) {
          throw new Error("정밀 이어붙이기 중 원본과 디코딩한 소리의 샘플레이트 또는 채널 수가 다릅니다");
        }
        let offset = Math.max(0, start - position);
        const end = Math.min(stop - position, frame.numberOfFrames);
        while (offset < end) {
          block ??= new Float32Array(Math.min(rate, stop - position - offset) * channels);
          const n = Math.min(end - offset, block.length / channels - used);
          const plane = new Float32Array(n);
          for (let channel = 0; channel < channels; channel += 1) {
            frame.copyTo(plane, { format: "f32-planar", planeIndex: channel, frameOffset: offset, frameCount: n });
            for (let i = 0; i < n; i += 1) block[(used + i) * channels + channel] = plane[i];
          }
          offset += n;
          used += n;
          if (used * channels === block.length) {
            ready.push(new Uint8Array(block.buffer));
            block = null;
            used = 0;
          }
        }
        position += frame.numberOfFrames;
      } catch (error) {
        failure = error;
      } finally {
        frame.close();
      }
    },
  });
  decoder.ondequeue = () => notify?.();
  try {
    decoder.configure(config);
    let sampleIndex = 0;
    let segment;
    let media;
    for (const run of track.runs) {
      await control?.gate();
      if (run.segment !== segment) {
        segment = run.segment;
        media = await readMedia(track.cache, segment);
      }
      let at = run.at;
      for (let i = 0; i < run.count; i += 1) {
        if (decoder.decodeQueueSize >= 24 && !failure) {
          await new Promise((resolve) => { notify = resolve; });
          notify = null;
          await control?.gate();
        }
        if (failure) throw failure;
        const sample = track.samples[sampleIndex++];
        if (!sample.size || at + sample.size > media.length) throw invalid();
        const timestamp = Math.round((sample.cts - track.samples[0].cts) * 1e6 / track.timescale);
        decoder.decode(new EncodedAudioChunk({ type: "key", timestamp, data: media.subarray(at, at + sample.size) }));
        at += sample.size;
        // 마지막 덩어리는 flush 성공과 전체 길이를 확인하고 내준다.
        while (ready.length && position < stop) yield ready.shift();
        if (position >= stop) break;
      }
      if (position >= stop) break;
    }
    await decoder.flush();
    if (failure) throw failure;
    if (position < stop || used) throw new Error("선택한 구간 끝까지 소리 샘플이 없어 정밀하게 이어붙일 수 없습니다");
    yield* ready;
  } catch (error) {
    throw failure || error;
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
};
