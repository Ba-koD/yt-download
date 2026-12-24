// 브라우저 없이 패널(content.js)을 띄워 보는 가짜 유튜브 화면.
//
// 가짜인 것은 화면(DOM)·플레이어·서버 시계뿐이다. 페이지 다리(page-fetch.js)와 패널, 모듈은
// 진짜 소스를 그대로 돌린다. 그래서 "플레이어가 준 값이 칸에 어떤 글자로 뜨는가"를 끝까지 본다.

const source = (name) => Deno.readTextFile(new URL(`../src/${name}`, import.meta.url));

class FakeNode extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.style = {
      setProperty(key, value) {
        this[key] = value;
      },
    };
    this.className = "";
    this.textContent = "";
    this.value = "";
    this.title = "";
  }

  get classList() {
    const read = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const edit = (change) => {
      const names = read();
      change(names);
      this.className = [...names].join(" ");
    };
    return {
      add: (name) => edit((names) => names.add(name)),
      remove: (name) => edit((names) => names.delete(name)),
      contains: (name) => read().has(name),
      toggle: (name, on = !read().has(name)) => edit((names) => (on ? names.add(name) : names.delete(name))),
    };
  }

  get isConnected() {
    return this.tagName === "HTML" || Boolean(this.parentElement?.isConnected);
  }

  get options() {
    return this.children;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!(node instanceof FakeNode)) continue;
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }

  remove() {
    const siblings = this.parentElement?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  // 쓰는 고르기는 `.클래스` 하나뿐이다.
  querySelectorAll(selector) {
    const name = selector.replace(/^\./, "");
    return this.children.flatMap((child) => [
      ...(child.classList.contains(name) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 920, bottom: 200, width: 920, height: 200 };
  }

  setAttribute(key, value) {
    this[key] = value;
  }

  scrollIntoView() {}
}

/** 60fps 영상. 자리를 옮기면 그 시각을 담은 장이 그려진다. 옮기는 중에 또 옮기면 앞의 것은 버린다. */
class FakeVideo extends FakeNode {
  #at = 0;
  #seeks = 0;
  #waiting = [];

  constructor(at) {
    super("video");
    this.#at = at;
    this.paused = true;
  }

  get currentTime() {
    return this.#at;
  }

  set currentTime(seconds) {
    this.#at = seconds;
    this.#seeks += 1;
    const seek = this.#seeks;
    queueMicrotask(() => {
      if (seek !== this.#seeks) return;
      const mediaTime = Math.floor(seconds * 60 + 1e-6) / 60;
      for (const seen of this.#waiting.splice(0)) seen(0, { mediaTime });
      this.dispatchEvent(new Event("seeked"));
    });
  }

  requestVideoFrameCallback(seen) {
    this.#waiting.push(seen);
  }
}

const settle = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 영상 화면을 열고 북마클릿처럼 패널을 편다.
 *
 * @param at 재생 위치(패널 시각). `end` 는 받을 수 있는 끝.
 * @param zero 라이브면 방송 0초를 유튜브가 받은 시각(서버 시계, 유닉스 초). 일반 영상이면 없다.
 * @param offset 플레이어의 offset(오래 이어진 라이브).
 * @param fast 이 컴퓨터 시계가 서버보다 빠른 만큼(초).
 * @param serverDown 서버에 시각을 물을 수 없는 상태.
 * @param storage localStorage 에 들어 있던 것. 닫았다 다시 열 때 그대로 넘기면 새로고침이 된다.
 */
export async function openPanel({
  videoId, at, end, zero = null, offset = 0, fast = 0, serverDown = false, storage = {},
}) {
  const video = new FakeVideo(at);
  let playing = { zero, offset, end };
  const player = {
    getProgressState: () => ({
      current: video.currentTime + playing.offset,
      offset: playing.offset,
      seekableStart: playing.offset,
      seekableEnd: playing.end + playing.offset,
      ingestionTime: playing.zero === null ? null : playing.zero + playing.offset + video.currentTime,
    }),
  };

  const root = new FakeNode("html");
  const body = new FakeNode("body");
  root.append(body);
  const document = Object.assign(new EventTarget(), {
    documentElement: root,
    body,
    activeElement: null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    querySelector(selector) {
      if (selector === "#movie_player") return player;
      if (selector === "video" || selector === ".html5-main-video") return video;
      return null;
    },
  });

  const url = new URL(`/watch?v=${videoId}`, "https://www.youtube.com");
  const window = Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 800 });
  window.postMessage = (data) =>
    queueMicrotask(() => window.dispatchEvent(Object.assign(new Event("message"), { data, source: window })));

  // 서버 시계는 이 컴퓨터보다 `fast` 초 늦다. 진짜처럼 `Date` 에 초 단위로 버려 적는다.
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (target) => {
    asked.push(String(target));
    if (serverDown) throw new TypeError("Failed to fetch");
    const date = new Date(Math.floor(Date.now() / 1000 - fast) * 1000).toUTCString();
    return new Response(null, { status: 204, headers: { date } });
  };

  const names = ["download.js", "innertube.js", "net.js", "nsig.js", "store.js", "saved-time.js", "wall-clock.js"];
  const modules = Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await import(`../src/${name}`)])),
  );
  window.__ytdlModules = {
    ...modules,
    "net.js": { ...modules["net.js"], pageTransport: () => modules["net.js"].pageTransport(window) },
    "download.js": {
      ...modules["download.js"],
      getFormats: async () => ({
        title: "시험 영상",
        video: [{ itag: 299, mimeType: "video/mp4", qualityLabel: "1080p60", fps: 60, codec: "avc1" }],
        audio: [{ itag: 140, mimeType: "audio/mp4", bitrate: 128000, codec: "mp4a" }],
      }),
    },
  };

  const globals = {
    window,
    document,
    location: url,
    localStorage: {
      getItem: (key) => storage[key] ?? null,
      setItem: (key, value) => {
        storage[key] = String(value);
      },
    },
    requestAnimationFrame: (run) => setTimeout(run, 16),
    cancelAnimationFrame: clearTimeout,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({}),
    console: { ...console, info() {} },
  };
  for (const name of ["page-fetch.js", "content.js"]) {
    new Function(...Object.keys(globals), await source(name))(...Object.values(globals));
  }

  const find = (name) => root.querySelector(`.${name}`);
  const input = (which) => root.querySelectorAll(".ytdl-time").find((node) => node.dataset.time === which);
  return {
    video,
    storage,
    asked,
    /** 머리줄 시계. `지금 / 끝`. 패널이 아직 안 떴으면 빈 글자다. */
    head: () => ({ now: find("ytdl-now")?.value ?? "", end: find("ytdl-total")?.textContent ?? "" }),
    range: () => ({ start: input("start").value, end: input("end").value }),
    async type(which, text) {
      input(which).value = text;
      input(which).dispatchEvent(new Event("change"));
      await settle(300);
    },
    /**
     * 새로고침 없이 다른 영상으로 옮긴다. 주소가 먼저 바뀌고, 플레이어는 `lag`(ms) 동안
     * 이전 영상의 값을 계속 준다(실측 1초쯤). 플레이어까지 바뀐 뒤에 돌아온다.
     */
    async go(next, lag) {
      url.searchParams.set("v", next.videoId);
      await settle(lag);
      playing = { zero: next.zero ?? null, offset: next.offset ?? 0, end: next.end };
      video.currentTime = next.at;
    },
    /** `ready` 가 참이 될 때까지 기다린다. 패널은 재생 상태를 0.4초마다 받는다. */
    async until(ready, limit = 5000) {
      const since = Date.now();
      while (!ready()) {
        if (Date.now() - since > limit) throw new Error(`기다려도 안 됨: ${JSON.stringify(this.head())}`);
        await settle(50);
      }
    },
    settle,
    async close() {
      window.__ytdlTeardown?.();
      window.__ytdlPageTeardown?.();
      await settle(20);
      globalThis.fetch = realFetch;
    },
  };
}
