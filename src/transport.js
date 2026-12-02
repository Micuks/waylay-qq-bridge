"use strict";

const { WebSocket } = require("ws");

function mapReplacer(key, value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}

function sendWebSocket(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return;
  const closeOnError = (error) => {
    if (error) socket.terminate();
  };
  try { socket.send(payload, closeOnError); }
  catch (error) { closeOnError(error); }
}

module.exports = { mapReplacer, sendWebSocket };
