// Stands between the temporary address and the server, on the server's own throwaway machine. Passes everything
// through, except that a test can choose what happens to row changes of one Collection. Logs no address or path.
//   refuse: a full account's own 413    error: 500    hang: never sent on, never answered
//   lost: the server saves the change, and its answer never comes back
import http from "node:http";
const [listen, upstream] = [1792, 1791];
const control = process.env.FAULT_PATH;
const faults = new Map();
const isRow = /^\/sync\/[^/]+\/datasets\/([^/]+)\/invoke(?:-many)?$/u;
const json = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};
const forward = (request, response, answer = true) => {
  const up = http.request({ port: upstream, host: "127.0.0.1", method: request.method, path: request.url, headers: request.headers }, (reply) => {
    if (!answer) return void reply.resume();
    response.writeHead(reply.statusCode, reply.rawHeaders);
    reply.pipe(response);
  });
  up.on("error", () => (response.headersSent ? response.destroy() : json(response, 502, {})));
  response.on("close", () => answer && up.destroy());
  request.pipe(up);
};
const server = http.createServer((request, response) => {
  const url = new URL(request.url, "http://x");
  if (url.pathname === control) {
    const list = url.searchParams.get("list"), mode = url.searchParams.get("mode");
    if (mode) faults.set(list, { mode, hits: 0 });
    return json(response, 200, faults.get(list) ?? { mode: "none", hits: 0 });
  }
  const fault = request.method === "POST" ? faults.get(isRow.exec(url.pathname)?.[1]) : undefined;
  if (!fault || fault.mode === "none") return forward(request, response);
  fault.hits += 1;
  if (fault.mode === "lost") return forward(request, response, false);
  request.resume();
  if (fault.mode === "refuse")
    return json(response, 413, { ok: false, code: "quota_exceeded", error: "This workspace has reached its storage limit." });
  if (fault.mode === "error") return json(response, 500, { ok: false, code: "internal_error", error: "internal error" });
});
server.on("upgrade", (request, socket, head) => {
  const up = http.request({ port: upstream, host: "127.0.0.1", method: "GET", path: request.url, headers: request.headers });
  const end = () => { up.destroy(); socket.destroy(); };
  up.on("upgrade", (reply, other, first) => {
    const lines = [`HTTP/1.1 101 ${reply.statusMessage}`];
    for (let i = 0; i < reply.rawHeaders.length; i += 2) lines.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (first.length) socket.write(first);
    if (head.length) other.write(head);
    socket.pipe(other).pipe(socket);
    for (const side of [socket, other]) { side.on("error", () => { socket.destroy(); other.destroy(); }); side.on("close", () => { socket.destroy(); other.destroy(); }); }
  });
  up.on("response", (reply) => { socket.write(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nconnection: close\r\n\r\n`); reply.pipe(socket); });
  up.on("error", end); socket.on("error", end);
  up.end();
});
server.requestTimeout = 0; server.timeout = 0;
server.listen(listen, "127.0.0.1", () => console.log("fault proxy ready"));
