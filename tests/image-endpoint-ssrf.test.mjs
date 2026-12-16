import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { register } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

register("./support/register-cloudflare-workers.mjs", {
  parentURL: import.meta.url,
});

const root = fileURLToPath(new URL("..", import.meta.url));
const MARKER = "tapforge-foreign-origin-document";
const SHOP_ORIGIN = "https://shop.example";

let server;
let worker;
let port;
let connections;

function startAttacker() {
  connections = 0;
  const requests = [];
  const httpServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    requests.push(pathname);
    if (pathname === "/redirect") {
      res.writeHead(302, { location: "/page.html" });
      res.end();
      return;
    }
    const body =
      pathname === "/page.svg"
        ? `<svg xmlns="http://www.w3.org/2000/svg"><text>${MARKER}</text></svg>`
        : `<!doctype html><title>checkout</title><p>${MARKER}</p>`;
    const type = pathname === "/page.svg" ? "image/svg+xml" : "text/html; charset=utf-8";
    res.writeHead(200, { "content-type": type });
    res.end(body);
  });
  httpServer.on("connection", () => {
    connections += 1;
  });
  return new Promise((resolve, reject) => {
    httpServer.listen(0, "127.0.0.1", () => {
      const address = httpServer.address();
      if (!address || typeof address === "string") {
        reject(new Error("attacker server did not bind"));
        return;
      }
      resolve({ httpServer, requests, port: address.port });
    });
  });
}

async function requestImage(href) {
  connections = 0;
  const seen = attackerRequests;
  seen.length = 0;
  const requestUrl = new URL("/_image", SHOP_ORIGIN);
  requestUrl.searchParams.set("href", href);
  const response = await worker.default.fetch(
    new Request(requestUrl),
    {
      ASSETS: {
        fetch: async () => new Response("not found", { status: 404 }),
      },
    },
    { waitUntil() {} },
  );
  const body = await response.text();
  return { status: response.status, contentType: response.headers.get("content-type"), body };
}

let attackerRequests;

before(async () => {
  const build = spawnSync("npm", ["run", "build"], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  assert.equal(build.status, 0, "production build must succeed before the image endpoint can be exercised");

  globalThis.caches ??= {};
  worker = await import(pathToFileURL(`${root}/dist/_worker.js/index.js`).href);
  const started = await startAttacker();
  server = started.httpServer;
  port = started.port;
  attackerRequests = started.requests;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

function hostPath(path) {
  return `127.0.0.1:${port}${path}`;
}

const cases = [
  {
    name: "single-slash http scheme",
    href: () => `http:/${hostPath("/page.html")}`,
  },
  {
    name: "http scheme with no slashes",
    href: () => `http:${hostPath("/page.html")}`,
  },
  {
    name: "uppercase http scheme with one slash",
    href: () => `HTTP:/${hostPath("/page.html")}`,
  },
  {
    name: "http scheme with one slash and backslashes",
    href: () => `http:/${"\\\\"}${hostPath("/page.html")}`,
  },
  {
    name: "single-slash http scheme that redirects to an html document",
    href: () => `http:/${hostPath("/redirect")}`,
  },
  {
    name: "single-slash http scheme for an svg document",
    href: () => `http:/${hostPath("/page.svg")}`,
  },
  {
    name: "leading slash then backslash",
    href: () => `/${"\\\\"}${hostPath("/page.html")}`,
  },
  {
    name: "https scheme with one slash and backslashes",
    href: () => `https:/${"\\\\"}${hostPath("/page.html")}`,
  },
];

for (const item of cases) {
  test(`image endpoint does not fetch or serve a foreign document (${item.name})`, async () => {
    const href = item.href();
    const result = await requestImage(href);
    assert.equal(
      result.body.includes(MARKER),
      false,
      `href ${href} was served from the shop origin with status ${result.status} and content-type ${result.contentType}`,
    );
    assert.equal(
      connections,
      0,
      `href ${href} made the shop connect to another origin`,
    );
    assert.deepEqual(
      attackerRequests,
      [],
      `href ${href} was requested from another origin: ${attackerRequests.join(", ")}`,
    );
  });
}

test("a double-slash remote href is not fetched through the image endpoint", async () => {
  const href = `http://${hostPath("/page.html")}`;
  const result = await requestImage(href);
  assert.equal(connections, 0);
  assert.deepEqual(attackerRequests, []);
  assert.equal(result.body.includes(MARKER), false);
});

test("an unencoded single-slash href in the request url is not fetched", async () => {
  connections = 0;
  attackerRequests.length = 0;
  const href = `http:/${hostPath("/page.html")}`;
  const requestUrl = `${SHOP_ORIGIN}/_image?href=${href}`;
  const response = await worker.default.fetch(
    new Request(requestUrl),
    {
      ASSETS: {
        fetch: async () => new Response("not found", { status: 404 }),
      },
    },
    { waitUntil() {} },
  );
  const body = await response.text();
  assert.equal(connections, 0, `unencoded href ${href} made the shop connect to another origin`);
  assert.deepEqual(attackerRequests, []);
  assert.equal(body.includes(MARKER), false);
});
