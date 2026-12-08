(() => {
  "use strict";

  const STORAGE_KEY = "mensajes.displayName";
  const TIME_ZONE = "Europe/Madrid";

  const gate = document.getElementById("gate");
  const main = document.getElementById("main");
  const nameForm = document.getElementById("name-form");
  const nameInput = document.getElementById("display-name");
  const changeNameBtn = document.getElementById("change-name");
  const createForm = document.getElementById("create-form");
  const groupNameInput = document.getElementById("group-name");
  const groupList = document.getElementById("group-list");
  const chat = document.getElementById("chat");
  const chatName = document.getElementById("chat-name");
  const chatStatus = document.getElementById("chat-status");
  const messagesEl = document.getElementById("messages");
  const compose = document.getElementById("compose");
  const messageInput = document.getElementById("message-text");
  const backBtn = document.getElementById("back");
  const toastEl = document.getElementById("toast");

  let displayName = localStorage.getItem(STORAGE_KEY) || "";
  let groups = [];
  let currentGroupId = null;
  let members = [];
  const knownMessageIds = new Set();

  const socket = io({
    transports: ["websocket", "polling"],
    autoConnect: false,
  });

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      toastEl.hidden = true;
    }, 2800);
  }

  function formatTime(iso) {
    const date = new Date(iso);
    return new Intl.DateTimeFormat("es-ES", {
      timeZone: TIME_ZONE,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }

  function formatDay(iso) {
    const date = new Date(iso);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
    const that = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(date);
    const yesterdayDate = new Date();
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(yesterdayDate);
    if (that === today) return "Hoy";
    if (that === yesterday) return "Ayer";
    return new Intl.DateTimeFormat("es-ES", {
      timeZone: TIME_ZONE,
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(date);
  }

  function dayKey(iso) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date(iso));
  }

  function initials(name) {
    const parts = name.trim().split(/\s+/).slice(0, 2);
    return parts.map((p) => p[0]?.toUpperCase() || "").join("") || "?";
  }

  function setView() {
    if (!displayName) {
      gate.hidden = false;
      main.hidden = true;
      nameInput.value = "";
      nameInput.focus();
      return;
    }
    gate.hidden = true;
    main.hidden = false;
    changeNameBtn.textContent = displayName;
  }

  function updateStatus() {
    if (!currentGroupId) {
      chatName.textContent = "Elige un grupo";
      chatStatus.textContent = "Únete a un grupo o crea uno nuevo";
      return;
    }
    const group = groups.find((g) => g.id === currentGroupId);
    chatName.textContent = group?.name || "Grupo";
    if (!members.length) {
      chatStatus.textContent = "Nadie en línea";
      return;
    }
    const others = members.filter((m) => m !== displayName);
    if (!others.length) {
      chatStatus.textContent = members.length === 1
        ? "Tú en línea"
        : `${members.length} en línea`;
      return;
    }
    const shown = others.slice(0, 3).join(", ");
    const extra = others.length > 3 ? ` y ${others.length - 3} más` : "";
    chatStatus.textContent = `${members.length} en línea · ${shown}${extra}`;
  }

  function renderGroups() {
    if (!groups.length) {
      groupList.innerHTML = `<p class="group-empty">Todavía no hay grupos. Crea el primero.</p>`;
      return;
    }
    groupList.innerHTML = groups
      .map((group) => {
        const preview = group.lastMessage
          ? `${escapeHtml(group.lastSender || "")}: ${escapeHtml(group.lastMessage)}`
          : "Sin mensajes todavía";
        const active = group.id === currentGroupId ? "is-active" : "";
        const on = group.onlineCount > 0 ? "is-on" : "";
        return `
          <button class="group-item ${active}" type="button" data-group-id="${escapeHtml(group.id)}" role="listitem">
            <span class="avatar">${escapeHtml(initials(group.name))}</span>
            <span class="group-meta">
              <h3>${escapeHtml(group.name)}</h3>
              <p class="group-preview">${preview}</p>
            </span>
            <span>
              <span class="online-dot ${on}" aria-hidden="true"></span>
              <span class="group-count">${group.onlineCount || 0}</span>
            </span>
          </button>
        `;
      })
      .join("");
  }

  function appendMessage(message, previous) {
    if (knownMessageIds.has(message.id)) return;
    knownMessageIds.add(message.id);

    if (!previous || dayKey(previous.createdAt) !== dayKey(message.createdAt)) {
      const sep = document.createElement("div");
      sep.className = "day-sep";
      sep.textContent = formatDay(message.createdAt);
      messagesEl.appendChild(sep);
    }

    const mine = message.sender === displayName;
    const el = document.createElement("article");
    el.className = `bubble${mine ? " is-mine" : ""}`;
    el.dataset.id = message.id;
    el.innerHTML = `
      <p class="bubble-name">${escapeHtml(mine ? "Tú" : message.sender)}</p>
      <p class="bubble-text">${escapeHtml(message.text)}</p>
      <time class="bubble-time" datetime="${escapeHtml(message.createdAt)}">${escapeHtml(formatTime(message.createdAt))}</time>
    `;
    messagesEl.appendChild(el);
  }

  function renderHistory(history) {
    messagesEl.innerHTML = "";
    knownMessageIds.clear();
    if (!history.length) {
      const empty = document.createElement("p");
      empty.className = "group-empty";
      empty.style.textAlign = "center";
      empty.textContent = "No hay mensajes todavía. ¡Sé el primero!";
      messagesEl.appendChild(empty);
      return;
    }
    let previous = null;
    for (const message of history) {
      appendMessage(message, previous);
      previous = message;
    }
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function openChatPane() {
    main.classList.add("show-chat");
    chat.classList.remove("is-empty");
    compose.hidden = false;
  }

  function closeChatPane() {
    main.classList.remove("show-chat");
    if (!currentGroupId) {
      chat.classList.add("is-empty");
      compose.hidden = true;
    }
  }

  function joinGroup(groupId) {
    socket.emit("joinGroup", { groupId }, (res) => {
      if (!res?.ok) {
        showToast(res?.error || "No se pudo entrar al grupo.");
        return;
      }
      currentGroupId = res.group.id;
      members = res.members || [];
      openChatPane();
      updateStatus();
      renderGroups();
      renderHistory(res.history || []);
      messageInput.focus();
    });
  }

  function enterWithName(name) {
    const clean = name.replace(/\s+/g, " ").trim().slice(0, 32);
    if (!clean) {
      showToast("Escribe un nombre para entrar.");
      return;
    }
    displayName = clean;
    localStorage.setItem(STORAGE_KEY, displayName);
    setView();
    if (!socket.connected) socket.connect();
    else {
      socket.emit("setName", { name: displayName });
      socket.emit("listGroups");
    }
  }

  nameForm.addEventListener("submit", (event) => {
    event.preventDefault();
    enterWithName(nameInput.value);
  });

  changeNameBtn.addEventListener("click", () => {
    displayName = "";
    currentGroupId = null;
    members = [];
    localStorage.removeItem(STORAGE_KEY);
    socket.emit("leaveGroup");
    closeChatPane();
    chat.classList.add("is-empty");
    compose.hidden = true;
    updateStatus();
    setView();
  });

  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = groupNameInput.value;
    socket.emit("createGroup", { name }, (res) => {
      if (!res?.ok) {
        showToast(res?.error || "No se pudo crear el grupo.");
        return;
      }
      groupNameInput.value = "";
      joinGroup(res.group.id);
    });
  });

  groupList.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-group-id]");
    if (!btn) return;
    joinGroup(btn.dataset.groupId);
  });

  backBtn.addEventListener("click", () => {
    closeChatPane();
  });

  compose.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text || !currentGroupId) return;
    socket.emit("sendMessage", { groupId: currentGroupId, text }, (res) => {
      if (!res?.ok) showToast(res?.error || "No se pudo enviar.");
    });
    messageInput.value = "";
    messageInput.style.height = "auto";
  });

  messageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      compose.requestSubmit();
    }
  });

  messageInput.addEventListener("input", () => {
    messageInput.style.height = "auto";
    messageInput.style.height = `${Math.min(messageInput.scrollHeight, 140)}px`;
  });

  socket.on("connect", () => {
    if (!displayName) return;
    socket.emit("setName", { name: displayName }, (res) => {
      if (!res?.ok) {
        showToast(res?.error || "No se pudo registrar el nombre.");
        return;
      }
      if (currentGroupId) joinGroup(currentGroupId);
    });
  });

  socket.on("groups", (payload) => {
    groups = payload || [];
    renderGroups();
    updateStatus();
  });

  socket.on("members", (payload) => {
    if (payload.groupId !== currentGroupId) return;
    members = payload.members || [];
    updateStatus();
  });

  socket.on("message", (message) => {
    if (message.groupId !== currentGroupId) return;
    const emptyHint = messagesEl.querySelector(".group-empty");
    if (emptyHint) emptyHint.remove();
    const previous = [...messagesEl.querySelectorAll(".bubble")].at(-1);
    const previousMsg = previous
      ? { createdAt: previous.querySelector("time")?.dateTime }
      : null;
    const nearBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    appendMessage(message, previousMsg);
    if (nearBottom || message.sender === displayName) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  });

  socket.on("errorMessage", (payload) => {
    showToast(payload?.error || "Ha ocurrido un error.");
  });

  socket.on("connect_error", () => {
    showToast("No se pudo conectar con el servidor.");
  });

  if (window.visualViewport) {
    const syncViewport = () => {
      document.body.style.height = `${window.visualViewport.height}px`;
    };
    window.visualViewport.addEventListener("resize", syncViewport);
    window.visualViewport.addEventListener("scroll", syncViewport);
  }

  setView();
  if (displayName) socket.connect();
})();
