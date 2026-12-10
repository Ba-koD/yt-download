import { concat, makeBox } from "../src/mp4mux.js";

const u32 = (n) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n);
  return bytes;
};

// 실제 코덱 바이트 대신 샘플 번호를 담는다. tfdt, elst, 샘플 표는 실제 fMP4 구조다.
export function liveSegment({
  time, duration = 5, timescale = 90000, count = 5, total = 1024, edit = 0,
  timestamp = true, cto = 0,
}) {
  const mvhd = makeBox("mvhd", u32(0), u32(0), u32(0), u32(1000),
    u32(0), u32(0x10000), new Uint8Array(76), u32(2));
  const tkhd = makeBox("tkhd", u32(0), u32(0), u32(0), u32(1), u32(0), u32(0),
    new Uint8Array(60));
  const mdhd = makeBox("mdhd", u32(0), u32(0), u32(0), u32(timescale), u32(0), u32(0));
  const hdlr = makeBox("hdlr", u32(0), u32(0), new TextEncoder().encode("vide"),
    new Uint8Array(13));
  const stbl = makeBox("stbl", makeBox("stsd", u32(0), u32(0)));
  const edts = edit ? makeBox("edts", makeBox("elst", u32(0), u32(1), u32(0), u32(edit), u32(0x10000))) : new Uint8Array();
  const init = concat([makeBox("ftyp", new TextEncoder().encode("isom")),
    makeBox("moov", mvhd, makeBox("trak", tkhd, edts,
      makeBox("mdia", mdhd, hdlr, makeBox("minf", makeBox("dinf"), stbl))))]);
  const tfhd = makeBox("tfhd", u32(0x020000), u32(1));
  const base = new Uint8Array(8);
  new DataView(base.buffer).setBigUint64(0, BigInt(Math.round(time * timescale + edit - cto)));
  const tfdt = timestamp ? makeBox("tfdt", u32(0x01000000), base) : new Uint8Array();
  const lengths = Array.from({ length: count }, (_, i) =>
    Math.round((i + 1) * duration * timescale / count) - Math.round(i * duration * timescale / count));
  const makeMoof = (size, offset) => makeBox("moof", makeBox("traf", tfhd, tfdt,
    makeBox("trun", u32(0xf01), u32(count), u32(offset), ...lengths.flatMap((len, i) =>
      [u32(len), u32(size), u32(i ? 0x10000 : 0), u32(cto)]))));
  const skeleton = makeMoof(0, 0);
  const size = Math.max(1, Math.floor((total - init.length - skeleton.length - 8) / count));
  const moof = makeMoof(size, skeleton.length + 8);
  const payload = new Uint8Array(Math.max(size * count, total - init.length - moof.length - 8));
  for (let i = 0; i < count; i++) payload.fill(i % 256, i * size, (i + 1) * size);
  return concat([init, moof, makeBox("mdat", payload)]);
}
