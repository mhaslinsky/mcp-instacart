import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";

test("tools that need text reject a call with no arguments before opening the browser", async () => {
  const server = spawn(process.execPath, ["dist/index.js"], { stdio: ["pipe", "pipe", "ignore"] });
  const replies = new Map<number, string>();
  let buffered = "";
  const done = new Promise<void>(resolve => server.stdout.on("data", chunk => {
    buffered += chunk;
    for (const text of buffered.split("\n").slice(0, -1)) {
      const message = JSON.parse(text);
      if (message.id >= 2) replies.set(message.id, message.result.content[0].text);
    }
    buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
    if (replies.size === 4) resolve();
  }));
  const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const tools = ["instacart_search", "instacart_add_to_cart", "instacart_compare_prices", "instacart_set_address"];
  tools.forEach((name, offset) => send({ jsonrpc: "2.0", id: offset + 2, method: "tools/call", params: { name } }));
  await done;
  server.kill();
  assert.deepEqual([2, 3, 4, 5].map(id => JSON.parse(replies.get(id)!).error),
    ["Query is required", "Product is required", "Query is required", "Address is required"]);
});
