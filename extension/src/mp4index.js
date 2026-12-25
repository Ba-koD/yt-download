// DASH mp4 의 조각 색인(sidx) 을 읽어 "시간 ↔ 바이트" 표를 만든다.
//
// 유튜브가 주는 mp4 포맷에는 initRange(=ftyp+moov)와 indexRange(=sidx)가 함께 온다.
// sidx 하나가 2KB 남짓이라, 이것만 받아보면 1.3GB 짜리 영상에서도
// 원하는 구간이 어느 바이트에 있는지 바로 알 수 있다.
//
// WebM(VP9·Opus)은 색인 모양이 다르다(webm.js). 여기 `readIndex` 를 지나면 둘이 같은 모양이 된다.

import { readWebmIndex } from "./webm.js";

/**
 * 파일 앞머리(초기화 정보 + 색인)를 읽는다.
 *
 * 조각마다 저장소에서 부를 이름(`name`)과 원래 크기(`bytes`)를 붙인다. 이름은 색인이 정한 바이트
 * 경계라 세션이나 받는 길(주소·SABR)이 바뀌어도 같다 — 이어받기의 근거다.
 *
 * @param head 파일 맨 앞부터 `indexRange.end` 까지의 바이트
 * @returns `{init, segments, toMp4}`. 받은 조각은 `toMp4(바이트, 조각)` 을 거쳐 저장한다.
 */
export function readIndex(format, head) {
  const index = format.webm ? readWebmIndex(head, format) : {
    init: head.slice(format.initRange.start, format.initRange.end + 1),
    segments: parseSidx(head, format.indexRange.end).segments,
    // 복사해서 떼어 낸다. 그대로 두면 함께 받은 덩어리 전체가 메모리에 붙들린다.
    toMp4: (bytes) => bytes.slice(),
  };
  for (const segment of index.segments) {
    segment.name = `s${segment.start}-${segment.end}`;
    segment.bytes = segment.end - segment.start + 1;
  }
  return index;
}

/** mp4 박스를 훑어 원하는 타입의 시작 위치를 찾는다. */
export function findBox(bytes, type, from = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = from;
  while (offset + 8 <= bytes.length) {
    const size = view.getUint32(offset);
    const name = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (name === type) return { start: offset, size };
    if (size < 8) break; // 크기가 망가진 박스. 더 읽어도 의미 없다.
    offset += size;
  }
  return null;
}

/**
 * sidx 박스를 해석한다.
 *
 * 결과의 `segments` 는 조각마다 {start, end, time, duration} 을 담는다.
 * start/end 는 파일 전체 기준 바이트 위치(양끝 포함), time/duration 은 초 단위다.
 *
 * @param bytes  indexRange 를 포함해 받은 앞부분 바이트
 * @param indexEnd  indexRange.end (조각 바이트는 그 다음부터 시작한다)
 */
export function parseSidx(bytes, indexEnd) {
  const box = findBox(bytes, "sidx");
  if (!box) throw new Error("sidx 박스를 찾지 못했습니다");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = box.start + 8;
  const version = view.getUint8(offset);
  offset += 4; // version(1) + flags(3)
  offset += 4; // reference_ID

  const timescale = view.getUint32(offset);
  offset += 4;

  let earliestPresentationTime;
  let firstOffset;
  if (version === 0) {
    earliestPresentationTime = view.getUint32(offset);
    offset += 4;
    firstOffset = view.getUint32(offset);
    offset += 4;
  } else {
    earliestPresentationTime = Number(view.getBigUint64(offset));
    offset += 8;
    firstOffset = Number(view.getBigUint64(offset));
    offset += 8;
  }

  offset += 2; // reserved
  const count = view.getUint16(offset);
  offset += 2;

  // 첫 조각은 sidx 가 끝난 바로 다음부터 시작한다.
  let bytePos = indexEnd + 1 + firstOffset;
  let timePos = earliestPresentationTime;
  const segments = [];
  for (let i = 0; i < count; i += 1) {
    const first = view.getUint32(offset);
    offset += 4;
    const duration = view.getUint32(offset);
    offset += 4;
    offset += 4; // SAP 정보. 유튜브 조각은 모두 키프레임으로 시작한다.

    // 최상위 비트가 1이면 다른 sidx 를 가리킨다(유튜브는 쓰지 않는다).
    const referenceType = first >>> 31;
    const size = first & 0x7fffffff;
    if (referenceType === 1) throw new Error("계층형 sidx 는 지원하지 않습니다");

    segments.push({
      start: bytePos,
      end: bytePos + size - 1,
      time: timePos / timescale,
      duration: duration / timescale,
    });
    bytePos += size;
    timePos += duration;
  }

  return { timescale, segments, totalDuration: timePos / timescale };
}

/**
 * [start, end] 초 구간에 걸치는 조각을 **모두** 고른다.
 *
 * 조각은 통째로 받아야 하므로 받는 양은 요청보다 넓다. 파일에 담기는 길이는 그렇지
 * 않다 — 뒤는 샘플 단위로 잘라내고 앞은 편집 목록으로 가리기 때문이다.
 *
 * 전에는 끝에 아주 조금만 걸치는 조각을 버렸다. 그때는 정확히 자를 수 없어서, 0.1초를
 * 담자고 10초짜리 소리 조각을 끌고 오면 파일이 영상보다 한참 길어졌기 때문이다.
 * 지금은 그 0.1초를 버리면 그냥 0.1초가 모자란 파일이 된다(실측: 요청 15.12초에
 * 15.015초에서 끊긴 파일). 그래서 걸치면 무조건 받는다.
 */
export function segmentsForRange(segments, start, end) {
  if (!segments.length) return [];
  const from = Math.min(start, end);
  const to = Math.max(start, end);

  const picked = segments.filter(
    (segment) => segment.time + segment.duration > from && segment.time < to,
  );
  // 요청 구간이 조각 사이에 끼어 아무것도 안 걸리면 가장 가까운 것 하나라도 준다.
  if (!picked.length) {
    const nearest = segments.reduce((best, segment) =>
      Math.abs(segment.time - from) < Math.abs(best.time - from) ? segment : best,
    );
    return [nearest];
  }
  return picked;
}

/** 고른 조각들을 이어붙는 바이트 구간으로 묶는다(요청 수를 줄인다). */
export function mergeRanges(segments, maxBytesPerRequest = 8 * 1024 * 1024) {
  const ranges = [];
  for (const segment of segments) {
    const last = ranges[ranges.length - 1];
    const wouldBe = last ? segment.end - last.start + 1 : 0;
    if (last && last.end + 1 === segment.start && wouldBe <= maxBytesPerRequest) {
      last.end = segment.end;
    } else {
      ranges.push({ start: segment.start, end: segment.end });
    }
  }
  return ranges;
}
