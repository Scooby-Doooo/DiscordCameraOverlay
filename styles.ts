/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Inlined into the popout: it gets none of Discord's or Equicord's stylesheets
export const css = `
html, body { margin: 0; background: #000; overflow: hidden; }

.co-root { position: fixed; inset: 0; z-index: 2147483647; background: #000; user-select: none; overflow: hidden; }
/* Sized and offset inline to show only the crop. The window has the crop's shape; cover keeps the picture from stretching while it glides to a new one */
.co-video { position: absolute; display: block; object-fit: cover; pointer-events: none; }
/* Follow mode pans the picture smoothly instead of jumping */
.co-follow .co-video { transition: left 1.2s ease-in-out, top 1.2s ease-in-out; }

.co-grip {
    position: absolute; top: 6px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; justify-content: center;
    width: 44px; height: 18px; border-radius: 999px;
    background: rgba(17, 18, 20, .9); box-shadow: 0 0 0 1.5px rgba(255, 255, 255, .8);
    opacity: 0; transition: opacity .15s ease; pointer-events: none;
}
.co-grip svg { width: 16px; height: 9px; fill: #fff; }
.co-hover .co-grip, .co-grab .co-grip, .co-intro .co-grip { opacity: 1; }

.co-grab { cursor: grab; }
.co-grab.co-moving { cursor: grabbing; }
.co-grab::after {
    content: ""; position: absolute; inset: 0; pointer-events: none;
    box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .75);
}

.co-handle {
    position: absolute; z-index: 1; width: 14px; height: 14px; border-radius: 3px;
    background: #fff; box-shadow: 0 0 0 1px rgba(0, 0, 0, .5);
}
.co-handle.tl { top: 0; left: 0; cursor: nwse-resize; }
.co-handle.tr { top: 0; right: 0; cursor: nesw-resize; }
.co-handle.bl { bottom: 0; left: 0; cursor: nesw-resize; }
.co-handle.br { bottom: 0; right: 0; cursor: nwse-resize; }

.co-ring {
    position: absolute; inset: 0; pointer-events: none; opacity: 0;
    box-shadow: inset 0 0 0 2px #23a55a, inset 0 0 14px rgba(35, 165, 90, .5);
    transition: opacity .12s ease;
}
.co-ring.on { opacity: 1; }

.co-muted {
    position: absolute; top: 6px; right: 6px; pointer-events: none;
    width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center;
    background: rgba(17, 18, 20, .8); color: #f23f43;
}
.co-muted svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }

.co-bar {
    position: absolute; z-index: 2; left: 50%; bottom: 8px; transform: translateX(-50%);
    display: flex; gap: 2px; padding: 4px; border-radius: 999px;
    background: rgba(17, 18, 20, .8); cursor: default;
}
.co-btn {
    width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%;
    display: grid; place-items: center; color: #fff; background: transparent; cursor: pointer;
}
.co-btn:hover { background: rgba(255, 255, 255, .16); }
.co-btn.off { color: #f23f43; }
.co-btn svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }

.co-crop {
    position: absolute; z-index: 1; cursor: move;
    box-shadow: 0 0 0 9999px rgba(0, 0, 0, .55);
    outline: 1.5px solid rgba(255, 255, 255, .95);
}
.co-crop i { position: absolute; width: 12px; height: 12px; background: #fff; border-radius: 3px; box-shadow: 0 0 0 1px rgba(0, 0, 0, .4); }
.co-crop i[data-h="nw"] { top: 2px; left: 2px; cursor: nwse-resize; }
.co-crop i[data-h="ne"] { top: 2px; right: 2px; cursor: nesw-resize; }
.co-crop i[data-h="sw"] { bottom: 2px; left: 2px; cursor: nesw-resize; }
.co-crop i[data-h="se"] { bottom: 2px; right: 2px; cursor: nwse-resize; }
.co-cropping { cursor: default; }

/* Own camera, mirrored like Discord's own preview */
.co-self {
    position: absolute; left: 6px; bottom: 6px; width: 26%;
    border-radius: 6px; transform: scaleX(-1); background: #000;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, .5), 0 2px 8px rgba(0, 0, 0, .45);
    pointer-events: none;
}
.co-self.big { inset: 0; width: 100%; height: 100%; border-radius: 0; box-shadow: none; object-fit: cover; }
.co-grab .co-self { pointer-events: auto; cursor: pointer; }
`;
