import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
import { startWeb } from "../src/lag/web.js";

const source = { key: "main", name: "Main", snapshot: () => null, ledger: () => [], signals: () => [], outcomes: () => [], series: () => [] };

async function serve(password: string | null) {
  const server = startWeb(0, [source], password, () => {});
  await once(server, "listening");
  return { server, addr: server.address() as AddressInfo };
}

/** fetch normalises the URL, so send the request line as is. */
async function rawStatus(port: number, target: string): Promise<string> {
  const sock = connect(port, "127.0.0.1");
  sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  const [data] = await once(sock, "data");
  sock.destroy();
  return String(data).split(" ")[1]!;
}

test("a malformed request target gets a 400 and the server keeps running", async () => {
  const { server, addr } = await serve(null);
  try {
    assert.equal(await rawStatus(addr.port, "//"), "400");
    assert.equal(await rawStatus(addr.port, "/api/envs"), "200");
  } finally { server.close(); }
});

test("without a password the web view listens on this machine only", async () => {
  const { server, addr } = await serve(null);
  server.close();
  assert.equal(addr.address, "127.0.0.1");
});

test("with a password it listens on the network and refuses requests without it", async () => {
  const { server, addr } = await serve("pw");
  try {
    assert.equal(addr.address, "0.0.0.0");
    assert.equal(await rawStatus(addr.port, "/api/envs"), "401");
    const auth = `Basic ${Buffer.from("me:pw").toString("base64")}`;
    assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/envs`, { headers: { authorization: auth } })).status, 200);
  } finally { server.close(); }
});
