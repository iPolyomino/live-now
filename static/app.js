"use strict";

const storageKey = "live-now:saved";
const byId = (id) => document.getElementById(id);
const player = byId("player");
const autoSwitch = byId("auto-switch");
const interval = byId("interval");
const progress = byId("progress");
const countdown = byId("countdown");
const nextButton = byId("next");
const muteButton = byId("mute-player");
const saveCurrent = byId("save-current");
const connection = byId("connection");
const connectionStatus = byId("connection-status");
const cardTemplate = byId("live-card");
const startFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" });
const countFormat = new Intl.NumberFormat("ja-JP");
const isIOS = /\b(iPhone|iPad|iPod)\b/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let recentLives = [];
let playing = null;
let muted = true;
let lastPlayedLatestId = null;
let saved = readSaved();
let deadline = 0;
let timer;

function readSaved() {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(entries) ? entries.filter((live) =>
      live && typeof live.id === "string" && /^\d+$/.test(live.id)
      && typeof live.screen_id === "string" && /^[a-z\d_:-]+$/i.test(live.screen_id)
      && typeof live.title === "string" && typeof live.broadcaster_name === "string"
    ) : [];
  } catch {
    return [];
  }
}

function toggleSaved(live) {
  saved = isSaved(live) ? saved.filter((entry) => entry.id !== live.id) : [live, ...saved];
  try {
    localStorage.setItem(storageKey, JSON.stringify(saved));
    byId("storage-error").hidden = true;
  } catch {
    byId("storage-error").hidden = false;
  }
  renderLists();
}

function isSaved(live) {
  return saved.some((entry) => entry.id === live.id);
}

function liveTitle(live) {
  return live.title || "ライブ配信";
}

function setImage(container, source, { avatar = false, lazy = false } = {}) {
  const current = container.firstElementChild;
  if (current?.getAttribute("src") === source) return;
  if (typeof source !== "string" || !/^https:\/\/[a-z\d.-]+\.twitcasting\.tv\//i.test(source)) {
    current?.remove();
    return;
  }

  const image = document.createElement("img");
  image.alt = "";
  image.referrerPolicy = "no-referrer";
  if (avatar) image.className = "avatar";
  if (lazy) image.loading = "lazy";
  image.onerror = () => { image.hidden = true; };
  image.src = source;
  container.replaceChildren(image);
}

function renderList(name, lives) {
  const list = byId(`${name}-list`);
  const previous = new Map(Array.from(list.children, (card) => [card.dataset.id, card]));
  const scrollTop = list.scrollTop;
  const anchor = scrollTop > 0
    ? Array.from(list.children).find((card) => card.getBoundingClientRect().bottom > list.getBoundingClientRect().top)
    : null;
  const anchorTop = anchor?.getBoundingClientRect().top;

  lives.forEach((live, index) => {
    const card = previous.get(live.id) ?? cardTemplate.content.firstElementChild.cloneNode(true);
    previous.delete(live.id);
    card.dataset.id = live.id;
    card.dataset.playing = String(playing?.id === live.id);
    const open = card.querySelector(".open-live");
    if (playing?.id === live.id) open.setAttribute("aria-current", "true");
    else open.removeAttribute("aria-current");
    open.onclick = () => {
      play(live);
      resetTimer();
    };
    card.querySelector(".card-title").textContent = liveTitle(live);
    card.querySelector(".card-byline > span:last-child").textContent = live.broadcaster_name;
    setImage(card.querySelector(".thumbnail"), live.thumbnail, { lazy: true });
    setImage(card.querySelector(".card-avatar"), live.avatar, { avatar: true, lazy: true });
    const save = card.querySelector(".save-live");
    const marked = isSaved(live);
    save.textContent = marked ? "★" : "☆";
    save.setAttribute("aria-pressed", String(marked));
    save.setAttribute("aria-label", `Favorite — ${liveTitle(live)}`);
    save.onclick = () => toggleSaved(live);
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] ?? null);
  });
  for (const card of previous.values()) {
    if (card.contains(document.activeElement)) list.focus({ preventScroll: true });
    card.remove();
  }

  if (anchor?.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  else list.scrollTop = scrollTop;
  list.hidden = lives.length === 0;
  byId(`${name}-empty`).hidden = !list.hidden;
}

function renderIncomingCount() {
  const now = Math.floor(Date.now() / 1000);
  const count = recentLives.filter(({ created }) => created > now - 60 && created <= now).length;
  const label = `直近1分：${count}件`;
  const counter = byId("incoming-count");
  if (counter.textContent !== label) counter.textContent = label;
}

function renderLists() {
  renderList("incoming", recentLives);
  renderIncomingCount();
  renderList("saved", saved);
  byId("saved-count").textContent = `${saved.length}件`;
  const marked = playing !== null && isSaved(playing);
  saveCurrent.textContent = marked ? "★" : "☆";
  saveCurrent.setAttribute("aria-pressed", String(marked));
  nextButton.disabled = !recentLives[0] || recentLives[0].id === playing?.id;
}

function renderDetails(live) {
  byId("live-title").textContent = liveTitle(live);
  byId("broadcaster").textContent = live.broadcaster_name;
  setImage(byId("broadcaster-avatar"), live.avatar, { avatar: true });
  const subtitle = typeof live.subtitle === "string" ? live.subtitle.trim() : "";
  const comment = typeof live.last_owner_comment === "string" ? live.last_owner_comment.trim() : "";
  const subtitleElement = byId("live-subtitle");
  subtitleElement.textContent = subtitle;
  subtitleElement.hidden = !subtitle;
  const commentElement = byId("owner-comment");
  commentElement.textContent = comment ? `配信者コメント：${comment}` : "";
  commentElement.hidden = !comment || comment === subtitle;

  const started = new Date(live.created * 1000);
  const start = Number.isFinite(live.created) && !Number.isNaN(started.getTime()) ? startFormat.format(started) : "";
  showFact("live-start", start);
  showFact("live-viewers", Number.isFinite(live.current_view_count) ? `${countFormat.format(live.current_view_count)} 人` : "");
  showFact("live-comments", Number.isFinite(live.comment_count) ? `${countFormat.format(live.comment_count)} 件` : "");

  const tags = byId("live-tags");
  const items = Array.isArray(live.tags) ? live.tags.filter((tag) => typeof tag === "string" && tag.trim()) : [];
  tags.replaceChildren(...items.map((tag) => {
    const item = document.createElement("li");
    item.textContent = tag;
    return item;
  }));
  tags.hidden = items.length === 0;

  const channel = `https://twitcasting.tv/${live.screen_id}`;
  const movieLink = `${channel}/movie/${live.id}`;
  byId("official-link").href = live.link === movieLink ? movieLink : channel;
}

function showFact(id, text) {
  const value = byId(id);
  value.textContent = text;
  value.parentElement.hidden = !text;
}

function loadPlayer(live) {
  const channel = `https://twitcasting.tv/${live.screen_id}`;
  const embed = new URL(`${channel}/embeddedplayer/live`);
  embed.searchParams.set("auto_play", "true");
  embed.searchParams.set("default_mute", String(muted));
  player.src = embed.href;
}

function play(live) {
  if (!live) return;
  if (live.id === recentLives[0]?.id) lastPlayedLatestId = live.id;
  if (live.id === playing?.id) return;
  playing = live;
  renderDetails(live);
  byId("waiting").hidden = true;
  byId("details").hidden = false;
  player.hidden = false;
  byId("playback-help").hidden = !isIOS;
  muteButton.hidden = isIOS;
  muteButton.disabled = isIOS;
  loadPlayer(live);
  renderLists();
}

function nextAutomaticLive() {
  const latest = recentLives[0];
  if (!latest) return;
  if (latest.id !== lastPlayedLatestId) return latest;

  const position = recentLives.findIndex((live) => live.id === playing?.id);
  if (position >= 0) return recentLives[position + 1];
}

function updateTimer() {
  const remaining = Math.max(0, deadline - performance.now());
  progress.value = progress.max - remaining / 1000;
  countdown.textContent = `あと ${Math.ceil(remaining / 1000)} 秒`;
  if (remaining === 0) {
    play(nextAutomaticLive());
    deadline = performance.now() + progress.max * 1000;
  }
}

function resetTimer() {
  clearInterval(timer);
  progress.max = Number(interval.value);
  progress.value = 0;
  if (autoSwitch.checked && playing) {
    deadline = performance.now() + progress.max * 1000;
    updateTimer();
    timer = setInterval(updateTimer, 100);
  } else {
    countdown.textContent = autoSwitch.checked ? "ライブ待ち" : "自動切替オフ";
  }
}

const events = new EventSource("/api/events");
events.onopen = () => {
  connection.dataset.state = "online";
  connectionStatus.textContent = "接続済み";
};
events.onerror = () => {
  const closed = events.readyState === EventSource.CLOSED;
  connection.dataset.state = closed ? "offline" : "reconnecting";
  connectionStatus.textContent = closed ? "切断" : "再接続中";
};
events.addEventListener("history", ({ data }) => {
  recentLives = JSON.parse(data);
  if (!playing && recentLives[0]) {
    play(recentLives[0]);
    resetTimer();
  } else {
    const current = recentLives.find((live) => live.id === playing?.id);
    if (current) {
      playing = current;
      renderDetails(current);
    }
    renderLists();
  }
});

autoSwitch.addEventListener("change", resetTimer);
interval.addEventListener("change", resetTimer);
nextButton.addEventListener("click", () => {
  play(recentLives[0]);
  resetTimer();
});
saveCurrent.addEventListener("click", () => {
  if (playing) toggleSaved(playing);
});
muteButton.addEventListener("click", () => {
  if (isIOS || !playing) return;
  muted = !muted;
  muteButton.setAttribute("aria-pressed", String(muted));
  loadPlayer(playing);
});
window.addEventListener("storage", (event) => {
  if (event.key === storageKey || event.key === null) {
    saved = readSaved();
    renderLists();
  }
});
renderLists();
setInterval(renderIncomingCount, 1000);
resetTimer();
