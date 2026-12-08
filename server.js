"use strict";

const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const { Server: SocketIOServer } = require("socket.io");
const { createDb } = require("./db");

const PORT = Number(process.env.PORT) || 3847;
const HOST = process.env.HOST || "0.0.0.0";
const MAX_NAME = 32;
const MAX_GROUP_NAME = 60;
const MAX_MESSAGE = 2000;

// SQLite local por defecto; PostgreSQL si hay DATABASE_URL (ver db.js).
const db = createDb();

const SQL_INSERT_GROUP = "INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)";
const SQL_SELECT_GROUPS = `
  SELECT
    g.id,
    g.name,
    g.created_at AS "createdAt",
    (
      SELECT m.text FROM messages m
      WHERE m.group_id = g.id
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS "lastMessage",
    (
      SELECT m.sender FROM messages m
      WHERE m.group_id = g.id
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS "lastSender",
    (
      SELECT m.created_at FROM messages m
      WHERE m.group_id = g.id
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    ) AS "lastAt",
    (SELECT COUNT(*) FROM messages m WHERE m.group_id = g.id) AS "messageCount"
  FROM groups g
  ORDER BY COALESCE(
    (SELECT m.created_at FROM messages m
     WHERE m.group_id = g.id
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT 1),
    g.created_at
  ) DESC
`;
const SQL_SELECT_GROUP = 'SELECT id, name, created_at AS "createdAt" FROM groups WHERE id = ?';
const SQL_INSERT_MESSAGE =
  "INSERT INTO messages (id, group_id, sender, text, created_at) VALUES (?, ?, ?, ?, ?)";
const SQL_SELECT_HISTORY = `
  SELECT id, group_id AS "groupId", sender, text, created_at AS "createdAt"
  FROM (
    SELECT id, group_id, sender, text, created_at
    FROM messages
    WHERE group_id = ?
    ORDER BY created_at DESC, id DESC
    LIMIT 500
  ) AS recent
  ORDER BY created_at ASC, id ASC
`;

function nowIso() {
  return new Date().toISOString();
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanMessage(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n/g, "\n").trim().slice(0, MAX_MESSAGE);
}

async function listGroupsPayload(onlineByGroup) {
  const rows = await db.all(SQL_SELECT_GROUPS);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    lastMessage: row.lastMessage || null,
    lastSender: row.lastSender || null,
    lastAt: row.lastAt || null,
    messageCount: Number(row.messageCount) || 0,
    onlineCount: onlineByGroup.get(row.id)?.size || 0,
  }));
}

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: true },
});

app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, name: "Charlapp", time: nowIso() });
});

// socket.id -> { name, groupId }
const sessions = new Map();

function onlineMap() {
  const map = new Map();
  for (const session of sessions.values()) {
    if (!session.groupId || !session.name) continue;
    if (!map.has(session.groupId)) map.set(session.groupId, new Map());
    const members = map.get(session.groupId);
    const prev = members.get(session.name) || 0;
    members.set(session.name, prev + 1);
  }
  return map;
}

function membersOf(groupId) {
  const members = onlineMap().get(groupId);
  if (!members) return [];
  return [...members.keys()].sort((a, b) => a.localeCompare(b, "es"));
}

function broadcastMembers(groupId) {
  io.to(`group:${groupId}`).emit("members", {
    groupId,
    members: membersOf(groupId),
  });
}

// Emite la lista de grupos a todos. Si ya hay una consulta en curso, se marca
// "pendiente" y se repite una sola vez al terminar (evita acumular consultas).
let broadcastRunning = false;
let broadcastPending = false;
async function broadcastGroups() {
  if (broadcastRunning) {
    broadcastPending = true;
    return;
  }
  broadcastRunning = true;
  try {
    do {
      broadcastPending = false;
      io.emit("groups", await listGroupsPayload(onlineMap()));
    } while (broadcastPending);
  } catch (err) {
    console.error("Error al emitir grupos:", err.message);
  } finally {
    broadcastRunning = false;
  }
}

function leaveCurrentGroup(socket) {
  const session = sessions.get(socket.id);
  if (!session?.groupId) return;
  const previous = session.groupId;
  socket.leave(`group:${previous}`);
  session.groupId = null;
  broadcastMembers(previous);
  broadcastGroups();
}

// Los manejadores son asíncronos (la base de datos puede ser remota), así que
// se encadenan por socket: los eventos de un mismo cliente se procesan en orden
// y los mensajes no se adelantan unos a otros.
function handle(socket, fn) {
  return (payload, ack) => {
    // Socket.IO permite emitir sin payload: handler(ack) en lugar de handler(payload, ack).
    if (typeof payload === "function" && ack === undefined) {
      ack = payload;
      payload = undefined;
    }
    socket.data.queue = (socket.data.queue || Promise.resolve())
      .then(() => fn(payload, ack))
      .catch((err) => {
        console.error("Error en manejador de socket:", err);
        const error = "Error interno del servidor. Inténtalo de nuevo.";
        try {
          if (typeof ack === "function") ack({ ok: false, error });
          else socket.emit("errorMessage", { error });
        } catch {
          // el cliente ya se fue
        }
      });
  };
}

io.on("connection", (socket) => {
  sessions.set(socket.id, { name: null, groupId: null });
  listGroupsPayload(onlineMap())
    .then((groups) => socket.emit("groups", groups))
    .catch((err) => console.error("Error al listar grupos:", err.message));

  socket.on(
    "setName",
    handle(socket, async (payload, ack) => {
      const name = cleanText(payload?.name, MAX_NAME);
      if (!name) {
        const error = "Escribe un nombre para entrar.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const session = sessions.get(socket.id);
      if (!session) return;
      session.name = name;
      if (session.groupId) broadcastMembers(session.groupId);
      if (typeof ack === "function") ack({ ok: true, name });
    })
  );

  socket.on(
    "listGroups",
    handle(socket, async (_payload, ack) => {
      const groups = await listGroupsPayload(onlineMap());
      if (typeof ack === "function") ack({ ok: true, groups });
      else socket.emit("groups", groups);
    })
  );

  socket.on(
    "createGroup",
    handle(socket, async (payload, ack) => {
      const session = sessions.get(socket.id);
      if (!session?.name) {
        const error = "Primero elige un nombre.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const name = cleanText(payload?.name, MAX_GROUP_NAME);
      if (!name) {
        const error = "El grupo necesita un nombre.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const group = {
        id: crypto.randomUUID(),
        name,
        createdAt: nowIso(),
      };
      await db.run(SQL_INSERT_GROUP, [group.id, group.name, group.createdAt]);
      broadcastGroups();
      if (typeof ack === "function") ack({ ok: true, group });
      else socket.emit("groupCreated", group);
    })
  );

  socket.on(
    "joinGroup",
    handle(socket, async (payload, ack) => {
      const session = sessions.get(socket.id);
      if (!session?.name) {
        const error = "Primero elige un nombre.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const groupId = typeof payload?.groupId === "string" ? payload.groupId : "";
      const group = await db.get(SQL_SELECT_GROUP, [groupId]);
      if (!group) {
        const error = "Ese grupo no existe.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      if (session.groupId && session.groupId !== groupId) {
        const previous = session.groupId;
        socket.leave(`group:${previous}`);
        session.groupId = null;
        broadcastMembers(previous);
      }
      session.groupId = groupId;
      socket.join(`group:${groupId}`);
      const history = await db.all(SQL_SELECT_HISTORY, [groupId]);
      const members = membersOf(groupId);
      broadcastMembers(groupId);
      broadcastGroups();
      const result = { ok: true, group, history, members };
      if (typeof ack === "function") ack(result);
      else {
        socket.emit("history", { groupId, history });
        socket.emit("members", { groupId, members });
      }
    })
  );

  socket.on("leaveGroup", () => {
    leaveCurrentGroup(socket);
  });

  socket.on(
    "sendMessage",
    handle(socket, async (payload, ack) => {
      const session = sessions.get(socket.id);
      if (!session?.name) {
        const error = "Primero elige un nombre.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const groupId = typeof payload?.groupId === "string" ? payload.groupId : session.groupId;
      if (!groupId || !(await db.get(SQL_SELECT_GROUP, [groupId]))) {
        const error = "Entra en un grupo para enviar mensajes.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      const text = cleanMessage(payload?.text);
      if (!text) {
        const error = "El mensaje está vacío.";
        if (typeof ack === "function") ack({ ok: false, error });
        else socket.emit("errorMessage", { error });
        return;
      }
      if (session.groupId !== groupId) {
        session.groupId = groupId;
        socket.join(`group:${groupId}`);
      }
      const message = {
        id: crypto.randomUUID(),
        groupId,
        sender: session.name,
        text,
        createdAt: nowIso(),
      };
      await db.run(SQL_INSERT_MESSAGE, [
        message.id,
        message.groupId,
        message.sender,
        message.text,
        message.createdAt,
      ]);
      io.to(`group:${groupId}`).emit("message", message);
      broadcastGroups();
      if (typeof ack === "function") ack({ ok: true, message });
    })
  );

  socket.on("disconnect", () => {
    const session = sessions.get(socket.id);
    const groupId = session?.groupId;
    sessions.delete(socket.id);
    if (groupId) {
      broadcastMembers(groupId);
      broadcastGroups();
    }
  });
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("Cerrando servidor…");
  server.close(async () => {
    try {
      await db.close();
    } catch {
      // already closed
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

db.init()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`Charlapp escuchando en http://127.0.0.1:${PORT} (base de datos: ${db.kind})`);
    });
  })
  .catch((err) => {
    console.error("No se pudo iniciar la base de datos:", err.message);
    process.exit(1);
  });
