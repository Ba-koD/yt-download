// 유튜브 페이지 안에서 도는 다리(page-fetch.js)가 토큰과 세션 값을 제대로 얻어 오는지 확인한다.
//   deno test --allow-read extension/test/
import { assertEquals, assertRejects } from "jsr:@std/assert@1";

import { pageTransport } from "../src/net.js";

const TIMEOUT = 300;

/** 다리를 가짜 페이지에 놓고 확장 쪽 통로로 말을 건다. 다리가 쉬는 시간은 100배로 줄인다. */
async function withPage(globals, work) {
  const window = Object.assign(new EventTarget(), globals);
  window.top = window;
  window.postMessage = (data) =>
    queueMicrotask(() => window.dispatchEvent(Object.assign(new Event("message"), { data, source: window })));
  const source = await Deno.readTextFile(new URL("../src/page-fetch.js", import.meta.url));
  new Function("window", "setTimeout", source)(window, (done, ms) => setTimeout(done, ms / 100));
  const mint = async (binding) => (await page.ask({ binding }, "pot")).token;
  const page = pageTransport(window, TIMEOUT);
  try {
    await work({ window, page, mint });
  } finally {
    window.__ytdlPageTeardown();
    // 통로가 건 시계가 다 끝날 때까지 기다린다.
    await new Promise((done) => setTimeout(done, TIMEOUT + 10));
  }
}

/** 발급기. `answers` 를 차례로 주고, 다 떨어지면 묶은 값을 적은 토큰을 준다. */
const minter = (...answers) => ({ wpc: () => Promise.resolve({
  mws: ({ c, mc, me }) => Promise.resolve(answers.length ? answers.shift() : `${c}/${mc}/${me}`),
}) });

Deno.test("토큰은 시킨 값에 그대로 묶는다", async () => {
  await withPage({ "havuokmhhs-0": { bevasrs: minter() } }, async ({ mint }) => {
    for (const binding of ["VISITOR%3D%3D", "aqz-KE-bpKQ"]) assertEquals(await mint(binding), `${binding}/false/false`);
  });
});

Deno.test("발급기의 이름이 바뀌어도, 읽으면 터지는 칸이 있어도 모양으로 찾는다", async () => {
  const trap = Object.defineProperty({}, "boom", { enumerable: true, get() {
    throw new Error("보안 오류");
  } });
  for (const name of ["havuokmhhs-rDcaa9_x", "zzQ1"]) {
    const box = Object.defineProperty({ empty: null, bevasrs: minter() }, "boom", Object.getOwnPropertyDescriptor(trap, "boom"));
    const globals = Object.defineProperty({ aaa: trap, bbb: { wpc: 1 }, [name]: box }, "ccc", { enumerable: true, value: null });
    await withPage(globals, async ({ mint }) => assertEquals(await mint("v"), "v/false/false"));
  }
});

Deno.test("페이지가 덜 떠서 발급기가 없거나 덜 덥혀졌으면 조금 기다렸다 만든다", async () => {
  // 유튜브 자신도 10초까지 기다린다. 한 번 보고 그만두면 앞 60초만 받힌다.
  await withPage({}, async ({ window, mint }) => {
    setTimeout(() => {
      window["havuokmhhs-late"] = { bevasrs: minter("backoff", "", "backoff") };
    }, 8);
    assertEquals(await mint("v"), "v/false/false");
  });
});

Deno.test("끝내 못 만들면 까닭을 말한다", async () => {
  await withPage({}, async ({ mint }) => {
    await assertRejects(() => mint("v"), Error, "토큰 발급기를 찾지 못했습니다");
  });
  await withPage({ x: { y: minter(...new Array(50).fill("backoff")) } }, async ({ mint }) => {
    await assertRejects(() => mint("v"), Error, "토큰 발급기가 준비되지 않았습니다");
  });
});

Deno.test("유튜브에 물을 때 적을 값을 페이지에서 읽고, 모르면 비워 둔다", async () => {
  const read = async (ytcfg) => {
    let got;
    await withPage({ ytcfg }, async ({ page }) => {
      const { sts, visitor } = await page.ask({}, "session");
      got = [sts, visitor];
    });
    return got;
  };
  const known = { STS: "20690", INNERTUBE_CONTEXT: { client: { visitorData: "VISITOR%3D%3D" } } };
  assertEquals(await read({ get: (key) => known[key] }), [20690, "VISITOR%3D%3D"]);
  assertEquals(await read({ get: () => undefined }), [undefined, undefined]);
  assertEquals(await read(undefined), [undefined, undefined]);
});
