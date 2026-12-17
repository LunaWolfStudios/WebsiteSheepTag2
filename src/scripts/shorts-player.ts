/**
 * The /shorts player and gallery.
 *
 * The feed is a native scroll-snap column with one screen per short, so a swipe is the browser's
 * own scrolling. Three YouTube players are parked over the short on screen and its neighbours:
 * the neighbours load, buffer and pause at the start, so the next short plays the moment it
 * arrives. Moving an iframe in the document reloads it, so a player only ever changes its offset.
 */
import {
  SHORTS_PLAYLIST,
  cardUrl,
  posterUrl,
  shortInfo,
  shortTitle,
  shortUrl,
  type Short,
} from "../data/youtube";

interface YTPlayer {
  loadVideoById(id: string): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  mute(): void;
  unMute(): void;
  setVolume(volume: number): void;
  setPlaybackRate(rate: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getPlaylist(): string[] | null;
  getIframe(): HTMLIFrameElement;
  destroy(): void;
}
interface YTNamespace {
  Player: new (target: HTMLElement, options: Record<string, unknown>) => YTPlayer;
}
declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_HOST = "https://www.youtube.com";
const ENDED = 0;
const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;

/** The most videos the embed hands back for a playlist. */
const PLAYLIST_LIMIT = 200;
const STEP_MS = 420;
const NEW_FOR_MS = 3 * 24 * 60 * 60 * 1000;
const MUTED_KEY = "st2-shorts-muted";
const VOLUME_KEY = "st2-shorts-volume";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const root = $("shorts");
const player = $("shorts-player");
const backdrop = $("shorts-backdrop");
const feed = $("shorts-feed");
const seek = $<HTMLInputElement>("shorts-seek");
const unmuteButton = $<HTMLButtonElement>("shorts-unmute");
const soundButton = $<HTMLButtonElement>("shorts-sound");
const volumeInput = $<HTMLInputElement>("shorts-volume");
const youtubeLink = $<HTMLAnchorElement>("shorts-youtube");
const fullscreenButton = $<HTMLButtonElement>("shorts-fullscreen");
const grid = $("shorts-grid");
const cardTemplate = $<HTMLTemplateElement>("short-card-template");

let shorts: Short[] = JSON.parse($("shorts-data").textContent || "[]");
/** Shorts with a page of their own. Anything newer is linked by query string until the next deploy. */
const built = new Set(shorts.map((s) => s.id));

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const inGallery = () => root.dataset.view === "gallery";
const setFlag = (name: string, on: boolean) => player.classList.toggle(name, on);

/* Saved settings. Storage can be switched off, which only costs remembering them. */
const recall = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const remember = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not remembered */
  }
};

/* Dates ------------------------------------------------------------------ */

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["week", 604_800],
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];
function age(published: string) {
  if (!published) return "Just out";
  const seconds = (Date.now() - Date.parse(published)) / 1000;
  const [unit, size] = UNITS.find(([, s]) => seconds >= s) ?? ["minute", 60];
  return relative.format(-Math.floor(seconds / size), unit);
}

/* Feed ------------------------------------------------------------------- */

let active = 0;
let moved = false;
let atRest = true;

function renderFeed() {
  feed.querySelectorAll(".short").forEach((el) => el.remove());
  $("shorts-pin").after(
    ...shorts.map((short) => {
      const article = document.createElement("article");
      article.className = "short";
      article.dataset.id = short.id;

      const video = document.createElement("div");
      video.className = "short-video";
      const poster = new Image();
      poster.alt = "";
      poster.decoding = "async";
      poster.loading = "lazy";
      // A short fresh off the upload can be missing its vertical frame for a while.
      poster.addEventListener("error", () => (poster.src = cardUrl(short.id)), { once: true });
      poster.src = posterUrl(short.id);
      video.append(poster);

      const meta = document.createElement("div");
      meta.className = "short-meta";
      const title = document.createElement("h2");
      title.textContent = short.title;
      const date = document.createElement("p");
      date.textContent = shortInfo(short, age(short.published));
      meta.append(title, date);

      article.append(video, meta);
      return article;
    }),
  );
}

const sectionOf = (id: string) => feed.querySelector<HTMLElement>(`.short[data-id="${CSS.escape(id)}"]`);

function showError(id: string, message: string) {
  const video = sectionOf(id)?.querySelector(".short-video");
  if (!video || video.querySelector(".short-error")) return;
  const box = document.createElement("div");
  box.className = "short-error";
  const text = document.createElement("p");
  text.textContent = message;
  const link = document.createElement("a");
  link.className = "btn btn--primary btn--sm";
  link.href = shortUrl(id);
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Watch on YouTube";
  box.append(text, link);
  video.append(box);
}

const following = (i: number) => (i + 1 < shorts.length ? i + 1 : 0);

/* Players ---------------------------------------------------------------- */

interface Slot {
  el: HTMLElement;
  player: YTPlayer | null;
  ready: boolean;
  id: string;
}
let slots: Slot[] = [];
let current: Slot | null = null;
let userPaused = false;
const failed = new Set<string>();

function createSlot(onReady: (slot: Slot) => void): Slot {
  const el = document.createElement("div");
  el.className = "short-slot";
  const target = document.createElement("div");
  el.append(target);
  feed.append(el);
  const slot: Slot = { el, player: null, ready: false, id: "" };
  slot.player = new window.YT!.Player(target, {
    host: YT_HOST,
    width: "100%",
    height: "100%",
    playerVars: {
      controls: 0,
      disablekb: 1,
      fs: 0,
      iv_load_policy: 3,
      playsinline: 1,
      rel: 0,
    },
    events: {
      onReady: () => {
        slot.ready = true;
        slot.player!.getIframe().tabIndex = -1;
        onReady(slot);
      },
      onStateChange: (e: { data: number }) => onState(slot, e.data),
      onError: () => onError(slot),
      onAutoplayBlocked: () => {
        if (slot === current) playMuted();
      },
    },
  });
  return slot;
}

/** Puts a short into a slot. It starts by itself, and onState pauses it if it isn't on screen. */
function load(slot: Slot, index: number) {
  slot.id = shorts[index].id;
  slot.el.classList.remove("is-live");
  slot.el.style.setProperty("--at", String(index));
  if (!slot.ready) return;
  if (slot === current) applySound();
  else slot.player!.mute();
  slot.player!.setPlaybackRate(1);
  slot.player!.loadVideoById(slot.id);
}

/** Buffers the shorts either side, reusing whichever players have fallen out of reach. */
function primeNeighbours() {
  if (!atRest || !current?.ready || current.player!.getPlayerState() !== PLAYING) return;
  const near = [following(active), active - 1].filter((i) => i >= 0 && i !== active);
  const wanted = new Set([active, ...near].map((i) => shorts[i].id));
  for (const i of near) {
    const id = shorts[i].id;
    if (failed.has(id) || slots.some((s) => s.id === id)) continue;
    const spare = slots.find((s) => s !== current && s.ready && !wanted.has(s.id));
    if (spare) load(spare, i);
  }
}

function activate(index: number) {
  const { id } = shorts[index];
  const outgoing = current;
  active = index;
  userPaused = false;
  setFast(false);
  setPaused(false);
  lastTime = 0;
  showProgress(0);
  if (atRest) showBackdrop(id);
  youtubeLink.href = shortUrl(id);
  markCurrentCard();
  if (!slots.length) return;

  current =
    slots.find((s) => s.id === id) ?? slots.find((s) => s !== outgoing && s.ready) ?? outgoing ?? slots[0];
  if (outgoing && outgoing !== current && outgoing.ready) outgoing.player!.pauseVideo();

  if (failed.has(id)) {
    setLoading(false);
    skipSoon();
    return;
  }
  if (current.id !== id) load(current, index);
  else if (current.ready) start(current);
  setLoading(true);
  watchForSilence();
}

function start(slot: Slot) {
  applySound();
  if (slot.player!.getCurrentTime() > 0.2) slot.player!.seekTo(0, true);
  slot.player!.playVideo();
  if (slot.player!.getPlayerState() === PLAYING) onState(slot, PLAYING);
}

function onState(slot: Slot, state: number) {
  if (slot !== current || inGallery()) {
    if (state === PLAYING) {
      slot.player!.pauseVideo();
      if (slot !== current) slot.player!.seekTo(0, true);
    }
    return;
  }
  if (state === PLAYING) {
    window.clearTimeout(silenceTimer);
    setLoading(false);
    userPaused = false;
    setPaused(false);
    slot.el.classList.add("is-live");
    foldExitLabel();
    offerSound();
    requestAnimationFrame(tick);
    primeNeighbours();
  } else if (state === BUFFERING) {
    setLoading(true);
  } else if (state === PAUSED) {
    // Late news from a slot that was paused while it buffered, unless it's still paused shortly.
    window.setTimeout(() => {
      if (slot !== current || slot.player!.getPlayerState() !== PAUSED) return;
      if (!userPaused && performance.now() - unmutedAt < 2000) playMuted();
      else setPaused(true);
    }, 250);
  } else if (state === ENDED) {
    advance();
  }
}

function onError(slot: Slot) {
  if (!slot.id) return;
  failed.add(slot.id);
  showError(slot.id, "This short can't play here.");
  if (slot === current) {
    window.clearTimeout(silenceTimer);
    setLoading(false);
    skipSoon();
  }
}

let skipTimer = 0;
function skipSoon() {
  window.clearTimeout(skipTimer);
  if (failed.size >= shorts.length) return;
  const from = active;
  skipTimer = window.setTimeout(() => {
    if (active === from && !inGallery()) go(following(from));
  }, 2500);
}

/** Plays on to the next short. In a background tab it waits, rather than looping unseen. */
function advance() {
  if (document.hidden) {
    document.addEventListener("visibilitychange", advance, { once: true });
    return;
  }
  if (inGallery()) return;
  if (shorts.length === 1) start(current!);
  else go(following(active));
}

/* The way out says "View all" when a short opens and while it's paused. Once it has played for a
   moment only the arrow stays. */
const QUIET_MS = 3000;
let quietTimer = 0;
function showExitLabel() {
  window.clearTimeout(quietTimer);
  quietTimer = 0;
  setFlag("is-quiet", false);
}
function foldExitLabel() {
  if (!quietTimer) quietTimer = window.setTimeout(() => setFlag("is-quiet", true), QUIET_MS);
}

function setPaused(on: boolean) {
  setFlag("is-paused", on);
  if (on) showExitLabel();
}

function togglePlay() {
  if (!current?.ready) return;
  if (current.player!.getPlayerState() === PLAYING) {
    userPaused = true;
    current.player!.pauseVideo();
    setPaused(true);
  } else {
    setPaused(false);
    current.player!.playVideo();
  }
}

let loadingTimer = 0;
function setLoading(on: boolean) {
  window.clearTimeout(loadingTimer);
  if (on) loadingTimer = window.setTimeout(() => setFlag("is-loading", true), 400);
  else setFlag("is-loading", false);
}

let fast = false;
function setFast(on: boolean) {
  if (fast === on) return;
  fast = on;
  setFlag("is-fast", on);
  current?.player?.setPlaybackRate(on ? 2 : 1);
}

/* Sound ------------------------------------------------------------------
   Browsers refuse sound until the visitor has touched the page. The short is tried with sound
   first, falls back to playing muted, and picks the sound up on the first tap. Someone who lets
   the offer of sound pass doesn't want it, so it goes away and the rest of the visit is muted. */
const SOUND_OFFER_MS = 5000;
let soundOfferTimer = 0;
function offerSound() {
  if (!soundBlocked || muted || soundOfferTimer) return;
  soundOfferTimer = window.setTimeout(() => {
    soundOfferTimer = 0;
    if (!soundBlocked) return;
    soundBlocked = false;
    muted = true;
    applySound();
  }, SOUND_OFFER_MS);
}

let muted = recall(MUTED_KEY) === "1";
let volume = Number(recall(VOLUME_KEY) ?? 100);
let soundBlocked = false;
let unmutedAt = -Infinity;
let silenceTimer = 0;

function applySound() {
  const silent = muted || soundBlocked;
  setFlag("is-muted", silent);
  unmuteButton.classList.toggle("is-shown", soundBlocked && !muted);
  soundButton.setAttribute("aria-label", silent ? "Unmute" : "Mute");
  soundButton.title = silent ? "Unmute (M)" : "Mute (M)";
  volumeInput.value = String(silent ? 0 : volume);
  volumeInput.style.setProperty("--fill", `${volumeInput.value}%`);
  if (!current?.ready) return;
  if (silent) {
    current.player!.mute();
  } else {
    current.player!.setVolume(volume);
    current.player!.unMute();
  }
}

function playMuted() {
  soundBlocked = true;
  applySound();
  current?.player?.playVideo();
}

/** Not every browser reports a blocked start, so one that never gets going counts as blocked. */
function watchForSilence() {
  window.clearTimeout(silenceTimer);
  silenceTimer = window.setTimeout(() => {
    if (!current?.ready || userPaused || inGallery()) return;
    const state = current.player!.getPlayerState();
    if (state === PLAYING || state === BUFFERING) return;
    if (!soundBlocked && !muted) {
      playMuted();
      watchForSilence();
    } else {
      setLoading(false);
      setPaused(true);
    }
  }, 2500);
}

function unblockSound() {
  if (!soundBlocked || muted) return false;
  soundBlocked = false;
  unmutedAt = performance.now();
  applySound();
  return true;
}

function setMuted(on: boolean) {
  muted = on;
  soundBlocked = false;
  if (!on) {
    unmutedAt = performance.now();
    if (volume === 0) volume = 50;
  }
  remember(MUTED_KEY, on ? "1" : "0");
  applySound();
}

soundButton.addEventListener("click", () => {
  if (!unblockSound()) setMuted(!muted);
});
unmuteButton.addEventListener("click", unblockSound);
volumeInput.addEventListener("input", () => {
  volume = Number(volumeInput.value);
  remember(VOLUME_KEY, String(volume));
  setMuted(volume === 0);
});

/* Progress --------------------------------------------------------------- */

let scrubbing = false;

function showProgress(fraction: number) {
  seek.value = String(Math.round(fraction * 1000));
  seek.style.setProperty("--fill", `${fraction * 100}%`);
}

/* YouTube plays some embedded shorts on a loop and never says they ended, so the end is read off
   the clock: just before it, or by the position falling back to the start. */
const END_MARGIN = 0.15;
let ticking = 0;
let lastTime = 0;
function tick() {
  cancelAnimationFrame(ticking);
  if (!current?.ready || inGallery() || current.player!.getPlayerState() !== PLAYING) return;
  ticking = requestAnimationFrame(tick);
  const duration = current.player!.getDuration();
  if (scrubbing || !duration) return;
  const time = current.player!.getCurrentTime();
  const looped = lastTime > duration - 1.5 && time < 1;
  lastTime = time;
  if (looped || (time > 1 && time >= duration - END_MARGIN)) {
    lastTime = 0;
    advance();
    return;
  }
  showProgress(Math.min(1, time / duration));
}

seek.addEventListener("input", () => {
  if (!current?.ready) return;
  scrubbing = true;
  const fraction = Number(seek.value) / 1000;
  showProgress(fraction);
  current.player!.seekTo(fraction * current.player!.getDuration(), false);
});
seek.addEventListener("change", () => {
  scrubbing = false;
  lastTime = 0;
  if (current?.ready) current.player!.seekTo((Number(seek.value) / 1000) * current.player!.getDuration(), true);
});

function skipBy(seconds: number) {
  if (!current?.ready) return;
  lastTime = 0;
  const { player: p } = current;
  p!.seekTo(Math.max(0, Math.min(p!.getDuration() - 0.1, p!.getCurrentTime() + seconds)), true);
}

/* Moving between shorts --------------------------------------------------- */

let animation = 0;
let touching = false;
let settleTimer = 0;
const screenHeight = () => feed.clientHeight;
const ease = (t: number) => 1 - (1 - t) ** 4;

function stopAnimation() {
  if (!animation) return;
  cancelAnimationFrame(animation);
  animation = 0;
  feed.style.scrollSnapType = "";
}

function jumpTo(index: number) {
  stopAnimation();
  feed.scrollTop = index * screenHeight();
}

/** Keys, the wheel, the buttons and the end of a short all come through here. Swipes don't. */
function go(index: number) {
  if (index < 0 || index >= shorts.length || index === active) return;
  moved = true;
  const distance = Math.abs(index - active);
  atRest = false;
  activate(index);
  if (distance > 1 || reducedMotion.matches || document.hidden) {
    jumpTo(index);
    settle();
    return;
  }
  stopAnimation();
  const from = feed.scrollTop;
  const to = index * screenHeight();
  const began = performance.now();
  // Snapping would fight the animation for the scroll position.
  feed.style.scrollSnapType = "none";
  setFlag("is-moving", true);
  const frame = (now: number) => {
    const t = Math.min(1, Math.max(0, now - began) / STEP_MS);
    feed.scrollTop = from + (to - from) * ease(t);
    if (t < 1) animation = requestAnimationFrame(frame);
    else stopAnimation();
  };
  animation = requestAnimationFrame(frame);
}

const next = () => go(following(active));
const previous = () => go(active - 1);

function settle() {
  atRest = true;
  setFlag("is-moving", false);
  primeNeighbours();
  for (const slot of slots) if (slot !== current) slot.el.classList.remove("is-live");
  if (inGallery() || !shorts[active]) return;
  showBackdrop(shorts[active].id);
  history.replaceState(history.state, "", active === 0 ? "/shorts" : pathOf(shorts[active].id));
  $("shorts-live").textContent = shorts[active].title;
}

feed.addEventListener(
  "scroll",
  () => {
    if (inGallery()) return;
    atRest = false;
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      if (!touching) settle();
    }, 120);
    if (animation || touching) return;
    const index = Math.round(feed.scrollTop / screenHeight());
    if (index !== active && shorts[index]) {
      moved = true;
      activate(index);
    }
  },
  { passive: true },
);
feed.addEventListener(
  "touchstart",
  () => {
    touching = true;
    stopAnimation();
  },
  { passive: true },
);
for (const type of ["touchend", "touchcancel"] as const) {
  feed.addEventListener(
    type,
    (e) => {
      touching = e.touches.length > 0;
      // Lifting the finger already on the next short may not scroll any further.
      if (!touching) feed.dispatchEvent(new Event("scroll"));
    },
    { passive: true },
  );
}
new ResizeObserver(() => {
  if (!inGallery() && !touching) jumpTo(active);
}).observe(feed);

/* One short per flick. A trackpad keeps sending its fading momentum long after the fingers have
   left, so another step waits for a pause, or for the wheel to clearly speed up again. */
const WHEEL_REST_MS = 160;
const WHEEL_STALL_MS = 500;
let wheelAt = 0;
let wheelSum = 0;
let wheelSize = 0;
let wheelArmed = true;
let steppedAt = 0;
player.addEventListener(
  "wheel",
  (e) => {
    if (e.ctrlKey) return;
    e.preventDefault();
    const now = performance.now();
    const size = Math.abs(e.deltaY);
    const rested = now - steppedAt > STEP_MS;
    const notched = e.deltaMode !== 0 || (size >= 100 && size % 1 === 0 && size === wheelSize);
    const gap = now - wheelAt;
    // Momentum that only stalled picks up again weaker than it left off.
    const paused = gap > WHEEL_STALL_MS || (gap > WHEEL_REST_MS && size >= wheelSize);
    if (paused || (rested && (notched || size > wheelSize * 1.6 + 8))) {
      wheelArmed = wheelArmed || rested;
      wheelSum = 0;
    }
    wheelAt = now;
    wheelSize = size;
    if (!wheelArmed) return;
    wheelSum += e.deltaMode ? e.deltaY * 40 : e.deltaY;
    if (Math.abs(wheelSum) < 24) return;
    wheelArmed = false;
    steppedAt = now;
    if (wheelSum > 0) next();
    else previous();
    wheelSum = 0;
  },
  { passive: false },
);

/* Tap to pause, hold for double speed -------------------------------------- */

const HOLD_MS = 450;
let holdTimer = 0;
let swallowClick = false;
const onVideo = (e: Event) => (e.target as HTMLElement).closest(".short-video") && !(e.target as HTMLElement).closest("a");

feed.addEventListener("pointerdown", (e) => {
  swallowClick = false;
  if (!onVideo(e) || e.button !== 0) return;
  holdTimer = window.setTimeout(() => {
    if (current?.player?.getPlayerState() !== PLAYING) return;
    swallowClick = true;
    setFast(true);
  }, HOLD_MS);
});
const release = () => {
  window.clearTimeout(holdTimer);
  setFast(false);
};
for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, release);
const mouse = window.matchMedia("(hover: hover)");
feed.addEventListener("click", (e) => {
  if (swallowClick || (e.target as HTMLElement).closest("a, .shorts-pin")) return;
  if (!onVideo(e)) {
    // Clicking beside the video closes it, like any picture opened over a page.
    if (mouse.matches) leavePlayer();
    return;
  }
  if (!unblockSound()) togglePlay();
});

/* Buttons and keys --------------------------------------------------------- */

$("shorts-prev").addEventListener("click", previous);
$("shorts-next").addEventListener("click", next);
$("shorts-exit").addEventListener("click", leavePlayer);
$("shorts-play-latest").addEventListener("click", () => playFromGallery(0));

let toastTimer = 0;
function toast(message: string) {
  const el = $("shorts-toast");
  el.textContent = message;
  el.classList.add("is-shown");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("is-shown"), 1800);
}

const pathOf = (id: string) => (built.has(id) ? `/shorts/${id}` : `/shorts?v=${id}`);

$("shorts-share").addEventListener("click", async () => {
  const { id, title } = shorts[active];
  const url = new URL(pathOf(id), location.origin).href;
  if (navigator.share && window.matchMedia("(pointer: coarse)").matches) {
    // Closing the share sheet rejects, and needs no message.
    await navigator.share({ title, url }).catch(() => {});
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    toast("Link copied");
  } catch {
    toast("Couldn't copy the link");
  }
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else root.requestFullscreen();
}
if (document.fullscreenEnabled) {
  fullscreenButton.hidden = false;
  fullscreenButton.addEventListener("click", toggleFullscreen);
}

const KEYS: Record<string, () => void> = {
  ArrowDown: next,
  PageDown: next,
  j: next,
  ArrowUp: previous,
  PageUp: previous,
  Home: () => go(0),
  End: () => go(shorts.length - 1),
  ArrowRight: () => skipBy(5),
  ArrowLeft: () => skipBy(-5),
  " ": togglePlay,
  k: togglePlay,
  m: () => soundButton.click(),
  f: () => document.fullscreenEnabled && toggleFullscreen(),
  g: leavePlayer,
  Escape: leavePlayer,
};
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (inGallery()) return;
  const target = e.target as HTMLElement;
  // The header's own links and menu keep their keys, and so does the volume slider.
  if (target.closest(".site-header")) return;
  if (target === volumeInput && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
  if (e.key === " " && target.closest("a, button")) return;
  const run = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!run) return;
  e.preventDefault();
  run();
});

/* Backdrop ----------------------------------------------------------------- */

let backdropId = "";
function showBackdrop(id: string) {
  if (backdropId === id) return;
  backdropId = id;
  const image = new Image();
  image.alt = "";
  image.src = cardUrl(id);
  image.decode().then(
    () => {
      if (shorts[active]?.id !== id) return;
      const old = [...backdrop.children];
      backdrop.append(image);
      image.getBoundingClientRect();
      image.classList.add("is-shown");
      window.setTimeout(() => old.forEach((el) => el.remove()), 700);
    },
    () => {},
  );
}

/* Gallery ------------------------------------------------------------------ */

const cardOf = (id: string) => grid.querySelector<HTMLElement>(`.short-card[data-id="${CSS.escape(id)}"]`);

function renderGallery() {
  grid.replaceChildren(
    ...shorts.map((short) => {
      let card = cardOf(short.id);
      if (!card) {
        card = (cardTemplate.content.firstElementChild as HTMLElement).cloneNode(true) as HTMLElement;
        card.dataset.id = short.id;
        card.querySelector("a")!.href = shortUrl(short.id);
        card.querySelector("img")!.src = cardUrl(short.id);
      }
      card.querySelector(".short-card-title")!.textContent = short.title;
      card.querySelector(".short-card-info")!.textContent = shortInfo(short, age(short.published));
      card.querySelector<HTMLElement>(".short-card-new")!.hidden =
        !!short.published && Date.now() - Date.parse(short.published) > NEW_FOR_MS;
      return card;
    }),
  );
  markCurrentCard();
}

function markCurrentCard() {
  for (const card of grid.children)
    card.classList.toggle("is-current", (card as HTMLElement).dataset.id === shorts[active]?.id);
}

function openGallery(push = true) {
  if (document.fullscreenElement) document.exitFullscreen();
  root.dataset.view = "gallery";
  current?.player?.pauseVideo();
  if (push) history.pushState(null, "", "/shorts?view=gallery");
  const card = shorts[active] && cardOf(shorts[active].id);
  window.scrollTo(0, 0);
  card?.scrollIntoView({ block: "nearest" });
  card?.querySelector("a")?.focus({ preventScroll: true });
}

/** Back to the gallery it was opened from, or on to the gallery for someone who started here. */
function leavePlayer() {
  if (history.state?.fromGallery) history.back();
  else openGallery();
}

function openPlayer(index: number) {
  showExitLabel();
  root.dataset.view = "player";
  window.scrollTo(0, 0);
  moved = true;
  jumpTo(index);
  feed.focus({ preventScroll: true });
  const resume = index === active && current?.ready && current.id === shorts[index].id;
  if (resume) current!.player!.playVideo();
  else activate(index);
  boot();
}

function playFromGallery(index: number) {
  if (!shorts[index]) return;
  history.pushState({ fromGallery: true }, "", index === 0 ? "/shorts" : pathOf(shorts[index].id));
  openPlayer(index);
}

grid.addEventListener("click", (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  const id = (e.target as HTMLElement).closest<HTMLElement>(".short-card")?.dataset.id;
  if (!id) return;
  e.preventDefault();
  playFromGallery(shorts.findIndex((s) => s.id === id));
});

/** The short the address asks for, or the newest. */
function indexFromAddress() {
  const id = new URLSearchParams(location.search).get("v") ?? location.pathname.split("/")[2];
  return Math.max(0, shorts.findIndex((s) => s.id === id));
}

window.addEventListener("popstate", () => {
  if (new URLSearchParams(location.search).get("view") === "gallery") openGallery(false);
  else openPlayer(indexFromAddress());
});

/* Start up ----------------------------------------------------------------- */

/**
 * Brings the list up to date with the channel. The page was built with the shorts of that moment,
 * so this is how a short that went public since then shows up before the next deploy.
 */
function adoptPlaylist(ids: string[]) {
  const known = new Map(shorts.map((s) => [s.id, s]));
  const listed = new Set(ids);
  const beyond = ids.length >= PLAYLIST_LIMIT ? shorts.filter((s) => !listed.has(s.id)) : [];
  const latest = [...ids.map((id) => known.get(id) ?? { id, title: "", published: "" }), ...beyond];
  if (latest.length === shorts.length && latest.every((s, i) => s.id === shorts[i].id)) return;

  const watching = shorts[active]?.id;
  shorts = latest;
  active = moved ? Math.max(0, shorts.findIndex((s) => s.id === watching)) : indexFromAddress();
  renderFeed();
  renderGallery();
  for (const slot of slots) {
    const index = shorts.findIndex((s) => s.id === slot.id);
    if (index >= 0) slot.el.style.setProperty("--at", String(index));
  }
  jumpTo(active);
  if (shorts[active] && shorts[active].id !== watching && !inGallery()) activate(active);
  for (const short of shorts) if (!short.title) void nameShort(short);
}

async function nameShort(short: Short) {
  try {
    const res = await fetch(`${YT_HOST}/oembed?format=json&url=${encodeURIComponent(shortUrl(short.id))}`);
    short.title = shortTitle((await res.json()).title);
  } catch {
    return;
  }
  const heading = sectionOf(short.id)?.querySelector("h2");
  if (heading) heading.textContent = short.title;
  const title = cardOf(short.id)?.querySelector(".short-card-title");
  if (title) title.textContent = short.title;
}

/**
 * A player given the playlist knows its videos, and is thrown away once it has said so. YouTube
 * leaves that player empty for some visitors, who get the list the page was built with.
 */
function readPlaylist() {
  const el = document.createElement("div");
  el.className = "shorts-reader";
  const target = document.createElement("div");
  el.append(target);
  player.append(el);
  const reader = new window.YT!.Player(target, {
    host: YT_HOST,
    playerVars: { listType: "playlist", list: SHORTS_PLAYLIST },
    events: {
      onReady: () => {
        const ids = reader.getPlaylist();
        reader.destroy();
        el.remove();
        if (ids?.length) adoptPlaylist(ids);
      },
    },
  });
}

let booted = false;
function boot() {
  if (booted) return;
  booted = true;
  const giveUp = window.setTimeout(() => {
    setLoading(false);
    if (shorts[active]) showError(shorts[active].id, "YouTube didn't load. An ad blocker may be stopping it.");
  }, 10_000);
  window.onYouTubeIframeAPIReady = () => {
    readPlaylist();
    const first = createSlot(() => {
      window.clearTimeout(giveUp);
      feed.querySelectorAll(".short-error").forEach((el) => el.remove());
      if (shorts.length && !inGallery()) activate(active);
      slots.push(createSlot(primeNeighbours), createSlot(primeNeighbours));
    });
    slots = [first];
  };
  const script = document.createElement("script");
  script.src = `${YT_HOST}/iframe_api`;
  document.head.append(script);
}

active = indexFromAddress();
renderFeed();
renderGallery();
applySound();
if (!inGallery()) {
  jumpTo(active);
  if (shorts[active]) {
    showBackdrop(shorts[active].id);
    youtubeLink.href = shortUrl(shorts[active].id);
  }
  setLoading(true);
  boot();
}
