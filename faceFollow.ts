/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Native } from "./settings";

// Keep in sync with the import below, which has to be a plain string
const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.1/wasm";
/** Detection runs on a frame scaled down to this width: the model itself only looks at 128×128 */
const FRAME_WIDTH = 320;

interface Box { originX: number; originY: number; width: number; height: number; }
interface Detector { detect(image: ImageBitmap): { detections: { boundingBox?: Box; }[]; }; }

let detector: Promise<Detector> | null = null;

/** MediaPipe loads on first use; a failed load is tried again on the next call */
function getDetector() {
    return detector ??= (async () => {
        // @ts-expect-error
        const { FaceDetector, FilesetResolver } = await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.1/vision_bundle.mjs");
        const [fileset, model] = await Promise.all([FilesetResolver.forVisionTasks(WASM), Native.getFaceModel()]);
        return FaceDetector.createFromOptions(fileset, { baseOptions: { modelAssetBuffer: model }, runningMode: "IMAGE" });
    })().catch(e => {
        detector = null;
        throw e;
    });
}

export interface Face {
    /** Centre, as fractions of the whole frame */
    x: number;
    y: number;
    /** Box area, as a share of the whole frame */
    size: number;
}

/**
 * Faces in the video, or in just one part of it given as fractions of the frame.
 * The model shrinks its input to 128×128, so a face across the room only gets detected reliably in a close-up.
 */
export async function findFaces(video: HTMLVideoElement, area = { x: 0, y: 0, w: 1, h: 1 }): Promise<Face[]> {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw) return [];
    const d = await getDetector();
    const sw = area.w * vw, sh = area.h * vh;
    const w = FRAME_WIDTH, h = Math.round(FRAME_WIDTH * sh / sw);
    const frame = await createImageBitmap(video, area.x * vw, area.y * vh, sw, sh, { resizeWidth: w, resizeHeight: h });
    try {
        return d.detect(frame).detections.flatMap(({ boundingBox: b }) => b ? [{
            x: area.x + (b.originX + b.width / 2) / w * area.w,
            y: area.y + (b.originY + b.height / 2) / h * area.h,
            size: b.width / w * area.w * (b.height / h) * area.h
        }] : []);
    } finally {
        frame.close();
    }
}
