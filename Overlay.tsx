/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { classes } from "@utils/misc";
import { findByCodeLazy, findByPropsLazy, findStoreLazy } from "@webpack";
import { MediaEngineStore, React, useEffect, useRef, useState, useStateFromStores, UserStore, VoiceStateStore } from "@webpack/common";

import { findFaces } from "./faceFollow";
import type { Corner, Mode } from "./native";
import { Crop, FULL_FRAME, Native, settings } from "./settings";
import { css } from "./styles";

/** Discord's ref-counted stream for a remote video: sharing it with Discord's own tiles costs nothing extra */
const getDirectStream: (streamId: string) => { stream: MediaStream; release(): void; } = findByCodeLazy("addDirectVideoOutputSink(", "release()");
const SpeakingStore = findStoreLazy("SpeakingStore");
const VideoStreamStore = findStoreLazy("VideoStreamStore");
const AudioActions = findByPropsLazy("toggleSelfMute");
const VideoActions = findByPropsLazy("setVideoEnabled");

const CORNERS: Corner[] = ["tl", "tr", "bl", "br"];
/** How long the grip shows when the window first appears, so it's clear where to grab it */
const INTRO_MS = 3000;
/** Extra room around the grip that still counts as over it, in CSS pixels */
const GRIP_SLACK = 8;
/** Smallest crop, as a share of the frame on each axis */
const MIN_CROP = 0.1;
/** Moves smaller than this share of the shown region are left alone, so the picture doesn't wobble */
const FOLLOW_DEAD_ZONE = 0.1;
/** A face within this many shown regions of the current view is the same person moving; farther away the view only jumps once the face is seen there twice in a row */
const FOLLOW_NEAR = 0.5;
/** Size change per scrolled pixel: a mouse wheel notch (100px) is 8%, a touchpad's small steps change it gently */
const WHEEL_RATE = 0.0008;

const logger = new Logger("CameraOverlay");

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
const isFullFrame = (c: Crop) => c.x <= 0.001 && c.y <= 0.001 && c.w >= 0.999 && c.h >= 0.999;

/** Moves the crop ("move") or one of its corners by a share of the frame */
function adjustCrop(c: Crop, handle: string, dx: number, dy: number): Crop {
    if (handle === "move") return { ...c, x: clamp(c.x + dx, 0, 1 - c.w), y: clamp(c.y + dy, 0, 1 - c.h) };
    let l = c.x, t = c.y, r = c.x + c.w, b = c.y + c.h;
    if (handle.includes("l")) l = clamp(l + dx, 0, r - MIN_CROP);
    if (handle.includes("r")) r = clamp(r + dx, l + MIN_CROP, 1);
    if (handle.includes("t")) t = clamp(t + dy, 0, b - MIN_CROP);
    if (handle.includes("b")) b = clamp(b + dy, t + MIN_CROP, 1);
    return { x: l, y: t, w: r - l, h: b - t };
}

// Set by native.ts through the plugin
let mode: Mode = "idle";
const modeListeners = new Set<() => void>();

export const isGrabbed = () => mode === "grab";

export function setMode(next: Mode) {
    mode = next;
    modeListeners.forEach(l => l());
}

/** Whether the window is on screen, also set by native.ts: the page itself always counts as visible */
let shown = true;

export function setShown(next: boolean) {
    shown = next;
}

function useMode() {
    const [value, setValue] = useState(mode);
    useEffect(() => {
        const onMode = () => setValue(mode);
        modeListeners.add(onMode);
        onMode();
        return () => void modeListeners.delete(onMode);
    }, []);
    return value;
}

const GripDots = () => (
    <svg viewBox="0 0 18 10" aria-hidden="true">
        {[3, 9, 15].flatMap(x => [2.5, 7.5].map(y => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.6" />))}
    </svg>
);

// Functions: JSX can't run at module load, React isn't available yet then
const Icon = ({ children }: { children: React.ReactNode; }) => <svg viewBox="0 0 24 24" aria-hidden="true">{children}</svg>;
const slash = () => <path d="M4 4l16 16" />;
const icons = {
    mic: () => <><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z" /><path d="M19 11a7 7 0 0 1-14 0M12 18v3" /></>,
    headphones: () => <path d="M4 18v-6a8 8 0 0 1 16 0v6M4 15h3v5H5a1 1 0 0 1-1-1v-4ZM20 15h-3v5h2a1 1 0 0 0 1-1v-4Z" />,
    camera: () => <><rect x="3" y="7" width="13" height="10" rx="2" /><path d="m16 11 5-3v8l-5-3" /></>,
    crop: () => <path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14" />,
    apply: () => <path d="M5 12l5 5L20 7" />,
    full: () => <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
    cancel: () => <path d="M6 6l12 12M18 6 6 18" />,
    pin: () => <path d="M9 3h6l-1 7 3 3v2H7v-2l3-3-1-7ZM12 15v6" />,
    hide: () => <path d="M3 3l18 18M10.6 6.1A9.9 9.9 0 0 1 12 6c5 0 9 6 9 6a17 17 0 0 1-2.4 3M6.6 6.6C4.2 8.2 3 12 3 12s4 6 9 6a9 9 0 0 0 4.4-1.1" />
};

function Button({ label, off, on, onClick, children }: { label: string; off?: boolean; on?: boolean; onClick(): void; children: React.ReactNode; }) {
    return (
        <button className={classes("co-btn", off && "off", on && "on")} title={label} aria-label={label} onClick={onClick}>
            <Icon>{children}</Icon>
        </button>
    );
}

/** Plays a stream in the element; returns the cleanup */
function attachStream(el: HTMLVideoElement, streamId: string) {
    const s = getDirectStream(streamId);
    el.srcObject = s.stream;
    el.play().catch(() => { });
    return () => {
        el.srcObject = null;
        s.release();
    };
}

/** Your own camera, mirrored like Discord's own preview. Attaches on every mount, so it can come and go freely */
function SelfView({ streamId, big, interactive, onToggle }: { streamId: string; big: boolean; interactive: boolean; onToggle(): void; }) {
    const ref = useRef<HTMLVideoElement>(null);
    useEffect(() => attachStream(ref.current!, streamId), [streamId]);
    return (
        <video
            ref={ref}
            className={classes("co-self", big && "big")}
            title={interactive ? (big ? "Click to shrink" : "Click to enlarge") : undefined}
            autoPlay
            muted
            playsInline
            onPointerDown={e => interactive && e.stopPropagation()}
            onClick={() => interactive && onToggle()}
        />
    );
}

export interface OverlayProps {
    userId: string;
    streamId: string;
    /** The server the call is in, null for DMs and groups: Discord keeps video streams per server */
    guildId: string | null;
    pinned: boolean;
    /** Whether there are other cameras to switch to */
    others: boolean;
    onPin(userId: string | null): void;
}

export function Overlay({ userId, streamId, guildId, pinned, others, onPin }: OverlayProps) {
    const currentMode = useMode();
    const grab = currentMode === "grab";
    const { speakingRing, crops, showSelf, followFace, followInterval } =
        settings.use(["speakingRing", "crops", "showSelf", "followFace", "followInterval"]);
    const speaking = useStateFromStores([SpeakingStore], () => SpeakingStore.isSpeaking(userId) as boolean);
    // Self or server; deafening mutes too, so it wins
    const theyOff = useStateFromStores([VoiceStateStore], () => {
        const s = VoiceStateStore.getVoiceStateForUser(userId);
        if (!s) return null;
        return s.selfDeaf || s.deaf ? "deaf" : s.selfMute || s.mute ? "mute" : null;
    });
    const muted = useStateFromStores([MediaEngineStore], () => MediaEngineStore.isSelfMute());
    const cameraOn = useStateFromStores([MediaEngineStore], () => MediaEngineStore.isVideoEnabled());
    const selfStreamId: string | undefined = useStateFromStores([VideoStreamStore],
        () => showSelf && cameraOn ? VideoStreamStore.getStreamId(UserStore.getCurrentUser().id, guildId) : undefined,
        [showSelf, cameraOn, guildId]);
    const [selfBig, setSelfBig] = useState(false);
    // Turning the camera back on starts with the small preview again
    useEffect(() => {
        if (!selfStreamId) setSelfBig(false);
    }, [selfStreamId]);
    const [intro, setIntro] = useState(true);
    const [moving, setMoving] = useState(false);
    const [video, setVideo] = useState({ w: 16, h: 9 });
    /** The crop being edited; while set, the window shows the whole frame */
    const [draft, setDraft] = useState<Crop | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const videoRef = useRef<HTMLVideoElement>(null);
    const gripRef = useRef<HTMLDivElement>(null);
    /** Whether a move or resize is running, read in the pointer handlers */
    const gesture = useRef(false);
    const cropDrag = useRef<{ handle: string; start: Crop; px: number; py: number; } | null>(null);

    /** Where follow mode moved the shown region to; its size stays the user's */
    const [follow, setFollow] = useState<{ x: number; y: number; } | null>(null);

    const cropping = draft != null;
    const crop = crops[userId] ?? FULL_FRAME;
    const following = followFace && !cropping && !isFullFrame(crop);
    const region = cropping ? FULL_FRAME : following && follow
        ? { ...crop, x: clamp(follow.x, 0, 1 - crop.w), y: clamp(follow.y, 0, 1 - crop.h) }
        : crop;
    const aspect = (video.w * region.w) / (video.h * region.h);

    // Read by the timer, so a re-render with the same crop doesn't restart it and snap the picture back
    const cropRef = useRef(crop);
    cropRef.current = crop;
    const followRef = useRef(follow);
    followRef.current = follow;

    // A new crop starts where the user put it
    useEffect(() => setFollow(null), [crop.x, crop.y, crop.w, crop.h]);

    useEffect(() => {
        if (!following) return setFollow(null);
        let live = true;
        let idle: number | undefined;
        /** Where a far-away face was seen last time: a photo on the wall or a missed check mustn't drag the view off the person */
        let pending: { x: number; y: number; } | null = null;
        const tick = async () => {
            const v = videoRef.current;
            if (!v) return;
            const s = cropRef.current;
            const cur = followRef.current ?? s;
            // Look around the current view first, where the person's face is big enough for the detector
            const around = {
                w: Math.min(1, s.w * 2),
                h: Math.min(1, s.h * 2),
                x: clamp(cur.x - s.w / 2, 0, 1 - Math.min(1, s.w * 2)),
                y: clamp(cur.y - s.h / 2, 0, 1 - Math.min(1, s.h * 2))
            };
            let faces = await findFaces(v, around);
            if (!faces.length) faces = await findFaces(v);
            if (!live || !faces.length) return;

            const place = (f: { x: number; y: number; }) => ({
                x: clamp(f.x - s.w / 2, 0, 1 - s.w),
                // Face a bit above the middle, leaving room for the shoulders
                y: clamp(f.y - s.h * 0.4, 0, 1 - s.h)
            });
            const dist = (a: { x: number; y: number; }, b: { x: number; y: number; }) =>
                Math.max(Math.abs(a.x - b.x) / s.w, Math.abs(a.y - b.y) / s.h);

            const nearest = faces.map(place).reduce((a, b) => dist(b, cur) < dist(a, cur) ? b : a);
            let next = nearest;
            if (dist(nearest, cur) >= FOLLOW_NEAR) {
                const biggest = place(faces.reduce((a, b) => b.size > a.size ? b : a));
                const confirmed = pending && dist(biggest, pending) < FOLLOW_DEAD_ZONE * 2;
                pending = confirmed ? null : biggest;
                if (!confirmed) return;
                next = biggest;
            } else {
                pending = null;
            }
            if (dist(next, cur) >= FOLLOW_DEAD_ZONE) setFollow(next);
        };
        // Detection blocks the page for a few tens of milliseconds, so it waits until Discord is idle
        const run = () => {
            if (idle != null || !shown) return;
            idle = requestIdleCallback(() => {
                idle = undefined;
                tick().catch(e => logger.error("Face detection failed", e));
            }, { timeout: 2000 });
        };
        // The first frame takes a moment to arrive
        const first = setTimeout(run, 1000);
        const timer = setInterval(run, followInterval * 1000);
        return () => {
            live = false;
            clearTimeout(first);
            clearInterval(timer);
            if (idle != null) cancelIdleCallback(idle);
        };
    }, [following, followInterval]);

    // The window always has the shape of what it shows, so there are no black bars
    useEffect(() => void Native.setShape(aspect, cropping), [aspect, cropping]);

    // Letting go of the window (the grab hotkey) cancels the crop
    useEffect(() => {
        if (!grab) setDraft(null);
    }, [grab]);

    useEffect(() => {
        const t = setTimeout(() => setIntro(false), INTRO_MS);
        return () => clearTimeout(t);
    }, []);

    // native.ts decides when the cursor is over the grip, so it needs to know where the page drew it
    useEffect(() => {
        const el = gripRef.current!;
        const win = el.ownerDocument.defaultView!;
        const measure = () => {
            const r = el.getBoundingClientRect();
            const w = win.innerWidth, h = win.innerHeight;
            if (!w || !h) return;
            Native.setGrip({
                x0: (r.left - GRIP_SLACK) / w,
                y0: 0,
                x1: (r.right + GRIP_SLACK) / w,
                y1: (r.bottom + GRIP_SLACK) / h
            });
        };
        measure();
        win.addEventListener("resize", measure);
        return () => win.removeEventListener("resize", measure);
    }, []);

    useEffect(() => {
        const el = videoRef.current!;
        const onSize = () => {
            if (el.videoWidth) setVideo({ w: el.videoWidth, h: el.videoHeight });
        };
        el.addEventListener("loadedmetadata", onSize);
        el.addEventListener("resize", onSize);
        const detach = attachStream(el, streamId);
        return () => {
            el.removeEventListener("loadedmetadata", onSize);
            el.removeEventListener("resize", onSize);
            detach();
        };
    }, [streamId]);

    function begin(e: React.PointerEvent, start: () => void) {
        if (!grab || cropping || e.button !== 0 || gesture.current) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        gesture.current = true;
        setMoving(true);
        start();
    }

    function end() {
        if (!gesture.current) return;
        gesture.current = false;
        setMoving(false);
        Native.endGesture();
    }

    // Removed mid-drag, when their camera goes off: no pointer event will come to end the gesture
    useEffect(() => () => {
        if (gesture.current) Native.endGesture();
    }, []);

    function onWheel(e: React.WheelEvent) {
        if (!grab || cropping || gesture.current) return;
        // In pixels whatever the device reports in
        const px = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        Native.scaleBy(Math.exp(-clamp(px, -200, 200) * WHEEL_RATE));
    }

    function applyCrop(result: Crop) {
        setDraft(null);
        // A plain copy: the crops read from settings are proxies, and saving them would fail to clone over IPC
        const next: Record<string, Crop> = JSON.parse(JSON.stringify(crops));
        if (isFullFrame(result)) delete next[userId];
        else next[userId] = { ...result };
        settings.store.crops = next;
    }

    const cropHandlers = {
        onPointerDown(e: React.PointerEvent) {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            cropDrag.current = { handle: (e.target as HTMLElement).dataset.h ?? "move", start: draft!, px: e.clientX, py: e.clientY };
        },
        onPointerMove(e: React.PointerEvent) {
            const d = cropDrag.current;
            if (!d) return;
            const r = rootRef.current!.getBoundingClientRect();
            setDraft(adjustCrop(d.start, d.handle, (e.clientX - d.px) / r.width, (e.clientY - d.py) / r.height));
        },
        onPointerUp() {
            cropDrag.current = null;
        },
        onLostPointerCapture() {
            cropDrag.current = null;
        },
        onDoubleClick() {
            setDraft(FULL_FRAME);
        }
    };

    return (
        <div
            ref={rootRef}
            className={classes("co-root", `co-${currentMode}`, intro && "co-intro", moving && "co-moving", cropping && "co-cropping", following && "co-follow")}
            onPointerDown={e => begin(e, () => Native.beginDrag())}
            onPointerUp={end}
            onLostPointerCapture={end}
            onWheel={onWheel}
        >
            <style>{css}</style>
            <video
                ref={videoRef}
                className="co-video"
                autoPlay
                muted
                playsInline
                style={{
                    width: `${100 / region.w}%`,
                    height: `${100 / region.h}%`,
                    left: `${(-region.x / region.w) * 100}%`,
                    top: `${(-region.y / region.h) * 100}%`
                }}
            />
            {draft && (
                <div
                    className="co-crop"
                    title="Drag to move, drag a corner to resize, double-click for the whole frame"
                    style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${draft.w * 100}%`, height: `${draft.h * 100}%` }}
                    {...cropHandlers}
                >
                    {CORNERS.map(c => <div key={c} className={`co-handle ${c}`} data-h={c} />)}
                </div>
            )}
            {selfStreamId && !cropping && (
                <SelfView streamId={selfStreamId} big={selfBig} interactive={grab} onToggle={() => setSelfBig(b => !b)} />
            )}
            <div className={classes("co-ring", speakingRing && speaking && !cropping && "on")} />
            {theyOff && !grab && (
                <div className="co-muted" title={theyOff === "deaf" ? "Their sound is off" : "Their microphone is off"}>
                    <Icon>{theyOff === "deaf" ? icons.headphones() : icons.mic()}{slash()}</Icon>
                </div>
            )}
            <div ref={gripRef} className="co-grip"><GripDots /></div>
            {grab && !cropping && CORNERS.map(c => (
                <div key={c} className={`co-handle ${c}`} onPointerDown={e => begin(e, () => Native.beginResize(c))} />
            ))}
            {grab && (
                <div className={classes("co-bar", !draft && (others || pinned) && "co-bar-5")} onPointerDown={e => e.stopPropagation()}>
                    {draft ? <>
                        <Button label="Apply crop" onClick={() => applyCrop(draft)}>{icons.apply()}</Button>
                        <Button label="Show the whole frame" onClick={() => setDraft(FULL_FRAME)}>{icons.full()}</Button>
                        <Button label="Cancel" onClick={() => setDraft(null)}>{icons.cancel()}</Button>
                    </> : <>
                        <Button label={muted ? "Unmute" : "Mute"} off={muted} onClick={() => AudioActions.toggleSelfMute()}>
                            {icons.mic()}{muted && slash()}
                        </Button>
                        <Button label={cameraOn ? "Turn off your camera" : "Turn on your camera"} off={!cameraOn} onClick={() => VideoActions.setVideoEnabled(!cameraOn)}>
                            {icons.camera()}{!cameraOn && slash()}
                        </Button>
                        <Button label="Crop" onClick={() => setDraft({ ...region })}>{icons.crop()}</Button>
                        {(others || pinned) && (
                            <Button label={pinned ? "Unpin: follow whoever speaks" : "Pin: stay on this person"} on={pinned} onClick={() => onPin(pinned ? null : userId)}>
                                {icons.pin()}
                            </Button>
                        )}
                        <Button label="Hide until the next call (the hide shortcut brings it back)" onClick={() => Native.setHidden(true)}>
                            {icons.hide()}
                        </Button>
                    </>}
                </div>
            )}
        </div>
    );
}
