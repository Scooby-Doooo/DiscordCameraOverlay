/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { debounce } from "@shared/debounce";
import { OptionType, PluginNative } from "@utils/types";
import { showToast } from "@webpack/common";

import type { Layout } from "./native";

export const Native = VencordNative.pluginHelpers.CameraOverlay as PluginNative<typeof import("./native")>;

/** Part of the camera frame to show, as fractions of the full frame */
export interface Crop {
    x: number;
    y: number;
    w: number;
    h: number;
}

export const FULL_FRAME: Crop = { x: 0, y: 0, w: 1, h: 1 };

export async function applyHotkeys() {
    const failed = await Native.setHotkeys(settings.store.toggleHotkey, settings.store.editHotkey);
    if (failed.length) showToast({ text: `CameraOverlay: couldn't register ${failed.join(", ")}`, variant: "critical" });
}

/** The settings page reports every pause in typing, so this waits for the whole shortcut; it also reports changes to a disabled plugin */
const onHotkeyChange = debounce(() => {
    if (isPluginEnabled("CameraOverlay")) applyHotkeys();
}, 1000);

const MODIFIER = /^(Command|Cmd|Control|Ctrl|CommandOrControl|CmdOrCtrl|Alt|Option|AltGr|Shift|Super|Meta)$/i;
const FUNCTION_KEY = /^F([1-9]|1\d|2[0-4])$/i;

/** A plain key would be taken away from every other app, so it needs a modifier; function keys work alone */
function isValidHotkey(value: string) {
    if (!value) return true;
    const parts = value.split("+");
    const key = parts.pop()!;
    if (!key || MODIFIER.test(key)) return "Add a key at the end, e.g. CommandOrControl+Alt+Shift+C";
    if (!parts.every(p => MODIFIER.test(p))) return "Only modifiers can come before the last key";
    if (!parts.some(p => !/^Shift$/i.test(p)) && !FUNCTION_KEY.test(key)) return "Add Control, Alt or Super, or use a function key";
    return true;
}

const hotkeyHint = "Electron accelerator, e.g. CommandOrControl+Alt+Shift+C. Leave empty to turn it off.";

export const settings = definePluginSettings({
    hoverOpacity: {
        type: OptionType.SLIDER,
        description: "How visible the camera stays while the cursor is over it",
        markers: [0.05, 0.1, 0.15, 0.2, 0.3, 0.45, 0.6],
        default: 0.2,
        stickToMarkers: false,
        onChange: (value: number) => Native.setOptions({ hoverOpacity: value })
    },
    hideWhenDiscordFocused: {
        type: OptionType.BOOLEAN,
        description: "Hide the camera while the Discord window itself is focused",
        default: true,
        onChange: (value: boolean) => Native.setOptions({ hideWhenDiscordFocused: value })
    },
    hideFromScreenShare: {
        type: OptionType.BOOLEAN,
        description: "Hide the camera from screen shares and recordings (it stays visible on your own screen)",
        default: false,
        onChange: (value: boolean) => Native.setOptions({ hideFromCapture: value })
    },
    speakingRing: {
        type: OptionType.BOOLEAN,
        description: "Light up the border while the other person is talking",
        default: true
    },
    // Same names as before the rewrite, so earlier choices stay
    followFace: {
        type: OptionType.BOOLEAN,
        description: "Keep the person centred in a cropped frame (downloads a ~14 MB face detector the first time)",
        default: true
    },
    followInterval: {
        type: OptionType.SLIDER,
        description: "How often to look for the face, in seconds (each check takes a few tens of milliseconds)",
        markers: [2, 3, 5, 10, 15, 30],
        default: 5,
        stickToMarkers: false
    },
    showSelf: {
        type: OptionType.BOOLEAN,
        description: "Show your own camera in a small corner of the window while it's on (click it while the window is grabbed to enlarge)",
        default: true
    },
    toggleHotkey: {
        type: OptionType.STRING,
        description: `Global shortcut to hide / show the camera. ${hotkeyHint}`,
        default: "CommandOrControl+Alt+Shift+C",
        isValid: isValidHotkey,
        onChange: onHotkeyChange
    },
    // Keeps its old name so a shortcut set before stays
    editHotkey: {
        type: OptionType.STRING,
        description: `Global shortcut to grab the camera window to move or resize it, wherever the cursor is. ${hotkeyHint}`,
        default: "CommandOrControl+Alt+Shift+E",
        isValid: isValidHotkey,
        onChange: onHotkeyChange
    },
    // Same name and format as before the rewrite, so crops made then still apply
    crops: {
        type: OptionType.CUSTOM,
        description: "Saved crop per person (user id -> crop)",
        default: {} as Record<string, Crop>,
        hidden: true
    },
    layout: {
        type: OptionType.CUSTOM,
        description: "Where the camera window sits and how big it is",
        default: null as Layout | null,
        hidden: true
    }
});
