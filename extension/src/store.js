// 받은 조각을 디스크(OPFS)에 쌓아 두는 곳.
//
// 왜: 전에는 조각 전부와 완성본까지 메모리에 들고 있었다. 4K 로 긴 구간을 받으면
// GB 단위로 부풀고, 탭이 닫히면 받은 것이 전부 사라졌다. OPFS(youtube.com 오리진의
// 전용 디스크 저장소)에 조각을 흘려 쓰면 메모리에는 한 번에 조각 하나 크기만 남고,
// 탭이 죽어도 조각이 살아 있어 같은 구간을 다시 받으면 없는 것만 마저 받는다(이어받기).
//
// 이름 규칙이 곧 색인이다. 일반 영상은 `s<시작바이트>-<끝바이트>`(파일의 색인이 정한 조각
// 경계라 세션이 바뀌어도 같다), 라이브는 `q<조각번호>`. 목록 파일을 따로 두지 않으므로
// 목록과 실제 파일이 어긋날 일이 없다. 쓰다 만 파일도 없다 — OPFS 의 createWritable 은
// close() 때에야 원자적으로 자리를 잡는다. 파일이 보이면 완성된 것이다.
//
// 얼마나 쌓이나: 받는 동안 조각(구간 크기만큼) + 조립된 완성본(구간 크기만큼)이 잠깐
// 함께 있다. 조각은 저장이 끝나면 곧바로 지우고, 완성본과 남은 찌꺼기는 이틀 지나면
// 지운다(cleanup). 상한은 우리가 정하지 않는다 — 브라우저의 오리진 할당량이 이미 있고,
// 여유가 모자라 보이면 시작 전에 알려줄 수 있도록 remaining() 만 제공한다.

const ROOT = "ytdl-media";
const STAMP = "stamp";
// 완성본은 **구간마다 따로** 둔다. 한 칸만 두면 다음 구간을 받을 때 앞 구간이 지워져,
// 여러 구간을 받아 놓고도 마지막 것 하나만 다시 꺼낼 수 있었다.
const OUTPUT = (key) => `out-${key || "last"}.mp4`;
// 저장할 때 쓴 파일 이름. 완성본 옆에 적어 둬야 나중에 그대로 다시 내줄 수 있다.
const OUTNAME = (key) => `out-${key || "last"}.name`;
const OLD_OUTPUT = "out.mp4"; // 예전 판이 남긴 것. 읽기만 한다.

/** 같은 시각의 다른 포맷이나, 시작만 같은 서로 다른 묶음이 완성본을 덮어쓰지 않게 한다. */
export async function outputKey(video, audio, clips, offset) {
  const spans = clips.map(({ start, end }) => [start + offset, end + offset]);
  // 구간이 많아도 파일 이름 길이가 일정하도록 한다. 주소·제목·인증 정보는 쓰지 않는다.
  const data = JSON.stringify([video?.id, audio?.id, spans]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** OPFS 를 쓸 수 있는 곳인가. 아니면 메모리 저장소로 대신한다(이어받기만 없어진다). */
export async function diskAvailable() {
  try {
    if (!navigator.storage?.getDirectory) return false;
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

/** 브라우저가 알려주는 남은 저장 공간(바이트). 모르면 Infinity(막지 않는다). */
export async function remaining() {
  try {
    const { usage, quota } = await navigator.storage.estimate();
    if (!Number.isFinite(usage) || !Number.isFinite(quota)) return Infinity;
    return Math.max(0, quota - usage);
  } catch {
    return Infinity;
  }
}

async function dir(parent, name, create) {
  try {
    return await parent.getDirectoryHandle(name, { create });
  } catch {
    return null;
  }
}

async function readFileIn(parent, name) {
  const handle = await parent.getFileHandle(name);
  const file = await handle.getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function writeFileIn(parent, name, bytes) {
  const handle = await parent.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close(); // 여기서야 파일이 자리를 잡는다(원자적)
}

/**
 * 한 영상의 저장소. 트랙(포맷)별 조각 통과 완성본 자리를 준다.
 *
 * 열 때 시각 도장을 찍어 둔다 — cleanup 이 "요즘 쓴 것"을 알아보는 근거다.
 */
export async function openDisk(videoId) {
  const opfs = await navigator.storage.getDirectory();
  const root = await dir(opfs, ROOT, true);
  const home = await dir(root, videoId, true);
  await writeFileIn(home, STAMP, new TextEncoder().encode(String(Date.now())));

  return {
    kind: "disk",

    /** 트랙 하나의 조각 통. 이름 → 바이트. `id` 는 포맷의 id(innertube.js)다. */
    async track(id) {
      const box = await dir(home, String(id), true);
      // 있는 조각 이름을 한 번에 읽어 둔다. 조각이 수백 개라도 목록은 값싸다.
      const names = new Set();
      for await (const name of box.keys()) names.add(name);
      return {
        has: (name) => names.has(name),
        read: (name) => readFileIn(box, name),
        // 조각 크기만 알아본다(내용은 안 읽는다). 이어받은 조각을 용량 어림에 넣는 데 쓴다.
        async size(name) {
          try {
            return (await (await box.getFileHandle(name)).getFile()).size;
          } catch {
            return 0;
          }
        },
        async write(name, bytes) {
          await writeFileIn(box, name, bytes);
          names.add(name);
        },
      };
    },

    /**
     * 완성본을 흘려 쓸 자리. close() 가 디스크 기반 File 을 돌려준다(메모리에 안 올라온다).
     * `key` 는 구간을 가리킨다 — 구간마다 파일이 따로 남는다.
     */
    async output(key) {
      const handle = await home.getFileHandle(OUTPUT(key), { create: true });
      const writable = await handle.createWritable(); // 기존 내용은 지워진다
      return {
        write: (bytes) => writable.write(bytes),
        async close() {
          await writable.close();
          return handle.getFile();
        },
        abort: () => writable.abort().catch(() => {}),
      };
    },

    /** 저장할 때 쓴 이름을 적어 둔다. 나중에 "저장"을 다시 눌러도 같은 이름으로 나간다. */
    async rememberName(key, text) {
      await writeFileIn(home, OUTNAME(key), new TextEncoder().encode(String(text)));
    },

    /** 저장까지 끝났으면 조각은 더 필요 없다. 완성본(out.mp4)은 브라우저가 아직
     *  내려받기로 옮기는 중일 수 있어 여기서 지우지 않는다 — cleanup 몫이다. */
    clearChunks: () => clearChunksIn(home),
  };
}

async function clearChunksIn(home) {
  for await (const [name, handle] of home.entries()) {
    if (handle.kind === "directory") await home.removeEntry(name, { recursive: true });
  }
}

/** 보관함의 조각 한 줄만 지운다. 같은 영상의 완성본과 파일명은 그대로 둔다. */
export async function discardChunks(videoId) {
  const root = await dir(await navigator.storage.getDirectory(), ROOT, false);
  const home = root && await dir(root, videoId, false);
  if (home) await clearChunksIn(home);
}

/** 이어받을 것이 남아 있는지(조각이 하나라도 있는지). 알림 문구를 고르는 데만 쓴다. */
export async function hasLeftovers(videoId) {
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    const home = root && (await dir(root, videoId, false));
    if (!home) return false;
    for await (const [, handle] of home.entries()) {
      if (handle.kind === "directory") return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 보관함에 표시할 완성본과 남은 조각을 영상별로 읽는다.
 *
 * 크기까지 재는 이유 — 몇 MB 가 눌러앉아 있는지 보이지 않으면 지울 마음이 안 생긴다.
 * 파일 수가 많을 수 있어 크기는 조각 파일만 더한다(완성본은 세지 않는다).
 */
export async function listLeftovers() {
  const out = [];
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    if (!root) return out;
    for await (const [videoId, home] of root.entries()) {
      if (home.kind !== "directory") continue;
      let bytes = 0;
      let chunks = 0;
      let stamped = 0;
      try {
        const raw = await readFileIn(home, STAMP);
        stamped = Number(new TextDecoder().decode(raw)) || 0;
      } catch {
        // 도장이 없으면 0 으로 둔다
      }
      // 조립까지 끝난 파일들. 저장을 취소했어도 여기 그대로 있다 — 구간마다 하나씩이다.
      const outputs = [];
      for await (const [name, box] of home.entries()) {
        if (box.kind === "file") {
          const 완성본 = name === OLD_OUTPUT || (name.startsWith("out-") && name.endsWith(".mp4"));
          if (!완성본) continue;
          const key = name === OLD_OUTPUT ? "" : name.slice(4, -4);
          let label = "";
          try {
            label = new TextDecoder().decode(await readFileIn(home, OUTNAME(key)));
          } catch {
            // 이름을 안 적어둔 옛 것이면 부르는 쪽이 알아서 짓는다
          }
          try {
            outputs.push({ key, name: label, bytes: (await box.getFile()).size });
          } catch {
            // 읽을 수 없으면 없는 것으로 친다
          }
          continue;
        }
        if (box.kind !== "directory") continue;
        for await (const [, file] of box.entries()) {
          if (file.kind !== "file") continue;
          try {
            bytes += (await file.getFile()).size;
            chunks += 1;
          } catch {
            // 읽다 만 파일은 건너뛴다
          }
        }
      }
      if (chunks || outputs.length) out.push({ videoId, bytes, chunks, outputs, usedAt: stamped });
    }
  } catch (error) {
    // 파일 목록을 읽다 실패한 경우에는 불완전한 목록을 비우지 못하게 한다.
    if (typeof navigator.storage?.getDirectory === "function") throw error;
  }
  return out.sort((a, b) => b.usedAt - a.usedAt);
}

/**
 * 조립까지 끝난 파일을 그대로 꺼낸다.
 *
 * 저장 대화상자에서 취소했더라도 완성본은 여기 남아 있다. 다시 받을 것도, 다시 합칠
 * 것도 없이 이걸 그대로 내주면 된다.
 */
export async function readOutput(videoId, key) {
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    const home = root && (await dir(root, videoId, false));
    if (!home) return null;
    const name = key === "" ? OLD_OUTPUT : OUTPUT(key);
    return await (await home.getFileHandle(name)).getFile();
  } catch {
    return null;
  }
}

/** 완성본 하나만 지운다(그 구간 것만). 조각은 그대로 둔다. */
export async function discardOutput(videoId, key) {
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    const home = root && (await dir(root, videoId, false));
    if (!home) return;
    await home.removeEntry(key === "" ? OLD_OUTPUT : OUTPUT(key)).catch(() => {});
    await home.removeEntry(OUTNAME(key)).catch(() => {});
  } catch {
    // 지울 것이 없으면 그대로 둔다
  }
}

/** 이 영상의 저장소를 통째로 지운다(받다 만 조각 버리기). */
export async function discard(videoId) {
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    await root?.removeEntry(videoId, { recursive: true });
  } catch {
    // 지울 것이 없거나 디스크가 없는 곳이면 그대로 둔다
  }
}

/** 오래 안 쓴 영상 폴더를 지운다. 그만둔 이어받기와 완성본 찌꺼기가 디스크에 눌러앉지 않게. */
export async function cleanup(maxAgeMs = 2 * 24 * 3600 * 1000) {
  try {
    const opfs = await navigator.storage.getDirectory();
    const root = await dir(opfs, ROOT, false);
    if (!root) return;
    const now = Date.now();
    for await (const [name, handle] of root.entries()) {
      if (handle.kind !== "directory") continue;
      let stamped = 0;
      try {
        const bytes = await readFileIn(handle, STAMP);
        stamped = Number(new TextDecoder().decode(bytes)) || 0;
      } catch {
        // 도장이 없으면 옛 것으로 본다
      }
      if (now - stamped >= maxAgeMs) {
        await root.removeEntry(name, { recursive: true }).catch(() => {});
      }
    }
  } catch {
    // 청소는 못 해도 받는 일은 계속돼야 한다
  }
}

/**
 * OPFS 가 없을 때의 대체 저장소. 모양은 같고 자리만 메모리다.
 * 이어받기는 안 되지만(탭이 죽으면 함께 사라진다) 받는 일 자체는 그대로 된다.
 * 시험(deno)에서도 이것을 쓴다.
 */
export function openMemory() {
  const tracks = new Map();
  return {
    kind: "memory",
    // 메모리에는 남길 자리가 없다. 모양만 맞춰 둔다.
    async rememberName() {},
    async track(id) {
      if (!tracks.has(id)) tracks.set(id, new Map());
      const box = tracks.get(id);
      return {
        has: (name) => box.has(name),
        read: async (name) => box.get(name),
        size: async (name) => box.get(name)?.length || 0,
        write: async (name, bytes) => {
          box.set(name, bytes);
        },
      };
    },
    async output() {
      const parts = [];
      return {
        write: async (bytes) => {
          parts.push(bytes);
        },
        close: async () => new Blob(parts, { type: "video/mp4" }),
        abort: () => {},
      };
    },
    async clearChunks() {
      tracks.clear();
    },
  };
}

/** 쓸 수 있는 가장 좋은 저장소를 연다. */
export async function openBest(videoId) {
  if (await diskAvailable()) {
    try {
      return await openDisk(videoId);
    } catch {
      // 디스크가 갑자기 안 열려도 받는 일은 계속돼야 한다
    }
  }
  return openMemory();
}
