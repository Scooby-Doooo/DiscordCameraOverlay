/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app, BrowserWindow, globalShortcut, IpcMainInvokeEvent, Point, Rectangle, screen, WebContents } from "electron";

// Every export here becomes an IPC handler, so constants stay private; keep in sync with index.tsx
const WINDOW_KEY = "DISCORD_CAMERA_OVERLAY";

/** Window size as sqrt(width × height), so a portrait camera gets the same area as a landscape one */
const DEFAULT_SIZE = 240;
const MIN_SIZE = 80;
/** The window never takes more than this share of the screen's width or height */
const MAX_SHARE = 0.45;
/** Gap to a screen edge the window snaps to: right into the corner */
const MARGIN = 0;
/** A window dropped closer than this to an edge sticks to it */
const SNAP_DISTANCE = 40;
const POLL_MS = 33;
/** Snapping, resizing and reshaping glide over this long instead of jumping */
const MOVE_MS = 140;
/** Fading in and out on hover */
const FADE_MS = 150;
const FRAME_MS = 16;
const GESTURE_MS = 8;
/** How long the cursor may be outside a grabbed window before it goes click-through again */
const RELEASE_DELAY = 400;
const SAVE_DELAY = 300;
const FACE_MODEL = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";

export type Corner = "tl" | "tr" | "bl" | "br";
/** idle: click-through. hover: cursor over it, faded and still click-through. grab: takes the mouse to move and resize */
export type Mode = "idle" | "hover" | "grab";

/** Where the window sits: gaps from one corner of a display's work area, so it stays docked when the screen changes */
export interface Layout {
    corner: Corner;
    dx: number;
    dy: number;
    size: number;
    /** Centre of the display's work area, to find the display again */
    display?: Point;
}

type Gesture =
    | { kind: "drag"; offset: Point; width: number; height: number; }
    | { kind: "resize"; corner: Corner; fixed: Point; size: number; from: Point; offset: Point; area: Rectangle; };

const DEFAULT_LAYOUT: Layout = { corner: "br", dx: MARGIN, dy: MARGIN, size: DEFAULT_SIZE };

let discord: WebContents | null = null;
let mainWindow: BrowserWindow | null = null;
let win: BrowserWindow | null = null;
let layout = DEFAULT_LAYOUT;
let aspect = 16 / 9;
let mode: Mode = "idle";
let leftAt = 0;
let gesture: Gesture | null = null;
let pollTimer: NodeJS.Timeout | undefined;
let gestureTimer: NodeJS.Timeout | undefined;
let saveTimer: NodeJS.Timeout | undefined;
let moveTimer: NodeJS.Timeout | undefined;
let fadeTimer: NodeJS.Timeout | undefined;
let hoverOpacity = 0.2;
let hideWhenDiscordFocused = true;
let discordFocused = false;
let hideFromCapture = false;
/** What the page was last told about the window being on screen; null for a new window */
let shown: boolean | null = null;
/** Hidden with the button or hotkey; lasts until the camera goes away */
let userHidden = false;
/** Whether the cursor has been over the window since it was grabbed: a window grabbed by hotkey waits for it */
let grabEntered = false;
/** Cropping: the window shows the whole frame, stays grabbed and can't be moved */
let editing = false;
/** Only our shortcuts: unregisterAll() would also drop those of other plugins in this process */
let registered: string[] = [];
/** The grip pill, as fractions of the window's size; the page measures it, so Discord's zoom doesn't matter */
let grip = { x0: 0.4, y0: 0, x1: 0.6, y1: 0.15 };
/** Errors already reported, so a failing timer doesn't flood the log */
const reported = new Set<string>();

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
const alive = (w: BrowserWindow | null): w is BrowserWindow => w != null && !w.isDestroyed();
const contains = (b: Rectangle, p: Point) => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/** Runs a timer callback; an exception thrown from a main-process timer would pop up an error dialog every tick */
function safely(fn: () => void) {
    return () => {
        try {
            fn();
        } catch (e) {
            // Discord's log only gets the page's console, so errors go there
            const text = e instanceof Error ? e.stack ?? e.message : String(e);
            if (!reported.has(text)) {
                reported.add(text);
                emit("onNativeError", text);
            }
        }
    };
}

/** Calls the plugin in Discord's page; only for rare events, every call runs script there */
function emit(method: string, ...args: unknown[]) {
    if (!discord || discord.isDestroyed()) return;
    discord.executeJavaScript(`Vencord.Plugins.plugins.CameraOverlay.${method}(...${JSON.stringify(args)})`).catch(() => { });
}

function workAreaOf(l: Layout) {
    return (l.display ? screen.getDisplayNearestPoint(l.display) : screen.getPrimaryDisplay()).workArea;
}

/** The largest size whose window still fits the screen share limit */
function maxSize(wa: Rectangle, a: number) {
    return Math.min((wa.width * MAX_SHARE) / Math.sqrt(a), wa.height * MAX_SHARE * Math.sqrt(a));
}

function dimensions(size: number, a: number, wa: Rectangle) {
    const s = clamp(size, MIN_SIZE, maxSize(wa, a));
    return { width: Math.round(s * Math.sqrt(a)), height: Math.round(s / Math.sqrt(a)) };
}

function boundsFor(l: Layout, a: number): Rectangle {
    const wa = workAreaOf(l);
    const { width, height } = dimensions(l.size, a, wa);
    const dx = clamp(l.dx, 0, wa.width - width);
    const dy = clamp(l.dy, 0, wa.height - height);
    return {
        width,
        height,
        x: l.corner[1] === "l" ? wa.x + dx : wa.x + wa.width - width - dx,
        y: l.corner[0] === "t" ? wa.y + dy : wa.y + wa.height - height - dy
    };
}

/** The layout of a window at `b`, docked to the corner it is nearest to and snapped to close edges */
function layoutFrom(b: Rectangle, size: number): Layout {
    const wa = screen.getDisplayMatching(b).workArea;
    const left = b.x + b.width / 2 < wa.x + wa.width / 2;
    const top = b.y + b.height / 2 < wa.y + wa.height / 2;
    const dx = left ? b.x - wa.x : wa.x + wa.width - b.x - b.width;
    const dy = top ? b.y - wa.y : wa.y + wa.height - b.y - b.height;
    const snap = (gap: number) => Math.round(gap < SNAP_DISTANCE ? MARGIN : gap);
    return {
        corner: `${top ? "t" : "b"}${left ? "l" : "r"}`,
        dx: snap(dx),
        dy: snap(dy),
        size,
        display: { x: Math.round(wa.x + wa.width / 2), y: Math.round(wa.y + wa.height / 2) }
    };
}

const easeOut = (t: number) => 1 - (1 - t) ** 3;

/** Runs `step` with the eased progress every frame for `ms`; returns the timer */
function tween(ms: number, step: (k: number) => void, done: () => void) {
    const start = Date.now();
    const timer = setInterval(safely(() => {
        const t = Math.min(1, (Date.now() - start) / ms);
        step(easeOut(t));
        if (t === 1) {
            clearInterval(timer);
            done();
        }
    }), FRAME_MS);
    return timer;
}

function stopMove() {
    clearInterval(moveTimer);
    moveTimer = undefined;
}

function placed() {
    // Re-applied so the whole new area takes clicks, not only what the window covered before
    if (alive(win) && mode === "grab") win.setIgnoreMouseEvents(false);
}

/** Puts the window where the layout says; `glide` animates it there from wherever it is now, picking up a running glide */
function place(glide = false) {
    if (!alive(win)) return;
    stopMove();
    const to = boundsFor(layout, aspect);
    const from = win.getBounds();
    if (!glide || !win.isVisible() || (from.x === to.x && from.y === to.y && from.width === to.width && from.height === to.height)) {
        win.setBounds(to);
        return placed();
    }
    const w = win;
    const lerp = (a: number, b: number, k: number) => Math.round(a + (b - a) * k);
    moveTimer = tween(MOVE_MS, k => {
        if (!w.isDestroyed()) w.setBounds({
            x: lerp(from.x, to.x, k),
            y: lerp(from.y, to.y, k),
            width: lerp(from.width, to.width, k),
            height: lerp(from.height, to.height, k)
        });
    }, () => {
        moveTimer = undefined;
        placed();
    });
}

function fadeTo(opacity: number) {
    clearInterval(fadeTimer);
    if (!alive(win)) return;
    const w = win;
    const from = w.getOpacity();
    if (!w.isVisible() || Math.abs(from - opacity) < 0.01) return w.setOpacity(opacity);
    fadeTimer = tween(FADE_MS, k => {
        if (!w.isDestroyed()) w.setOpacity(from + (opacity - from) * k);
    }, () => { });
}

function commit(l: Layout) {
    layout = l;
    place(true);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => emit("onLayout", layout), SAVE_DELAY);
}

function setMode(next: Mode) {
    if (next === mode) return;
    mode = next;
    leftAt = 0;
    grabEntered = alive(win) && contains(win.getBounds(), screen.getCursorScreenPoint());
    if (alive(win)) {
        win.setIgnoreMouseEvents(next !== "grab");
        fadeTo(next === "hover" ? hoverOpacity : 1);
        if (next === "grab") {
            // After un-ignoring the mouse Electron drops clicks on this window until it is resized; a 1px nudge refreshes it
            const b = win.getBounds();
            win.setBounds({ ...b, width: b.width + 1 });
            win.setBounds(b);
        }
    }
    emit("onMode", next);
}

function overGrip(c: Point, b: Rectangle) {
    const x = (c.x - b.x) / b.width;
    const y = (c.y - b.y) / b.height;
    return x >= grip.x0 && x <= grip.x1 && y >= grip.y0 && y <= grip.y1;
}

function poll() {
    if (!alive(win) || !win.isVisible()) return setMode("idle");
    if (gesture) return;
    const c = screen.getCursorScreenPoint();
    const b = win.getBounds();
    const inside = contains(b, c);
    if (mode === "idle") {
        if (inside) setMode("hover");
    } else if (mode === "hover") {
        if (!inside) setMode("idle");
        else if (overGrip(c, b)) setMode("grab");
    } else if (inside || editing) {
        leftAt = 0;
        grabEntered = true;
    } else if (!grabEntered) {
        // Grabbed by hotkey from elsewhere: stays grabbed until the cursor has been over it
    } else if (!leftAt) {
        leftAt = Date.now();
    } else if (Date.now() - leftAt > RELEASE_DELAY) {
        setMode("idle");
    }
}

function gestureTick() {
    if (!alive(win) || !gesture) return endGesture();
    const c = screen.getCursorScreenPoint();
    if (gesture.kind === "drag") {
        // Size from the start of the drag: re-reading getBounds() at 125% scaling grows it a pixel per move
        const { offset, width, height } = gesture;
        win.setBounds({ x: c.x - offset.x, y: c.y - offset.y, width, height });
        return;
    }
    const { corner, fixed, from, offset, area: wa } = gesture;
    // A click on the handle without moving isn't a resize
    if (c.x === from.x && c.y === from.y) return;
    // The window grows until the dragged corner reaches the cursor on whichever axis is further
    const wanted = Math.max(Math.abs(c.x + offset.x - fixed.x), Math.abs(c.y + offset.y - fixed.y) * aspect);
    gesture.size = clamp(wanted / Math.sqrt(aspect), MIN_SIZE, maxSize(wa, aspect));
    const { width, height } = dimensions(gesture.size, aspect, wa);
    win.setBounds({
        width,
        height,
        x: corner[1] === "l" ? fixed.x - width : fixed.x,
        y: corner[0] === "t" ? fixed.y - height : fixed.y
    });
}

function startGesture(g: Gesture) {
    // The window follows the cursor directly; a glide still running would pull it away
    stopMove();
    gesture = g;
    clearInterval(gestureTimer);
    gestureTimer = setInterval(safely(gestureTick), GESTURE_MS);
}

/** Above every other window, full-screen games and the taskbar included; the default level sits behind the taskbar */
function pin(w: BrowserWindow) {
    w.setAlwaysOnTop(true, "screen-saver");
}

function onWindowCreated(_: unknown, w: BrowserWindow) {
    if (w.webContents.mainFrame.name !== WINDOW_KEY) return;
    win = w;
    mode = "idle";
    shown = null;
    // Discord gives every popout a 320×180 minimum, which stretched portrait cameras to the full screen height
    w.setMinimumSize(0, 0);
    w.setSkipTaskbar(true);
    pin(w);
    // Discord applies its own saved always-on-top state to popouts after opening them, which would drop the window behind others
    w.on("always-on-top-changed", (_e, onTop) => {
        if (!onTop && !w.isDestroyed()) pin(w);
    });
    w.setIgnoreMouseEvents(true);
    // Leaves the window out of screen shares and recordings
    w.setContentProtection(hideFromCapture);
    // Chromium can mark the window hidden while it's on screen (occlusion) and stop painting the video
    w.webContents.setBackgroundThrottling(false);
    w.once("ready-to-show", updateVisibility);
    w.on("closed", () => {
        if (win !== w) return;
        win = null;
        userHidden = false;
        editing = false;
        clearInterval(pollTimer);
        clearInterval(fadeTimer);
        stopMove();
        endGesture();
    });
    place();
    updateVisibility();
    clearInterval(pollTimer);
    pollTimer = setInterval(safely(poll), POLL_MS);
}

function updateVisibility() {
    if (!alive(win)) return;
    const visible = !userHidden && !(hideWhenDiscordFocused && discordFocused);
    if (visible && !win.isVisible()) win.showInactive();
    else if (!visible && win.isVisible()) win.hide();
    if (visible) pin(win);
    if (visible !== shown) {
        shown = visible;
        emit("onShown", visible);
    }
}

/** A changed resolution, a moved taskbar or an unplugged monitor: docks the window to its corner again */
const onDisplaysChanged = safely(() => {
    // The end of a gesture places the window anyway
    if (!gesture) place();
});

function onMainFocus() {
    discordFocused = true;
    updateVisibility();
}

function onMainBlur() {
    discordFocused = false;
    updateVisibility();
}

export function init(e: IpcMainInvokeEvent) {
    discord = e.sender;
    mainWindow?.removeListener("focus", onMainFocus);
    mainWindow?.removeListener("blur", onMainBlur);
    mainWindow = BrowserWindow.fromWebContents(e.sender);
    if (mainWindow) {
        discordFocused = mainWindow.isFocused();
        mainWindow.on("focus", onMainFocus);
        mainWindow.on("blur", onMainBlur);
    }
    app.removeListener("browser-window-created", onWindowCreated);
    app.on("browser-window-created", onWindowCreated);
    unwatchDisplays();
    screen.on("display-metrics-changed", onDisplaysChanged);
    screen.on("display-added", onDisplaysChanged);
    screen.on("display-removed", onDisplaysChanged);
}

function unwatchDisplays() {
    screen.removeListener("display-metrics-changed", onDisplaysChanged);
    screen.removeListener("display-added", onDisplaysChanged);
    screen.removeListener("display-removed", onDisplaysChanged);
}

export function dispose() {
    app.removeListener("browser-window-created", onWindowCreated);
    mainWindow?.removeListener("focus", onMainFocus);
    mainWindow?.removeListener("blur", onMainBlur);
    mainWindow = null;
    unwatchDisplays();
    unregisterHotkeys();
    clearInterval(pollTimer);
    clearInterval(fadeTimer);
    clearTimeout(saveTimer);
    stopMove();
    endGesture();
}

export function setOptions(_: unknown, opts: { hoverOpacity?: number; hideWhenDiscordFocused?: boolean; hideFromCapture?: boolean; }) {
    hoverOpacity = opts.hoverOpacity ?? hoverOpacity;
    hideWhenDiscordFocused = opts.hideWhenDiscordFocused ?? hideWhenDiscordFocused;
    if (opts.hideFromCapture != null) {
        hideFromCapture = opts.hideFromCapture;
        if (alive(win)) win.setContentProtection(hideFromCapture);
    }
    if (alive(win) && mode === "hover") fadeTo(hoverOpacity);
    updateVisibility();
}

/** Where the page drew the grip, as fractions of the window's size */
export function setGrip(_: unknown, rect: typeof grip) {
    grip = rect;
}

/** The saved layout, before the window opens */
export function setLayout(_: unknown, l: Layout | null) {
    // Gaps this small only come from snapping, which used to leave a margin
    const snap = (gap: number) => gap < SNAP_DISTANCE ? MARGIN : gap;
    layout = l ? { ...l, dx: snap(l.dx), dy: snap(l.dy) } : DEFAULT_LAYOUT;
    place();
}

/**
 * The shown picture's width / height; the window takes that shape, keeping its area and docked corner.
 * `edit` is on while cropping
 */
export function setShape(_: unknown, a: number, edit: boolean) {
    if (!(a > 0) || (Math.abs(a - aspect) < 0.001 && edit === editing)) return;
    aspect = a;
    editing = edit;
    // A glide would fight the gesture; its end places the window in the new shape
    if (!gesture) place(true);
}

export function beginDrag() {
    if (!alive(win) || mode !== "grab" || editing) return;
    const c = screen.getCursorScreenPoint();
    const b = win.getBounds();
    startGesture({ kind: "drag", offset: { x: c.x - b.x, y: c.y - b.y }, width: b.width, height: b.height });
}

/** Starts resizing by dragging `corner`; the opposite corner stays put */
export function beginResize(_: unknown, corner: Corner) {
    if (!alive(win) || mode !== "grab" || editing) return;
    const b = win.getBounds();
    const fixed = {
        x: corner[1] === "l" ? b.x + b.width : b.x,
        y: corner[0] === "t" ? b.y + b.height : b.y
    };
    const c = screen.getCursorScreenPoint();
    // From the cursor to the dragged corner: the handle can be pressed anywhere, not just at its tip
    const offset = {
        x: (corner[1] === "l" ? b.x : b.x + b.width) - c.x,
        y: (corner[0] === "t" ? b.y : b.y + b.height) - c.y
    };
    // Taken from the window: a corner docked to the screen's edge already counts as a point of the next display
    const area = screen.getDisplayMatching(b).workArea;
    startGesture({ kind: "resize", corner, fixed, size: layout.size, from: c, offset, area });
}

export function endGesture() {
    clearInterval(gestureTimer);
    const g = gesture;
    gesture = null;
    if (!g || !alive(win)) return;
    commit(layoutFrom(win.getBounds(), g.kind === "resize" ? g.size : layout.size));
}

export function scaleBy(_: unknown, factor: number) {
    if (!alive(win) || gesture || editing) return;
    commit({ ...layout, size: clamp(layout.size * factor, MIN_SIZE, maxSize(workAreaOf(layout), aspect)) });
}

export function setHidden(_: unknown, hidden: boolean) {
    if (!alive(win) || hidden === userHidden) return;
    userHidden = hidden;
    updateVisibility();
    emit("onHiddenChanged", hidden);
}

/** Grabs the window from wherever the cursor is, or lets it go */
function toggleGrab() {
    if (!alive(win) || !win.isVisible() || gesture) return;
    setMode(mode === "grab" ? "idle" : "grab");
}

function unregisterHotkeys() {
    for (const accel of registered) globalShortcut.unregister(accel);
    registered = [];
}

/** Returns the shortcuts that couldn't be registered */
export function setHotkeys(_: unknown, hide: string, grab: string) {
    unregisterHotkeys();
    const failed: string[] = [];
    const register = (accel: string, cb: () => void) => {
        if (!accel) return;
        try {
            if (globalShortcut.register(accel, safely(cb))) registered.push(accel);
            else failed.push(accel);
        } catch {
            failed.push(accel);
        }
    };
    register(hide, () => setHidden(null, !userHidden));
    register(grab, toggleGrab);
    return failed;
}

/** The face model for follow mode; fetched from here because Discord's CSP blocks its host in the page */
export async function getFaceModel() {
    const res = await fetch(FACE_MODEL);
    if (!res.ok) throw new Error(`Face model: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
}
