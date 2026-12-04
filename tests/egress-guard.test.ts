import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { test } from "node:test";

import {
  EgressGuardError,
  isCloudMetadataAddress,
  isPublicAddress,
  parsePrivateEgressHosts,
  resolveEgressTarget,
  validateEgressUrl,
} from "../src/server/egress-guard.ts";
import { buildGuardedCurlArgs, createHttp } from "../src/server/http.ts";
import { createGenericProvider } from "../src/server/external/generic.ts";
import { pansouProvider } from "../src/server/external/pansou.ts";
import { safeHitUrl, safeOutboundUrl, safeUrl } from "../src/server/external/types.ts";

test("Slice 1a: 地址分类拦截私网/保留/特殊 IPv4 与 IPv6，并放行公网地址", () => {
  for (const pub of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(pub), true, `公网地址应放行: ${pub}`);
  }
  for (const priv of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.17.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "2001:db8::1",
    "not-an-ip",
  ]) {
    assert.equal(isPublicAddress(priv), false, `私网或保留地址必须拦截: ${priv}`);
  }
});

test("Slice 1b: 云端元数据地址（IPv4/IPv6/映射形式）在任何白名单或 allowPrivate 下均永久硬封锁", async () => {
  for (const metaIp of [
    "169.254.169.254",
    "fd00:ec2::254",
    "fd00:0ec2:0:0::0254",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:a9fe:a9fe",
  ]) {
    assert.equal(isCloudMetadataAddress(metaIp), true, `应识别为云端元数据地址: ${metaIp}`);
  }
  assert.equal(isCloudMetadataAddress("127.0.0.1"), false);
  assert.equal(isCloudMetadataAddress("169.254.169.253"), false);

  const permissivePolicy = {
    allowPrivate: true,
    allowPrivateHosts: [
      "169.254.169.254",
      "169.254.169.254:80",
      "[fd00:ec2::254]",
      "[::ffff:169.254.169.254]",
      "metadata.google.internal",
      "rebind-meta.internal",
    ],
    trustedUrls: ["http://169.254.169.254", "http://[fd00:ec2::254]"],
  };

  for (const raw of [
    "http://169.254.169.254/latest/meta-data/",
    "http://2852039166/latest/meta-data/",
    "http://0xa9fea9fe/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[fd00:0ec2::0254]/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.google.internal./computeMetadata/v1/",
  ]) {
    assert.throws(
      () => validateEgressUrl(raw, permissivePolicy),
      (err) => err instanceof EgressGuardError && /元数据|metadata/i.test(err.message),
      `即使全开白名单也必须硬封锁元数据 URL: ${raw}`,
    );
  }

  for (const resolved of [
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }],
    [{ address: "fd00:ec2::254", family: 6 }],
    [{ address: "::ffff:169.254.169.254", family: 6 }],
  ]) {
    const resolver = (async () => resolved) as unknown as typeof lookup;
    await assert.rejects(
      resolveEgressTarget("http://rebind-meta.internal/api", { ...permissivePolicy, resolver }),
      (err) => err instanceof EgressGuardError && /元数据|metadata/i.test(err.message),
      `DNS 解析到云端元数据地址必须硬封锁: ${JSON.stringify(resolved)}`,
    );
  }
});

test("Slice 1c: 默认拦截非 http(s)、凭据、整数/十六进制 IP、尾部点 localhost 及私网解析", async () => {
  for (const raw of [
    "file:///etc/passwd",
    "gopher://127.0.0.1:6379/",
    "magnet:?xt=urn:btih:0123456789abcdef",
    "ed2k://|file|a.zip|123|abc|/",
    "javascript:alert(1)",
    "http://user:pass@example.com/",
    "http://localhost/",
    "http://localhost./",
    "http://sub.localhost/",
    "http://printer.local./",
    "http://127.0.0.1:8888/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://127.1/",
    "http://10.0.0.5/",
    "http://172.17.0.1:18790/",
    "http://192.168.1.1/",
    "http://[::1]:8080/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
  ]) {
    assert.throws(
      () => validateEgressUrl(raw, { allowPrivateHosts: [] }),
      (err) => err instanceof EgressGuardError,
      `默认必须拦截: ${raw}`,
    );
  }

  const mixedDns = (async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.2", family: 4 },
  ]) as unknown as typeof lookup;
  await assert.rejects(
    resolveEgressTarget("https://dual-dns.example/feed", { allowPrivateHosts: [], resolver: mixedDns }),
    (err) => err instanceof EgressGuardError && /内网/.test(err.message),
  );
});

test("Slice 1d: PRIVATE_EGRESS_HOSTS 契约支持 host 与 host:port，拒绝通配符，命中后标记 bypassProxy=true", async () => {
  const parsed = parsePrivateEgressHosts([
    "127.0.0.1",
    "pansou:8888",
    "searxng:8080",
    "[::1]:9000",
    "LOCALHOST",
    "*",
    "*.local",
    "bad/path",
    "bad:99999",
  ]);
  assert.equal(parsed.length, 5, "通配符、路径与非法端口条目应被安全忽略");

  const policy = { allowPrivateHosts: ["127.0.0.1", "pansou:8888", "[::1]:9000"] };

  // host-only 放行任意端口并标记绕过代理
  const t1 = await resolveEgressTarget("http://127.0.0.1:54321/api", policy);
  assert.equal(t1.address, "127.0.0.1");
  assert.equal(t1.port, 54321);
  assert.equal(t1.bypassProxy, true);

  // host:port 仅放行精确端口
  const pansouResolver = (async () => [{ address: "172.18.0.5", family: 4 }]) as unknown as typeof lookup;
  const t2 = await resolveEgressTarget("http://pansou:8888/api/search", { ...policy, resolver: pansouResolver });
  assert.equal(t2.address, "172.18.0.5");
  assert.equal(t2.bypassProxy, true);

  await assert.rejects(
    resolveEgressTarget("http://pansou:9999/api/search", { ...policy, resolver: pansouResolver }),
    EgressGuardError,
    "未匹配端口的私网目标必须拦截",
  );

  // IPv6 host:port
  const t3 = await resolveEgressTarget("http://[::1]:9000/health", policy);
  assert.equal(t3.address, "::1");
  assert.equal(t3.family, 6);
  assert.equal(t3.bypassProxy, true);

  await assert.rejects(
    resolveEgressTarget("http://[::1]:9001/health", policy),
    EgressGuardError,
  );

  // 未在白名单的外部域名即使解析到白名单中的 127.0.0.1 也必须拦截（防域名重绑定借壳）
  const evilResolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
  await assert.rejects(
    resolveEgressTarget("http://evil.example:8888/", { ...policy, resolver: evilResolver }),
    EgressGuardError,
  );

  // 普通公网地址不绕过代理
  const pubResolver = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof lookup;
  const pubTarget = await resolveEgressTarget("https://example.com/feed.xml", { ...policy, resolver: pubResolver });
  assert.equal(pubTarget.address, "93.184.216.34");
  assert.equal(pubTarget.bypassProxy, false);
});

test("Slice 3a: buildGuardedCurlArgs 强制 --proto、--resolve、禁 -L，并在绕过代理时加 --noproxy 且不传 -x", () => {
  const directArgs = buildGuardedCurlArgs(
    {
      url: new URL("http://pansou:8888/api/search"),
      hostname: "pansou",
      port: 8888,
      allowlisted: true,
      address: "172.18.0.5",
      family: 4,
      bypassProxy: true,
    },
    {},
    5000,
    "http://proxy.internal:7890",
    "TestUA/1.0",
  );
  assert.equal(directArgs.includes("-L"), false, "受守卫 curl 不得开启自动重定向 -L");
  assert.equal(directArgs.includes("-x"), false, "命中私网白名单时不得传 -x 代理");
  assert.equal(directArgs[directArgs.indexOf("--proto") + 1], "=http,https");
  assert.equal(directArgs[directArgs.indexOf("--resolve") + 1], "pansou:8888:172.18.0.5");
  assert.equal(directArgs[directArgs.indexOf("--noproxy") + 1], "*");

  const proxiedArgs = buildGuardedCurlArgs(
    {
      url: new URL("https://api.example.com/v1"),
      hostname: "api.example.com",
      port: 443,
      allowlisted: false,
      address: "2606:4700:4700::1111",
      family: 6,
      bypassProxy: false,
    },
    {},
    5000,
    "http://proxy.internal:7890",
    "TestUA/1.0",
  );
  assert.equal(proxiedArgs.includes("-L"), false);
  assert.equal(proxiedArgs.includes("--noproxy"), false);
  assert.equal(proxiedArgs[proxiedArgs.indexOf("-x") + 1], "http://proxy.internal:7890");
  assert.equal(proxiedArgs[proxiedArgs.indexOf("--resolve") + 1], "api.example.com:443:[2606:4700:4700::1111]");
});

for (const transport of ["node", "curl"] as const) {
  test(`Slice 3b (${transport}): DNS 固定、多跳 3xx 逐跳重验、跨源剥离凭据、代理绕过与私网拦截对称生效`, async () => {
    const received: { path: string; host: string; auth: string | undefined; cookie: string | undefined }[] = [];
    const targetServer = createServer((req, res) => {
      const path = req.url ?? "/";
      received.push({
        path,
        host: String(req.headers.host ?? ""),
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
      });
      if (path === "/hop1") {
        res.writeHead(302, { location: "/hop2" });
        res.end();
        return;
      }
      if (path === "/hop2") {
        res.writeHead(302, { location: "/final" });
        res.end();
        return;
      }
      if (path === "/to-cross-origin") {
        const port = (targetServer.address() as { port: number }).port;
        res.writeHead(302, { location: `http://sibling.internal:${port}/final` });
        res.end();
        return;
      }
      if (path === "/to-private") {
        const port = (targetServer.address() as { port: number }).port;
        res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      if (path === "/to-metadata") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (path === "/to-file") {
        res.writeHead(302, { location: "file:///etc/passwd" });
        res.end();
        return;
      }
      if (path.startsWith("/loop/")) {
        const n = Number(path.slice(6));
        res.writeHead(302, { location: `/loop/${n + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path, host: req.headers.host }));
    });

    let proxyHits = 0;
    const proxyServer = createServer((_req, res) => {
      proxyHits += 1;
      res.writeHead(502);
      res.end("proxy should have been bypassed");
    });

    await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
    const port = (targetServer.address() as { port: number }).port;
    const proxyPort = (proxyServer.address() as { port: number }).port;

    const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;

    try {
      // 1) 未入白名单的域名解析到 127.0.0.1：拦截且零请求打到目标服
      const deniedHttp = createHttp({
        gapMs: 0,
        transport,
        egressGuard: { allowPrivateHosts: [], resolver },
      });
      await assert.rejects(
        deniedHttp.raw(`http://pinned.internal:${port}/secret`),
        EgressGuardError,
      );
      assert.equal(received.length, 0, "未放行时不得建立任何底层连接");

      // 2) 命中 PRIVATE_EGRESS_HOSTS：DNS 固定、保留 Host、绕过 HTTP_PROXY 直连、允许合法多跳
      const allowedHttp = createHttp({
        gapMs: 0,
        proxy: `http://127.0.0.1:${proxyPort}`,
        transport,
        egressGuard: {
          allowPrivateHosts: [`pinned.internal:${port}`, `sibling.internal:${port}`],
          resolver,
        },
      });

      const okRes = await allowedHttp.json<{ ok: boolean; path: string; host: string }>(
        `http://pinned.internal:${port}/hop1`,
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.data.path, "/final");
      assert.equal(okRes.data.host, `pinned.internal:${port}`);
      assert.equal(proxyHits, 0, "命中 PRIVATE_EGRESS_HOSTS 必须自动绕过代理直连");

      // 3) 跨源重定向必须剥离 authorization 与 cookie 头
      received.length = 0;
      const crossRes = await allowedHttp.raw(`http://pinned.internal:${port}/to-cross-origin`, {
        headers: { authorization: "Bearer top-secret", cookie: "sid=secret" },
      });
      assert.equal(crossRes.status, 200);
      assert.equal(received.length, 2);
      assert.equal(received[0]!.auth, "Bearer top-secret");
      assert.equal(received[1]!.host, `sibling.internal:${port}`);
      assert.equal(received[1]!.auth, undefined, "跨源重定向后必须丢弃 authorization 头");
      assert.equal(received[1]!.cookie, undefined, "跨源重定向后必须丢弃 cookie 头");

      // 4) 重定向至未放行的 127.0.0.1 / 云端元数据 / file:// 必须拦截且不触达 /secret
      received.length = 0;
      await assert.rejects(allowedHttp.raw(`http://pinned.internal:${port}/to-private`), EgressGuardError);
      await assert.rejects(allowedHttp.raw(`http://pinned.internal:${port}/to-metadata`), EgressGuardError);
      await assert.rejects(allowedHttp.raw(`http://pinned.internal:${port}/to-file`), EgressGuardError);
      assert.equal(received.some((r) => r.path === "/secret"), false, "重定向至未放行私网目标时严禁发出第二跳请求");

      // 5) 超过 5 跳重定向必须拦截
      await assert.rejects(allowedHttp.raw(`http://pinned.internal:${port}/loop/0`), /重定向/);
    } finally {
      targetServer.closeAllConnections();
      proxyServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => targetServer.close(() => r())),
        new Promise<void>((r) => proxyServer.close(() => r())),
      ]);
    }
  });
}

test("Slice 4: 外呼 URL 仅放行 http(s)，External Hit 展示链接保留 magnet:/ed2k:", async () => {
  assert.equal(safeOutboundUrl("https://api.example.com/search?q=1"), "https://api.example.com/search?q=1");
  assert.equal(safeOutboundUrl("http://pansou:8888/api/search"), "http://pansou:8888/api/search");
  assert.equal(safeOutboundUrl("magnet:?xt=urn:btih:0123456789abcdef"), "");
  assert.equal(safeOutboundUrl("ed2k://|file|a.iso|100|abcdef|/"), "");
  assert.equal(safeOutboundUrl("file:///etc/passwd"), "");
  assert.equal(safeOutboundUrl("http://user:pass@example.com/"), "");

  assert.equal(safeHitUrl("magnet:?xt=urn:btih:0123456789abcdef"), "magnet:?xt=urn:btih:0123456789abcdef");
  assert.equal(safeHitUrl("ed2k://|file|a.iso|100|abcdef|/"), "ed2k://|file|a.iso|100|abcdef|/");
  assert.equal(safeUrl("magnet:?xt=urn:btih:0123456789abcdef"), "magnet:?xt=urn:btih:0123456789abcdef");
  assert.equal(safeHitUrl("javascript:alert(1)"), "");

  let httpCalled = 0;
  const fakeHttp = {
    async raw() {
      httpCalled += 1;
      return {
        status: 200,
        url: "https://example.com/api",
        headers: new Headers({ "content-type": "application/json" }),
        bytes: Buffer.alloc(0),
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            { title: "磁力资源", link: "magnet:?xt=urn:btih:abcdef123456", img: "magnet:?xt=urn:btih:badimg" },
            { title: "电驴资源", link: "ed2k://|file|demo.zip|42|012345|/", img: "https://cdn.example.com/cover.jpg" },
            { title: "脚本注入", link: "javascript:alert(1)" },
          ],
        }),
      };
    },
    text: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
  };

  // 配置式源试图以 magnet:/ed2k: 发起外呼时必须直接拦截，不触发 http 调用
  const badMagnetProvider = createGenericProvider({
    id: "bad-magnet",
    label: "Bad Magnet",
    timeoutMs: 3000,
    config: { url: "magnet:?xt=urn:btih:{{query}}" },
  });
  await assert.rejects(
    badMagnetProvider.search({ query: "abc", limit: 5, config: {}, timeoutMs: 3000, http: fakeHttp, log: () => {} }),
    /http\(s\)/i,
  );
  assert.equal(httpCalled, 0);

  // 正常 http(s) 配置式源返回的 External Hit 保留 magnet: 与 ed2k:，同时过滤 imageUrl 里的非 http(s)
  const goodProvider = createGenericProvider({
    id: "good-ext",
    label: "Good Ext",
    timeoutMs: 3000,
    config: {
      url: "https://example.com/api?q={{query}}",
      listPath: "items",
      fieldMap: { title: "title", url: "link", imageUrl: "img" },
    },
  });
  const hits = await goodProvider.search({ query: "test", limit: 5, config: {}, timeoutMs: 3000, http: fakeHttp, log: () => {} });
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.url, "magnet:?xt=urn:btih:abcdef123456");
  assert.equal(hits[0]!.imageUrl, null, "imageUrl 不应放行 magnet: 协议");
  assert.equal(hits[1]!.url, "ed2k://|file|demo.zip|42|012345|/");
  assert.equal(hits[1]!.imageUrl, "https://cdn.example.com/cover.jpg");

  // PanSou 同样拒绝非 http(s) baseUrl 外呼
  await assert.rejects(
    pansouProvider.search({
      query: "test",
      limit: 5,
      config: { baseUrl: "magnet:?xt=urn:btih:bad" },
      timeoutMs: 3000,
      http: fakeHttp,
      log: () => {},
    }),
    /http\(s\)/i,
  );
});

test("Slice 5 (Review Fix): curl 使用 --data-raw 防 @ 本地文件读取，且尾点域名归一化不绕过 --resolve DNS Pinning", async () => {
  const received: { host: string; body: string }[] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
    req.on("end", () => {
      received.push({ host: req.headers.host ?? "", body });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const resolver = (async () => [{ address: "127.0.0.1", family: 4 }]) as unknown as typeof lookup;
    const policy = { allowPrivateHosts: ["rebinding.invalid"], resolver };
    const target = await resolveEgressTarget(`http://rebinding.invalid.:${addr.port}/echo`, policy);

    // 1. 尾点已被归一化，target.url 与 target.hostname 完全一致，--resolve 与请求主机名精确匹配
    assert.equal(target.hostname, "rebinding.invalid");
    assert.equal(target.url.hostname, "rebinding.invalid");
    assert.equal(target.url.toString(), `http://rebinding.invalid:${addr.port}/echo`);

    const curlArgs = buildGuardedCurlArgs(target, { method: "POST", body: "@/etc/passwd" }, 5000);
    assert.ok(curlArgs.includes("--data-raw"), "curl 必须使用 --data-raw 防止 @ 本地文件读取");
    assert.equal(curlArgs.includes("--data-binary"), false, "不得再使用 --data-binary");
    assert.ok(curlArgs.includes(`rebinding.invalid:${addr.port}:127.0.0.1`));
    assert.equal(curlArgs.at(-1), `http://rebinding.invalid:${addr.port}/echo`);

    // 2. node 与 curl 两条真实传输路径皆能通过尾点域名 + @body 安全送达字面量
    const transports: Array<"node" | "curl"> = ["node"];
    if (spawnSync("curl", ["--version"], { stdio: "ignore" }).status === 0) transports.push("curl");
    for (const transport of transports) {
      const http = createHttp({ egressGuard: policy, transport, gapMs: 0, timeoutMs: 5000 });
      const res = await http.raw(`http://rebinding.invalid.:${addr.port}/echo`, {
        method: "POST",
        body: "@/etc/passwd",
        headers: { "content-type": "text/plain" },
      });
      assert.equal(res.status, 200, `[${transport}] 尾点域名应正常命中 DNS Pinning`);
      assert.equal(received.at(-1)?.body, "@/etc/passwd", `[${transport}] @ 开头请求体必须作为字面量发送而非读本地文件`);
    }
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
