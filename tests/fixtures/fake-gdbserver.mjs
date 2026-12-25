#!/usr/bin/env node
// Stands in for ST-LINK_gdbserver in tests: speaks just enough of the gdb remote protocol for
// connect, registers, memory, run/halt and disconnect. Memory reads return zeros. Every packet is
// appended to $FAKE_GDBSERVER_LOG, so tests can check what would have reached the target.
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";

const log = (line) => appendFileSync(process.env.FAKE_GDBSERVER_LOG, line + "\n");
const port = Number(process.argv[process.argv.indexOf("-p") + 1]);

log("SERVER-ARGS " + JSON.stringify(process.argv.slice(2)));
log("SERVER-PID " + process.pid);

const registers = [...Array(13).keys()].map((i) => `<reg name="r${i}" bitsize="32"/>`).join("");
const targetXml =
  '<?xml version="1.0"?><!DOCTYPE target SYSTEM "gdb-target.dtd"><target><architecture>arm</architecture>' +
  `<feature name="org.gnu.gdb.arm.m-profile">${registers}<reg name="sp" bitsize="32" type="data_ptr"/>` +
  '<reg name="lr" bitsize="32"/><reg name="pc" bitsize="32" type="code_ptr"/><reg name="xpsr" bitsize="32" regnum="25"/>' +
  "</feature></target>";

function reply(packet) {
  if (packet.startsWith("qSupported")) return "PacketSize=1000;qXfer:features:read+";
  if (packet.startsWith("qXfer:features:read:target.xml:")) {
    const [offset, length] = packet.split(":").pop().split(",").map((x) => parseInt(x, 16));
    return (offset + length >= targetXml.length ? "l" : "m") + targetXml.slice(offset, offset + length);
  }
  if (packet === "?" || packet === "s") return "T05";
  if (packet === "g") return "00000000".repeat(17);
  if (packet[0] === "p") return "00000000";
  if (packet[0] === "m") return "00".repeat(parseInt(packet.split(",")[1], 16));
  // Running: a real target answers only when it stops.
  if (packet === "c") return process.env.FAKE_GDBSERVER_STOP_AT_ONCE ? "T05" : undefined;
  if (packet[0] === "k") return undefined;
  if (/^([MXGPZzDH]|qRcmd)/.test(packet)) return "OK";
  return ""; // not supported
}

createServer((socket) => {
  socket.on("error", () => {});
  const send = (text) => {
    const sum = [...Buffer.from(text, "latin1")].reduce((a, b) => (a + b) & 255, 0);
    socket.write(Buffer.from(`$${text}#${sum.toString(16).padStart(2, "0")}`, "latin1"));
  };
  let buffer = "";
  socket.on("data", (data) => {
    buffer += data.toString("latin1");
    while (buffer) {
      if (buffer[0] === "\x03") {
        log("INTERRUPT");
        buffer = buffer.slice(1);
        if (!process.env.FAKE_GDBSERVER_IGNORE_HALT) send("T02");
        continue;
      }
      if (buffer[0] !== "$") {
        buffer = buffer.slice(1); // acknowledgements
        continue;
      }
      const end = buffer.indexOf("#");
      if (end < 0 || buffer.length < end + 3) return;
      const packet = buffer.slice(1, end);
      buffer = buffer.slice(end + 3);
      socket.write("+");
      log(packet.replace(/[^\x20-\x7e]/g, "."));
      const answer = reply(packet);
      if (answer !== undefined) send(answer);
    }
  });
}).listen(port, "127.0.0.1", () => console.log("Waiting for debugger connection..."));
