import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const $ = (id) => document.getElementById(id);
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true }
});
const DEFAULT_CODE = new URLSearchParams(location.search).get("room") || "";
const GRID_SIZE = 4;
const CARD_SIZE = GRID_SIZE * GRID_SIZE;
const STORAGE_KEY = "peopleBingoSession";
let currentParticipant = null;
let currentRoom = null;
let currentCard = [];
let activeSquare = null;
let adminRoom = null;
let adminChannel = null;
let participantChannel = null;
let waitingCheckTimer = null;
let adminRefreshTimer = null;
let adminRefreshInFlight = false;
let adminRefreshQueued = false;

function message(id, text, success = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("success", success);
}
function showView(name) {
  ["welcome", "waiting", "participant", "organiser"].forEach(v => $(`${v}-view`).classList.toggle("hidden", v !== name));
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function connected(ok, label = "Live updates") {
  const el = $("connection-state");
  el.classList.toggle("online", ok);
  el.innerHTML = `<i></i>${ok ? label : "Not connected"}`;
}
function safeText(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function hasBingo(entries) {
  const marked = new Set(entries.map(x => x.index));
  const lines = [];
  for (let r = 0; r < GRID_SIZE; r++) lines.push(Array.from({ length: GRID_SIZE }, (_, c) => r * GRID_SIZE + c));
  for (let c = 0; c < GRID_SIZE; c++) lines.push(Array.from({ length: GRID_SIZE }, (_, r) => r * GRID_SIZE + c));
  lines.push([0, 5, 10, 15], [3, 6, 9, 12]);
  return lines.some(line => line.every(i => marked.has(i)));
}
function drawCard() {
  const grid = $("bingo-grid");
  grid.innerHTML = "";
  currentCard.forEach((cell, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bingo-cell" + (cell.name ? " done" : "");
    btn.innerHTML = `<span class="cell-text">${safeText(cell.prompt)}</span><span class="cell-name">${cell.name ? safeText(cell.name) : "＋ Add colleague name"}</span>`;
    btn.setAttribute("aria-label", `${cell.prompt}. ${cell.name ? `Matched with ${cell.name}` : "Add colleague name"}`);
    btn.addEventListener("click", () => openSquare(index));
    grid.appendChild(btn);
  });
  const done = currentCard.filter(c => c.name).length;
  $("progress-count").textContent = done;
  $("progress-fill").style.width = `${done / CARD_SIZE * 100}%`;
  $("progress-copy").textContent = done === 0
    ? "Start a conversation to mark your first square."
    : `${done} of ${CARD_SIZE} statements completed. Keep meeting colleagues!`;
  const bingo = hasBingo(currentCard.map((c, index) => ({ index, name: c.name })).filter(x => x.name));
  $("line-status").textContent = bingo ? "Bingo line completed — submit your card!" : "No Bingo line yet";
  $("line-status").classList.toggle("ready", bingo);
  $("submit-bingo").disabled = !bingo;
}
function openSquare(index) {
  activeSquare = index;
  $("dialog-prompt").textContent = currentCard[index].prompt;
  $("colleague-name").value = currentCard[index].name || "";
  message("square-error", "");
  $("square-dialog").showModal();
  $("colleague-name").focus();
}
function setParticipantSession(data, token, code) {
  currentParticipant = { id: data.participant_id, name: data.participant_name, token };
  currentRoom = { id: data.room_id, name: data.room_name, code };
  currentCard = data.card;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ token, code }));
  $("participant-title").textContent = currentRoom.name;
  $("participant-subtitle").textContent = `Playing as ${currentParticipant.name} · Room ${code}`;
  $("waiting-room-title").textContent = currentRoom.name;
  $("waiting-participant-name").textContent = currentParticipant.name;
  $("waiting-room-code").textContent = code;
  message("submission-message", "");
  drawCard();
  startParticipantRoomChannel(!data.game_started);
  if (data.game_started) {
    stopWaitingPoll();
    connected(true, "Game started");
    showView("participant");
  } else {
    showWaitingRoom();
  }
}
function showWaitingRoom() {
  $("waiting-room-title").textContent = currentRoom?.name || "You’re on the list!";
  $("waiting-participant-name").textContent = currentParticipant?.name || "Participant";
  $("waiting-room-code").textContent = currentRoom?.code || "—";
  showView("waiting");
}
function startParticipantRoomChannel(waitForStart = false) {
  stopWaitingRoom();
  if (!currentRoom || !currentParticipant) return;
  participantChannel = supabase.channel(`bingo-room-${currentRoom.id}`)
    .on("broadcast", { event: "game_started" }, () => checkGameStarted())
    .on("broadcast", { event: "room_reset" }, handleParticipantRoomReset)
    .subscribe(status => {
      if (status === "SUBSCRIBED") {
        connected(true, waitForStart ? "Waiting for start" : "Game started");
        checkGameStarted();
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") connected(false);
    });
  if (waitForStart) {
    // Low-frequency fallback in case a device briefly loses its realtime connection.
    waitingCheckTimer = setInterval(checkGameStarted, 15000);
  }
}
function stopWaitingPoll() {
  if (waitingCheckTimer) clearInterval(waitingCheckTimer);
  waitingCheckTimer = null;
}
function stopWaitingRoom() {
  stopWaitingPoll();
  if (participantChannel) supabase.removeChannel(participantChannel);
  participantChannel = null;
}
function participantSessionWasDeleted(error) {
  return /participant session.*not found/i.test(error?.message || "");
}
function handleParticipantRoomReset() {
  const roomCode = currentRoom?.code || DEFAULT_CODE;
  stopWaitingRoom();
  currentParticipant = null;
  currentRoom = null;
  currentCard = [];
  activeSquare = null;
  if ($("square-dialog").open) $("square-dialog").close();
  localStorage.removeItem(STORAGE_KEY);
  if (roomCode) $("room-code").value = roomCode;
  showView("welcome");
  connected(true, "Connected");
  message("join-message", "The organiser reset this room. Your card and progress were cleared; please register again.", true);
}
async function checkGameStarted() {
  if (!currentParticipant || !currentRoom) return;
  const { data, error } = await supabase.rpc("get_my_bingo_participant", {
    p_session_token: currentParticipant.token,
    p_room_code: currentRoom.code
  });
  if (error) {
    if (participantSessionWasDeleted(error)) handleParticipantRoomReset();
    return;
  }
  if (!data) return;
  currentCard = data.card;
  if (data.game_started) {
    stopWaitingPoll();
    drawCard();
    connected(true, "Game started");
    showView("participant");
  }
}
async function restoreParticipantSession() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch { saved = null; }
  if (!saved?.token || !saved?.code) return;
  if (DEFAULT_CODE && DEFAULT_CODE.toUpperCase() !== saved.code.toUpperCase()) return;
  const { data, error } = await supabase.rpc("get_my_bingo_participant", {
    p_session_token: saved.token,
    p_room_code: saved.code
  });
  if (error || !data?.participant_id) {
    localStorage.removeItem(STORAGE_KEY);
    $("room-code").value = saved.code.toUpperCase();
    if (error) message("join-message", "Your saved session could not be restored. Please register for the room again.");
    return;
  }
  setParticipantSession(data, saved.token, saved.code);
}

$("square-form").addEventListener("submit", async e => {
  if (e.submitter?.value === "cancel") return;
  e.preventDefault();
  if (!currentParticipant || activeSquare === null) return;
  const name = $("colleague-name").value.trim();
  if (!name) return message("square-error", "Please enter a colleague's name.");
  if (name.toLowerCase() === currentParticipant.name.toLowerCase()) return message("square-error", "Please enter another colleague, not your own name.");
  const duplicate = currentCard.some((c, i) => i !== activeSquare && c.name?.toLowerCase() === name.toLowerCase());
  if (duplicate) return message("square-error", "Use a different colleague for each square.");
  $("save-square").disabled = true;
  const { error } = await supabase.rpc("set_bingo_square", {
    p_session_token: currentParticipant.token,
    p_square_index: activeSquare,
    p_colleague_name: name
  });
  $("save-square").disabled = false;
  if (error) {
    if (participantSessionWasDeleted(error)) return handleParticipantRoomReset();
    return message("square-error", error.message);
  }
  currentCard = currentCard.map((c, i) => i === activeSquare ? { ...c, name } : c);
  $("square-dialog").close();
  drawCard();
});

$("join-button").addEventListener("click", joinRoom);
$("room-code").value = DEFAULT_CODE.toUpperCase();
$("room-code").addEventListener("input", e => e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6));
async function joinRoom() {
  const code = $("room-code").value.trim().toUpperCase();
  const name = $("participant-name").value.trim();
  message("join-message", "");
  if (code.length !== 6) return message("join-message", "Enter the six-character event room code.");
  if (!name) return message("join-message", "Please enter your name.");
  $("join-button").disabled = true;
  $("join-button").textContent = "Joining…";
  const token = crypto.randomUUID();
  const { data, error } = await supabase.rpc("join_bingo_room", {
    p_room_code: code, p_participant_name: name, p_session_token: token
  });
  $("join-button").disabled = false;
  $("join-button").textContent = "Register for the game";
  if (error) return message("join-message", error.message);
  setParticipantSession(data, token, code);
}
function leaveParticipantSession() {
  stopWaitingRoom();
  currentParticipant = null;
  currentRoom = null;
  currentCard = [];
  localStorage.removeItem(STORAGE_KEY);
  showView("welcome");
}
$("leave-button").addEventListener("click", leaveParticipantSession);
$("submit-bingo").addEventListener("click", async () => {
  if (!currentParticipant) return;
  $("submit-bingo").disabled = true;
  const { error } = await supabase.rpc("submit_bingo_card", { p_session_token: currentParticipant.token });
  if (error) {
    if (participantSessionWasDeleted(error)) return handleParticipantRoomReset();
    message("submission-message", error.message);
    drawCard();
    return;
  }
  message("submission-message", "Your card has been submitted to the organiser for verification.", true);
});

// Organiser dashboard and realtime subscriptions
$("organiser-link").addEventListener("click", () => { showView("organiser"); checkAdminSession(); });
$("organiser-login-button").addEventListener("click", adminLogin);
$("organiser-logout").addEventListener("click", async () => {
  stopAdminRealtime();
  await supabase.auth.signOut();
  adminRoom = null;
  $("organiser-login").classList.remove("hidden");
  $("organiser-panel").classList.add("hidden");
  $("organiser-logout").classList.add("hidden");
});
async function adminLogin() {
  message("organiser-login-message", "");
  const { error } = await supabase.auth.signInWithPassword({
    email: $("organiser-email").value,
    password: $("organiser-password").value
  });
  if (error) return message("organiser-login-message", error.message);
  await loadAdmin();
}
async function checkAdminSession() {
  const { data } = await supabase.auth.getSession();
  if (data.session) await loadAdmin();
}
async function loadAdmin() {
  stopAdminRealtime();
  const { data, error } = await supabase.rpc("get_my_bingo_room");
  if (error) return message("organiser-login-message", error.message);
  adminRoom = data;
  $("organiser-login").classList.add("hidden");
  $("organiser-panel").classList.remove("hidden");
  $("organiser-logout").classList.remove("hidden");
  $("admin-room-code").textContent = data.room_code;
  $("admin-room-name").value = data.room_name;
  $("admin-capacity").value = data.capacity;
  $("admin-room-state").value = data.status;
  $("room-status").textContent = data.game_started ? "game started" : data.status;
  $("prompt-list").value = data.prompts.join("\n");
  updateGameControls();
  updateJoinLinkAndQr();
  await refreshAdmin();
  startAdminRealtime();
}
function updateGameControls() {
  const started = !!adminRoom?.game_started;
  $("game-state-title").textContent = started ? "Game is in progress" : "Game not started";
  $("game-state-copy").textContent = started
    ? "All registered participants have been released into the Bingo game. New registrations are locked."
    : "Participants can register and wait here until you start. You can reset the room later to clear the round and reopen registration.";
  const count = Number(($("admin-participant-count").textContent || "0").split(" /")[0]);
  $("start-game").disabled = started || count < 1;
  $("start-game").textContent = started ? "Game already started" : "Start game for everyone";
  $("admin-room-state").disabled = started;
  $("reset-room").disabled = !started && count === 0 && adminRoom?.status === "open";
}
function updateJoinLinkAndQr() {
  const url = new URL(location.href);
  url.searchParams.set("room", adminRoom.room_code);
  $("share-link").value = url.toString();
  const holder = $("qr-code");
  holder.innerHTML = "";
  if (window.QRCode) {
    new window.QRCode(holder, {
      text: url.toString(), width: 184, height: 184,
      colorDark: "#172b4d", colorLight: "#ffffff",
      correctLevel: window.QRCode.CorrectLevel.H
    });
  } else {
    holder.textContent = "QR library could not be loaded. You can still copy the join link.";
  }
}
function downloadQr() {
  const holder = $("qr-code");
  const canvas = holder.querySelector("canvas");
  const image = holder.querySelector("img");
  const href = canvas?.toDataURL("image/png") || image?.src;
  if (!href) return message("qr-message", "Generate the QR code before downloading it.");
  const link = document.createElement("a");
  link.href = href;
  link.download = `people-bingo-${adminRoom.room_code}.png`;
  link.click();
  message("qr-message", "QR code downloaded.", true);
}
async function refreshAdmin() {
  if (!adminRoom) return;
  if (adminRefreshInFlight) { adminRefreshQueued = true; return; }
  adminRefreshInFlight = true;
  try {
    const { data, error } = await supabase.rpc("get_bingo_admin_overview");
    if (error) throw error;
    $("admin-participant-count").textContent = `${data.participant_count} / ${adminRoom.capacity}`;
    $("admin-submission-count").textContent = data.submission_count;
    $("admin-winner-count").textContent = data.winner_count;
    $("room-status").textContent = adminRoom.game_started ? "game started" : adminRoom.status;
    updateGameControls();
    $("participant-list").innerHTML = data.participants.map(p =>
      `<div class="participant-row"><div><strong>${safeText(p.name)}</strong><small>Joined ${new Date(p.joined_at).toLocaleString()}</small></div><small>${p.completed_count}/16 squares</small></div>`
    ).join("") || '<p class="muted">No participants have joined yet.</p>';
    $("submission-list").innerHTML = data.submissions.map(s =>
      `<div class="submission-row"><div><strong>${safeText(s.participant_name)}</strong><small>Submitted ${new Date(s.submitted_at).toLocaleString()} · ${s.status}</small></div><div class="submission-actions">${s.status === "pending" ? `<button class="button button-secondary" data-review="approved" data-id="${s.id}">Approve</button><button class="button button-quiet" data-review="rejected" data-id="${s.id}">Reject</button>` : `<span class="status-tag">${safeText(s.status)}</span>`}</div></div>`
    ).join("") || '<p class="muted">No submissions yet.</p>';
    $("submission-list").querySelectorAll("button[data-review]").forEach(b =>
      b.addEventListener("click", () => reviewSubmission(b.dataset.id, b.dataset.review))
    );
  } catch (error) {
    console.error("Dashboard refresh failed", error);
  } finally {
    adminRefreshInFlight = false;
    if (adminRefreshQueued) {
      adminRefreshQueued = false;
      refreshAdmin();
    }
  }
}
function queueAdminRefresh() {
  clearTimeout(adminRefreshTimer);
  adminRefreshTimer = setTimeout(refreshAdmin, 180);
}
function startAdminRealtime() {
  if (!adminRoom) return;
  const channelName = `bingo-admin-${adminRoom.id}`;
  adminChannel = supabase.channel(channelName)
    .on("postgres_changes", {
      event: "*", schema: "public", table: "bingo_participants",
      filter: `room_id=eq.${adminRoom.id}`
    }, queueAdminRefresh)
    .on("postgres_changes", {
      event: "*", schema: "public", table: "bingo_submissions",
      filter: `room_id=eq.${adminRoom.id}`
    }, queueAdminRefresh)
    .subscribe(status => {
      if (status === "SUBSCRIBED") connected(true, "Live updates");
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") connected(false);
    });
}
function stopAdminRealtime() {
  clearTimeout(adminRefreshTimer);
  adminRefreshTimer = null;
  if (adminChannel) supabase.removeChannel(adminChannel);
  adminChannel = null;
  adminRefreshInFlight = false;
  adminRefreshQueued = false;
}
async function reviewSubmission(id, status) {
  const { error } = await supabase.rpc("review_bingo_submission", {
    p_submission_id: id, p_decision: status
  });
  if (error) alert(error.message);
  else await refreshAdmin();
}
$("start-game").addEventListener("click", async () => {
  if (!adminRoom || adminRoom.game_started) return;
  const count = Number(($("admin-participant-count").textContent || "0").split(" /")[0]);
  if (!count) return message("start-game-message", "Wait until at least one participant has registered.");
  const confirmed = window.confirm(`Start the Bingo game for all ${count} registered participant(s)? New registrations will be locked.`);
  if (!confirmed) return;
  $("start-game").disabled = true;
  const { data, error } = await supabase.rpc("start_bingo_game");
  if (error) {
    message("start-game-message", error.message);
    updateGameControls();
    return;
  }
  adminRoom.game_started = true;
  adminRoom.status = "closed";
  $("admin-room-state").value = "closed";
  updateGameControls();
  message("start-game-message", `Game started for ${data.participant_count} registered participant(s).`, true);
  const channel = supabase.channel(`bingo-room-${adminRoom.id}`);
  try {
    await new Promise(resolve => {
      channel.subscribe(status => {
        if (status === "SUBSCRIBED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") resolve();
      });
    });
    await channel.send({ type: "broadcast", event: "game_started", payload: { started_at: data.started_at } });
  } finally {
    supabase.removeChannel(channel);
  }
  await refreshAdmin();
});
$("reset-room").addEventListener("click", async () => {
  if (!adminRoom) return;
  const count = Number(($("admin-participant-count").textContent || "0").split(" /")[0]);
  const confirmed = window.confirm(
    `Reset room ${adminRoom.room_code}? This permanently deletes ${count} registered participant(s), every saved Bingo card and all submissions. The room will then reopen for fresh registration. This cannot be undone.`
  );
  if (!confirmed) return;

  const button = $("reset-room");
  button.disabled = true;
  message("reset-room-message", "Resetting room…");
  const { data, error } = await supabase.rpc("reset_bingo_room");
  if (error) {
    message("reset-room-message", error.message);
    updateGameControls();
    return;
  }

  adminRoom.game_started = false;
  adminRoom.game_started_at = null;
  adminRoom.status = "open";
  $("admin-room-state").value = "open";
  updateGameControls();

  const channel = supabase.channel(`bingo-room-${adminRoom.id}`);
  try {
    await new Promise(resolve => {
      channel.subscribe(status => {
        if (status === "SUBSCRIBED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") resolve();
      });
    });
    await channel.send({ type: "broadcast", event: "room_reset", payload: { reset_at: data.reset_at } });
  } finally {
    supabase.removeChannel(channel);
  }

  message("reset-room-message", `Room reopened. Deleted ${data.participant_count} participant(s) and ${data.submission_count} submission(s).`, true);
  await refreshAdmin();
});
$("refresh-admin").addEventListener("click", refreshAdmin);
$("save-room").addEventListener("click", async () => {
  const { error } = await supabase.rpc("update_bingo_room", {
    p_room_name: $("admin-room-name").value.trim(),
    p_capacity: Number($("admin-capacity").value),
    p_status: $("admin-room-state").value
  });
  if (error) return message("room-save-message", error.message);
  adminRoom.room_name = $("admin-room-name").value.trim();
  adminRoom.capacity = Number($("admin-capacity").value);
  adminRoom.status = $("admin-room-state").value;
  message("room-save-message", "Room settings saved.", true);
  updateGameControls();
  await refreshAdmin();
});
$("save-prompts").addEventListener("click", async () => {
  const prompts = $("prompt-list").value.split("\n").map(x => x.trim()).filter(Boolean);
  if (prompts.length !== CARD_SIZE) return message("prompt-save-message", `Please provide exactly ${CARD_SIZE} non-empty statements. You currently have ${prompts.length}.`);
  const { error } = await supabase.rpc("update_bingo_prompts", { p_prompts: prompts });
  if (error) return message("prompt-save-message", error.message);
  message("prompt-save-message", "Statements saved. New cards will use the updated statements.", true);
});
$("copy-link").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("share-link").value);
    $("copy-link").textContent = "Copied";
    setTimeout(() => $("copy-link").textContent = "Copy", 1500);
  } catch {
    message("room-save-message", "Copy the join link from the field above.");
  }
});
$("download-qr").addEventListener("click", downloadQr);
$("export-participants").addEventListener("click", async () => {
  const { data, error } = await supabase.rpc("get_bingo_admin_overview");
  if (error) return alert(error.message);
  const rows = [["Name", "Joined", "Completed squares"], ...data.participants.map(p => [p.name, p.joined_at, p.completed_count])];
  const csv = rows.map(row => row.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const a = document.createElement("a"); a.href = url; a.download = "people-bingo-participants.csv"; a.click(); URL.revokeObjectURL(url);
});

supabase.auth.onAuthStateChange((_event, session) => {
  if (session && !$("organiser-view").classList.contains("hidden")) loadAdmin();
});
if (SUPABASE_URL.includes("YOUR-PROJECT") || SUPABASE_ANON_KEY.includes("YOUR_SUPABASE")) {
  message("join-message", "Setup required: add your Supabase URL and anon key in config.js. See README.");
} else {
  connected(true, "Connected");
  restoreParticipantSession();
}
