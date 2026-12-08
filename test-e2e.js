"use strict";

const { io } = require("socket.io-client");

const BASE = process.env.APP_URL || "http://127.0.0.1:3847";
const TIMEOUT_MS = 12_000;

function connect(name) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, {
      transports: ["websocket", "polling"],
      reconnection: false,
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${name} no conectó a tiempo`));
    }, TIMEOUT_MS);
    socket.on("connect", () => {
      socket.emit("setName", { name }, (res) => {
        clearTimeout(timer);
        if (!res?.ok) {
          socket.close();
          reject(new Error(`${name}: ${res?.error || "setName falló"}`));
          return;
        }
        resolve(socket);
      });
    });
    socket.on("connect_error", (err) => {
      clearTimeout(timer);
      reject(new Error(`${name} connect_error: ${err.message}`));
    });
  });
}

function emit(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout en ${event}`)), TIMEOUT_MS);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitForMessage(socket, pred, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout esperando ${label}`)), TIMEOUT_MS);
    const handler = (message) => {
      if (pred(message)) {
        clearTimeout(timer);
        socket.off("message", handler);
        resolve(message);
      }
    };
    socket.on("message", handler);
  });
}

async function main() {
  const stamp = Date.now();
  const groupName = `Prueba ${stamp}`;
  const textA = `Hola desde Ana ${stamp}`;
  const textB = `Recibido, soy Luis ${stamp}`;

  const ana = await connect("Ana");
  const luis = await connect("Luis");

  try {
    const created = await emit(ana, "createGroup", { name: groupName });
    if (!created?.ok) throw new Error(`createGroup: ${created?.error}`);
    const groupId = created.group.id;

    const joinA = await emit(ana, "joinGroup", { groupId });
    const joinB = await emit(luis, "joinGroup", { groupId });
    if (!joinA?.ok || !joinB?.ok) throw new Error("joinGroup falló");

    const waitB = waitForMessage(luis, (m) => m.text === textA && m.sender === "Ana", "mensaje de Ana");
    const sentA = await emit(ana, "sendMessage", { groupId, text: textA });
    if (!sentA?.ok) throw new Error(`sendMessage Ana: ${sentA?.error}`);
    const receivedByLuis = await waitB;
    if (receivedByLuis.sender !== "Ana") throw new Error("Luis no vio el remitente Ana");

    const waitA = waitForMessage(ana, (m) => m.text === textB && m.sender === "Luis", "mensaje de Luis");
    const sentB = await emit(luis, "sendMessage", { groupId, text: textB });
    if (!sentB?.ok) throw new Error(`sendMessage Luis: ${sentB?.error}`);
    const receivedByAna = await waitA;
    if (receivedByAna.sender !== "Luis") throw new Error("Ana no vio el remitente Luis");

    const history = await emit(luis, "joinGroup", { groupId });
    const texts = (history.history || []).map((m) => m.text);
    if (!texts.includes(textA) || !texts.includes(textB)) {
      throw new Error("El historial no guarda los dos mensajes");
    }

    const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
    if (!health?.ok) throw new Error("Health check falló");

    console.log("OK: dos clientes intercambiaron mensajes en el grupo", groupName);
    console.log("  Ana → Luis:", textA);
    console.log("  Luis → Ana:", textB);
    console.log("  Historial:", texts.length, "mensajes");
    console.log("  Health:", health.name, health.time);
  } finally {
    ana.close();
    luis.close();
  }
}

main().catch((err) => {
  console.error("FALLO:", err.message);
  process.exit(1);
});
