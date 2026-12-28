/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import definePlugin from "@utils/types";
import { findStoreLazy } from "@webpack";
import { ChannelStore, MediaEngineStore, Menu, PopoutActions, PopoutWindowStore, SelectedChannelStore, showToast, useEffect, UserStore, useState, VoiceStateStore } from "@webpack/common";

import type { Layout, Mode } from "./native";
import { isGrabbed, Overlay, setMode, setShown } from "./Overlay";
import { applyHotkeys, Native, settings } from "./settings";

// Discord only opens popouts named DISCORD_*; native.ts recognises the window by this name
const WINDOW_KEY = "DISCORD_CAMERA_OVERLAY";

const logger = new Logger("CameraOverlay");
const VideoStreamStore = findStoreLazy("VideoStreamStore");
const SpeakingStore = findStoreLazy("SpeakingStore");

/** How long someone else has to keep talking before the overlay switches to them */
const SWITCH_DELAY = 1500;
/** A window that failed to open isn't retried sooner than this */
const REOPEN_DELAY = 3000;

interface Target {
    userId: string;
    streamId: string;
    guildId: string | null;
    pinned: boolean;
    others: boolean;
}

/** Between start and stop: the patches stay in place after the plugin is turned off */
let running = false;
let current: Target | null = null;
/** Who started talking while the shown person was silent, and when */
let pending: { userId: string; since: number; } | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let lastOpen = 0;
let reopenTimer: ReturnType<typeof setTimeout> | undefined;
/** Who to stay on whoever speaks, and the call it was chosen in */
let pin: { userId: string; channelId: string; } | null = null;
const targetListeners = new Set<() => void>();

/** Discord's WindowVisibilityVideoManager, which stops incoming video 30s after all its windows are hidden */
let videoManager: { update(): void; } | null = null;

/** People in the current call with a camera that can be shown */
function getCameras() {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) return null;
    // Discord keeps video streams per server; calls outside of servers go under null
    const guildId = ChannelStore.getChannel(channelId)?.guild_id || null;
    const me = UserStore.getCurrentUser()?.id;
    const userIds = Object.values(VoiceStateStore.getVoiceStatesForChannel(channelId))
        .filter(s => s.userId !== me && s.selfVideo && !MediaEngineStore.isLocalVideoDisabled(s.userId) && VideoStreamStore.getStreamId(s.userId, guildId))
        .map(s => s.userId);
    return { channelId, guildId, userIds };
}

/** Whose camera to show: the pinned person, or whoever with a camera spoke last, staying on them through short remarks of others */
function pickTarget(): Target | null {
    const cameras = getCameras();
    if (pin && pin.channelId !== cameras?.channelId) pin = null;
    if (!cameras?.userIds.length) return null;
    const { guildId, userIds: withVideo } = cameras;

    const target = (userId: string): Target => ({
        userId,
        streamId: VideoStreamStore.getStreamId(userId, guildId),
        guildId,
        pinned: userId === pin?.userId,
        others: withVideo.length > 1
    });
    if (pin && withVideo.includes(pin.userId)) {
        pending = null;
        return target(pin.userId);
    }
    const speaker = withVideo.find(id => SpeakingStore.isSpeaking(id));

    if (!current || !withVideo.includes(current.userId)) {
        pending = null;
        return target(speaker ?? withVideo[0]);
    }
    // Not while the window is being moved, resized or cropped
    if (isGrabbed() || SpeakingStore.isSpeaking(current.userId)) {
        pending = null;
        return target(current.userId);
    }
    if (!speaker) return target(current.userId);

    const now = Date.now();
    // A stale entry from an earlier short remark starts over
    if (speaker !== pending?.userId || now - pending.since > SWITCH_DELAY * 3) {
        pending = { userId: speaker, since: now };
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(update, SWITCH_DELAY);
    }
    if (now - pending.since >= SWITCH_DELAY) {
        pending = null;
        return target(speaker);
    }
    return target(current.userId);
}

function OverlayRoot() {
    const [target, setTarget] = useState(current);
    useEffect(() => {
        const onTarget = () => setTarget(current);
        targetListeners.add(onTarget);
        onTarget();
        return () => void targetListeners.delete(onTarget);
    }, []);
    return target && <Overlay key={target.userId} {...target} onPin={setPin} />;
}

/**
 * Discord copies every stylesheet it loads into each popout, and restyling this window stalls the main one.
 * It only needs its inline css, so it gets none of them
 */
function blockStylesheets(win: Window) {
    const { head } = win.document;
    head.querySelectorAll('link[rel="stylesheet"]').forEach(l => l.remove());
    const append = head.appendChild;
    head.appendChild = function <T extends Node>(node: T): T {
        if (node.nodeName === "LINK" && (node as Node as HTMLLinkElement).rel === "stylesheet") return node;
        return append.call(this, node) as T;
    };
}

function refreshVideoManager() {
    // The window's open state settles after the open/close action returns
    setTimeout(() => videoManager?.update(), 100);
}

function openWindow() {
    const wait = lastOpen + REOPEN_DELAY - Date.now();
    clearTimeout(reopenTimer);
    if (wait > 0) {
        reopenTimer = setTimeout(update, wait);
        return;
    }
    lastOpen = Date.now();
    setMode("idle");
    // focusable isn't in Discord's typings, but its main process passes it on to the window
    const features = {
        defaultWidth: 320,
        defaultHeight: 180,
        defaultAlwaysOnTop: true,
        alwaysOnTop: true,
        frame: false,
        resizable: false,
        skipTaskbar: true,
        hasShadow: false,
        backgroundColor: "#000000",
        focusable: false
    };
    PopoutActions.open(WINDOW_KEY, key => {
        blockStylesheets(PopoutWindowStore.getWindow(key)!);
        return <ErrorBoundary noop><OverlayRoot /></ErrorBoundary>;
    }, features);
    refreshVideoManager();
}

function closeWindow() {
    PopoutActions.close(WINDOW_KEY);
    refreshVideoManager();
}

function update() {
    const next = pickTarget();
    const changed = !next || !current
        ? next !== current
        : (Object.keys(next) as (keyof Target)[]).some(k => next[k] !== current![k]);
    if (changed) {
        current = next;
        targetListeners.forEach(l => l());
    }
    const open = PopoutWindowStore.getWindowOpen(WINDOW_KEY);
    if (next && !open) openWindow();
    else if (!next && open) closeWindow();
}

function setPin(userId: string | null) {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    pin = userId && channelId ? { userId, channelId } : null;
    update();
}

const userContextMenu: NavContextMenuPatchCallback = (children, { user }: { user?: { id: string; }; }) => {
    if (!user || !getCameras()?.userIds.includes(user.id)) return;
    const pinned = pin?.userId === user.id;
    children.push(
        <Menu.MenuGroup>
            <Menu.MenuCheckboxItem
                id="camera-overlay-pin"
                label="Pin in Camera Overlay"
                checked={pinned}
                action={() => setPin(pinned ? null : user.id)}
            />
        </Menu.MenuGroup>
    );
};

// A function: the common stores are only assigned once Discord's webpack has loaded
const watchedStores = () => [VoiceStateStore, SelectedChannelStore, VideoStreamStore, SpeakingStore, MediaEngineStore];

export default definePlugin({
    name: "CameraOverlay",
    description: "Shows the other person's camera in a small always-on-top window that never gets in the way",
    authors: [{ name: "dimav", id: 0n }],
    settings,

    patches: [
        {
            find: '"WindowVisibilityVideoManager"',
            replacement: [
                {
                    match: /constructor\(\)\{super\(\),(?=\i\.\i\.subscribe\("WINDOW_VISIBILITY_CHANGE")/,
                    replace: "$&$self.setVideoManager(this),"
                },
                {
                    // Counts the overlay as a visible call window, so the camera keeps playing while Discord is minimised
                    match: /function \i\(\)\{return (?=\i\.\i\.isVisible\(\)\|\|\i\.\i\.getWindowVisible)/,
                    replace: "$&$self.keepsVideo()||"
                }
            ]
        },
        {
            // Discord turns off a camera that comes on while a game is running and its own window is hidden
            find: "handleManualLocalVideoToggle(",
            replacement: {
                match: /handleIncomingVideo\(\i\)\{/,
                replace: "$&if($self.isRunning())return;"
            }
        }
    ],

    contextMenus: {
        "user-context": userContextMenu
    },

    isRunning: () => running,

    setVideoManager(manager: { update(): void; }) {
        videoManager = manager;
    },

    keepsVideo() {
        return PopoutWindowStore?.getWindowOpen(WINDOW_KEY) ?? false;
    },

    async start() {
        const { hoverOpacity, hideWhenDiscordFocused, hideFromScreenShare, layout } = settings.store;
        running = true;
        await Native.init();
        await Native.setOptions({ hoverOpacity, hideWhenDiscordFocused, hideFromCapture: hideFromScreenShare });
        // Settings values are proxies, which IPC can't clone
        await Native.setLayout(layout && JSON.parse(JSON.stringify(layout)));
        await applyHotkeys();
        for (const store of watchedStores()) store.addChangeListener(update);
        update();
    },

    stop() {
        for (const store of watchedStores()) store.removeChangeListener(update);
        running = false;
        clearTimeout(pendingTimer);
        clearTimeout(reopenTimer);
        current = null;
        pin = null;
        pending = null;
        lastOpen = 0;
        closeWindow();
        Native.dispose();
    },

    // Called from native.ts
    onMode(next: Mode) {
        setMode(next);
        // Whoever took over the conversation meanwhile
        if (running && next !== "grab") update();
    },

    onShown(shown: boolean) {
        setShown(shown);
    },

    onLayout(layout: Layout) {
        settings.store.layout = layout;
    },

    onHiddenChanged(hidden: boolean) {
        const { toggleHotkey } = settings.store;
        if (hidden) showToast({ text: toggleHotkey ? `Camera hidden. ${toggleHotkey} brings it back` : "Camera hidden until the next call" });
    },

    onNativeError(text: string) {
        logger.error("Main process:", text);
    }
});
