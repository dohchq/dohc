import { readOffice } from "./documentOffice";

// One port, one authorized byte sequence. The reader receives no workspace
// path or live Electron bridge and exits when its owner collects the result.
process.parentPort.once("message", ({ ports }) => {
  const [port] = ports;
  port.once("message", async ({ data }) => {
    port.postMessage(await readOffice(data.format, Buffer.from(data.bytes)));
  });
  port.start();
});
