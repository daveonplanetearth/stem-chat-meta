// The inbox page's script: shows conversations, sends replies and photos, and checks for
// new messages every few seconds. Served at /admin/inbox.js. No libraries.
(() => {
  "use strict";

  const config = JSON.parse(document.getElementById("inbox-config").textContent);
  const inboxEl = document.getElementById("inbox");
  const listEl = document.getElementById("conversations");
  const threadEl = document.getElementById("thread");
  const navCount = document.getElementById("nav-count");
  const soundBox = document.getElementById("sound");
  const TZ = "Europe/London";
  const POLL_MS = 5000;
  const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
  // What a message without text or a photo to show is: videos and voice notes aren't kept, just labelled.
  const MEDIA_LABELS = { image: "📷 Photo", video: "🎬 Video", audio: "🎤 Voice note", document: "📄 Document", location: "📍 Location" };

  let selected = waIdFromPath();
  let filter = "all";
  let conversations = [];
  let lastWaiting = null;
  let lastThreadKey = "";
  let busy = false;
  const drafts = {};

  function waIdFromPath() {
    const m = location.pathname.match(/^\/admin\/inbox\/(\d{6,15}|ig-\d{1,30})$/);
    return m ? m[1] : null;
  }

  // Builds an element. Attributes starting with "on" become event listeners;
  // null attributes and children are skipped; text is always added as text, never HTML.
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  async function api(path, options) {
    const opts = options || {};
    const res = await fetch(path, {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers: Object.assign({ "X-Requested-With": "inbox" }, opts.body ? { "Content-Type": "application/json" } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    if (res.status === 401) {
      location.href = "/login";
      throw new Error("Logged out");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Something went wrong. Please try again.");
    return data;
  }

  // --- Formatting ---

  function londonDate(d) {
    return d.toLocaleDateString("en-GB", { timeZone: TZ });
  }

  function timeLabel(iso) {
    const d = new Date(iso);
    if (londonDate(d) === londonDate(new Date())) {
      return d.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString("en-GB", { timeZone: TZ, day: "numeric", month: "short" });
  }

  function clockLabel(iso) {
    return new Date(iso).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  }

  function dayLabel(iso) {
    const d = new Date(iso);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    if (londonDate(d) === londonDate(today)) return "Today";
    if (londonDate(d) === londonDate(yesterday)) return "Yesterday";
    return d.toLocaleDateString("en-GB", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" });
  }

  function waitLabel(minutes) {
    if (minutes === null || minutes < 1) return "just now";
    if (minutes < 60) return minutes + " min";
    const h = Math.floor(minutes / 60);
    if (h < 24) return h + "h " + (minutes % 60) + "m";
    return Math.floor(h / 24) + "d";
  }

  function windowLabel(w) {
    if (!w.open) return "Reply window closed";
    const h = Math.floor(w.remainingMinutes / 60);
    if (h >= 48) return Math.floor(h / 24) + " days left to reply";
    return h >= 1 ? h + "h left to reply" : w.remainingMinutes + " min left to reply";
  }

  function senderName(m, customerName, channel) {
    if (m.sender === "customer") return customerName.split(" ")[0];
    if (m.sender === "team") {
      if (m.origin !== "app") return "You";
      return channel === "instagram" ? "You, from the Instagram app" : "You, from the WhatsApp Business app";
    }
    if (m.sender === "florist") return "Florist";
    return "Assistant";
  }

  // Past chats imported when the shop connected are marked, so they aren't mistaken for new ones.
  function originNote(m) {
    return m.origin === "history" ? " · from before Stem Chat" : "";
  }

  // --- Sound and counts ---

  try {
    soundBox.checked = localStorage.getItem("inbox-sound") === "on";
  } catch (e) {
    /* storage unavailable: sound starts off */
  }
  soundBox.addEventListener("change", () => {
    try {
      localStorage.setItem("inbox-sound", soundBox.checked ? "on" : "off");
    } catch (e) {
      /* ignore */
    }
    if (soundBox.checked) beep();
  });

  let audio;
  function beep() {
    if (!soundBox.checked) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.15, audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.4);
      osc.connect(gain).connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + 0.4);
    } catch (e) {
      /* sound not available */
    }
  }

  function updateCounts(waiting) {
    document.title = (waiting ? "(" + waiting + ") " : "") + "Inbox – " + config.shopName + " · Stem Chat";
    if (navCount) {
      navCount.textContent = String(waiting);
      navCount.hidden = !waiting;
    }
    if (lastWaiting !== null && waiting > lastWaiting) beep();
    lastWaiting = waiting;
  }

  // --- Conversation list ---

  for (const button of document.querySelectorAll("[data-filter]")) {
    button.addEventListener("click", () => {
      filter = button.dataset.filter;
      for (const b of document.querySelectorAll("[data-filter]")) b.setAttribute("aria-pressed", String(b === button));
      renderList();
    });
  }

  function renderList() {
    const shown = filter === "waiting" ? conversations.filter((c) => c.needsReply) : conversations;
    if (!shown.length) {
      listEl.replaceChildren(el("p", { class: "empty" }, filter === "waiting" ? "Nothing waiting for a reply." : "No conversations yet."));
      return;
    }
    listEl.replaceChildren(
      ...shown.map((c) => {
        const from = c.previewFrom === "team" ? "You: " : c.previewFrom === "assistant" ? "Assistant: " : "";
        return el(
          "a",
          {
            class: "conv" + (c.highlight ? " new" : "") + (c.unread ? " unread" : ""),
            href: "/admin/inbox/" + c.waId,
            "aria-current": c.waId === selected ? "true" : "false",
            onclick: (e) => {
              e.preventDefault();
              select(c.waId);
            },
          },
          el(
            "span",
            { class: "row1" },
            el("span", { class: "name" }, c.name),
            el(
              "span",
              { class: "when" },
              el("span", { class: "time" }, timeLabel(c.lastAt)),
              c.unread ? el("span", { class: "count", "aria-label": c.unread + " unread" }, String(c.unread)) : null
            )
          ),
          el("span", { class: "prev" }, from + c.preview),
          el(
            "span",
            { class: "tags" },
            c.channel === "instagram" ? el("span", { class: "pill ig" }, "Instagram") : null,
            c.newCustomer ? el("span", { class: "pill new" }, "New customer") : null,
            c.needsReply ? el("span", { class: "pill off" }, "Waiting " + waitLabel(c.waitingMinutes)) : null,
            c.typeLabel && c.type !== "general" ? el("span", { class: "pill tag" }, c.typeLabel) : null
          )
        );
      })
    );
  }

  async function loadList() {
    const data = await api("/admin/api/conversations");
    conversations = data.conversations;
    // The conversation open on screen is being read, whatever the list was told a moment ago.
    if (document.visibilityState === "visible") {
      const open = conversations.find((c) => c.waId === selected);
      if (open) open.unread = 0;
    }
    renderList();
    updateCounts(data.waiting);
  }

  // --- Conversation ---

  function renderEmptyThread() {
    threadEl.replaceChildren(el("p", { class: "empty" }, "Choose a conversation."));
  }

  async function loadThread(force) {
    if (!selected) {
      renderEmptyThread();
      return;
    }
    let data;
    try {
      // Only counts as read when the page is actually on screen.
      const seen = document.visibilityState === "visible";
      data = await api("/admin/api/conversations/" + selected + (seen ? "?seen=1" : ""));
      const listed = seen && conversations.find((c) => c.waId === selected);
      if (listed && listed.unread) {
        listed.unread = 0;
        renderList();
      }
    } catch (err) {
      threadEl.replaceChildren(el("p", { class: "empty" }, err.message));
      return;
    }
    const last = data.messages[data.messages.length - 1];
    const key = JSON.stringify([
      selected,
      data.messages.length,
      last && last.id,
      data.needsReply,
      data.window.open,
      data.assistantPaused,
      Math.floor(data.window.remainingMinutes / 30),
    ]);
    if (!force && key === lastThreadKey) return;
    lastThreadKey = key;
    renderThread(data);
  }

  function renderThread(d) {
    const hadFocus = document.activeElement && document.activeElement.id === "reply";

    const messagesEl = el("div", { class: "messages", role: "log", "aria-live": "polite", "aria-label": "Messages" });
    let lastDay = "";
    for (const m of d.messages) {
      const day = dayLabel(m.at);
      if (day !== lastDay) {
        messagesEl.append(el("div", { class: "day-sep" }, day));
        lastDay = day;
      }
      const side = m.sender === "team" || m.sender === "florist" ? "team" : m.direction === "in" ? "customer" : "assistant";
      const text = m.body || (m.mediaId ? "" : MEDIA_LABELS[m.type] || "[" + m.type + "]");
      messagesEl.append(
        el(
          "div",
          { class: "bubble " + side },
          m.mediaId
            ? el("img", {
                src: "/admin/media/" + encodeURIComponent(m.mediaId),
                alt: m.body || "Photo",
                // Photos load after the chat is drawn: keep the newest message in view.
                onload: () => {
                  if (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 400) {
                    messagesEl.scrollTop = messagesEl.scrollHeight;
                  }
                },
              })
            : null,
          text ? el("div", null, text) : null,
          el("div", { class: "meta" }, senderName(m, d.customer.name, d.customer.channel) + " · " + clockLabel(m.at) + originNote(m))
        )
      );
    }

    const head = el(
      "div",
      { class: "thread-head" },
      el(
        "a",
        {
          class: "button secondary back",
          href: "/admin/inbox",
          onclick: (e) => {
            e.preventDefault();
            select(null);
          },
        },
        "‹ Back"
      ),
      el("div", { class: "who" }, el("strong", null, d.customer.name), el("div", { class: "muted small" }, d.customer.phone)),
      el(
        "div",
        { class: "head-actions" },
        el("span", { class: "pill " + (d.window.open ? "on" : "off") }, windowLabel(d.window)),
        d.assistantPaused
          ? el("button", { type: "button", class: "secondary", onclick: () => action("hand-back") }, "Hand back to assistant")
          : el("span", { class: "pill tag" }, "Assistant on"),
        d.needsReply ? el("button", { type: "button", class: "secondary", onclick: () => action("done") }, "Mark as done") : null,
        el("button", { type: "button", class: "secondary", onclick: () => deleteConversation(d.customer.name) }, "Delete conversation")
      )
    );

    const enquiry =
      d.enquiry && d.enquiry.type !== "general"
        ? el(
            "details",
            { class: "enquiry", open: true },
            el("summary", null, d.enquiry.label),
            d.enquiry.lines.length
              ? el("ul", null, d.enquiry.lines.map((l) => el("li", null, l)))
              : el("p", { class: "muted small", style: "margin:4px 0 6px" }, "The details are in the messages below.")
          )
        : null;

    threadEl.replaceChildren(head, ...(enquiry ? [enquiry] : []), messagesEl, buildComposer(d));
    messagesEl.scrollTop = messagesEl.scrollHeight;

    const reply = document.getElementById("reply");
    if (reply && hadFocus) {
      reply.focus();
      reply.setSelectionRange(reply.value.length, reply.value.length);
    }
  }

  function buildComposer(d) {
    const form = el("form", {
      class: "composer",
      onsubmit: (e) => {
        e.preventDefault();
        sendReply();
      },
    });

    if (!d.window.open && d.customer.channel === "instagram") {
      form.append(
        el(
          "p",
          { class: "muted small" },
          d.window.neverMessaged
            ? "They haven't replied to your DM yet. Instagram doesn't allow another message until they do; their reply will appear here."
            : "It's been more than 7 days since this customer last messaged, so Instagram doesn't allow a reply until they message again."
        ),
        el("div", { class: "compose-status muted small", id: "compose-status", role: "status" })
      );
      return form;
    }

    if (!d.window.open) {
      form.append(
        el("p", { class: "muted small" }, "It's been more than 24 hours since this customer last messaged, so WhatsApp only allows an approved follow-up message. Once they reply, you can write freely again."),
        el(
          "button",
          { type: "button", disabled: !config.followUp, onclick: () => action("follow-up", "Follow-up sent.") },
          config.followUp ? "Send follow-up message" : "Follow-up template not set up"
        ),
        el("div", { class: "compose-status muted small", id: "compose-status", role: "status" })
      );
      return form;
    }

    const textarea = el("textarea", {
      id: "reply",
      rows: "1",
      placeholder: "Type a reply…",
      "aria-label": "Reply to " + d.customer.name,
      oninput: () => {
        drafts[selected] = textarea.value;
        autosize();
      },
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          sendReply();
        }
      },
    });
    textarea.value = drafts[selected] || "";
    function autosize() {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 160) + "px";
    }

    const fileInput = el("input", {
      type: "file",
      accept: "image/jpeg,image/png",
      hidden: true,
      onchange: () => {
        if (fileInput.files[0]) sendPhoto(fileInput.files[0]);
        fileInput.value = "";
      },
    });

    const quick = config.quickReplies.length
      ? el(
          "div",
          { class: "quick", role: "group", "aria-label": "Quick replies" },
          config.quickReplies.map((q) =>
            el(
              "button",
              {
                type: "button",
                class: "secondary",
                onclick: () => {
                  textarea.value = textarea.value ? textarea.value + " " + q : q;
                  drafts[selected] = textarea.value;
                  textarea.focus();
                  autosize();
                },
              },
              q
            )
          )
        )
      : null;

    form.append(
      ...(quick ? [quick] : []),
      el(
        "div",
        { class: "compose-row" },
        d.customer.channel === "instagram"
          ? null
          : el("button", { type: "button", class: "secondary", "aria-label": "Send a photo", title: "Send a photo", onclick: () => fileInput.click() }, "📷"),
        textarea,
        fileInput,
        el("button", { type: "submit", id: "send" }, "Send")
      ),
      el("div", { class: "compose-status muted small", id: "compose-status", role: "status" }, "Enter to send · Shift+Enter for a new line")
    );
    requestAnimationFrame(autosize);
    return form;
  }

  function setStatus(text, isError) {
    const status = document.getElementById("compose-status");
    if (!status) return;
    status.textContent = text;
    status.classList.toggle("err", Boolean(isError));
  }

  // Disables the conversation's buttons while sending, then restores each one to how it was.
  function setBusy(on) {
    busy = on;
    for (const b of threadEl.querySelectorAll("button")) {
      if (on) {
        if (!("busyOff" in b.dataset)) b.dataset.busyOff = String(b.disabled);
        b.disabled = true;
      } else if ("busyOff" in b.dataset) {
        b.disabled = b.dataset.busyOff === "true";
        delete b.dataset.busyOff;
      }
    }
  }

  async function sendReply() {
    const textarea = document.getElementById("reply");
    const text = textarea ? textarea.value.trim() : "";
    if (!text || busy) return;
    setBusy(true);
    setStatus("Sending…");
    try {
      await api("/admin/api/conversations/" + selected + "/reply", { method: "POST", body: { text } });
      drafts[selected] = "";
      textarea.value = "";
      await refresh(true);
      const reply = document.getElementById("reply");
      if (reply) reply.focus();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Couldn't read that photo."));
      reader.readAsDataURL(file);
    });
  }

  async function sendPhoto(file) {
    if (busy) return;
    if (!["image/jpeg", "image/png"].includes(file.type)) return setStatus("Please choose a JPEG or PNG photo.", true);
    if (file.size > MAX_PHOTO_BYTES) return setStatus("That photo is too big. Photos can be up to 5 MB.", true);
    const textarea = document.getElementById("reply");
    const caption = textarea ? textarea.value.trim() : "";
    setBusy(true);
    setStatus("Sending photo…");
    try {
      const data = await readAsBase64(file);
      await api("/admin/api/conversations/" + selected + "/photo", { method: "POST", body: { data, mimeType: file.type, caption } });
      drafts[selected] = "";
      if (textarea) textarea.value = "";
      await refresh(true);
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function action(name, doneMessage) {
    if (busy) return;
    setBusy(true);
    try {
      await api("/admin/api/conversations/" + selected + "/" + name, { method: "POST" });
      await refresh(true);
      if (doneMessage) setStatus(doneMessage);
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function deleteConversation(name) {
    if (busy) return;
    if (!confirm("Delete the whole conversation with " + name + "? This removes their messages and enquiry details and can't be undone.")) return;
    setBusy(true);
    try {
      await api("/admin/api/conversations/" + selected + "/delete", { method: "POST" });
      delete drafts[selected];
      select(null);
      await loadList();
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // --- Navigation and updates ---

  function select(waId) {
    selected = waId;
    history.pushState(null, "", waId ? "/admin/inbox/" + waId : "/admin/inbox");
    inboxEl.classList.toggle("has-selection", Boolean(waId));
    lastThreadKey = "";
    renderList();
    loadThread(true);
  }

  window.addEventListener("popstate", () => {
    selected = waIdFromPath();
    inboxEl.classList.toggle("has-selection", Boolean(selected));
    lastThreadKey = "";
    renderList();
    loadThread(true);
  });

  async function refresh(force) {
    try {
      await Promise.all([loadList(), loadThread(force)]);
    } catch (err) {
      /* a missed check is retried on the next one */
    }
  }

  // Coming back to the tab: the open conversation is read now.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !busy) refresh(false);
  });

  refresh(true);
  setInterval(() => {
    if (!busy) refresh(false);
  }, POLL_MS);
})();
