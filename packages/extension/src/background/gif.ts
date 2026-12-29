/** Animated GIF recordings of a tab. */
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { askBridge } from './bridge-link';
import { hold, release } from './debugger';
import { ToolError } from './errors';
import { Recordings, type RecordingRun } from './recordings';
import { captureImage } from './screenshot';

export interface GifOptions {
  /** Frames per second, 1 to 10. */
  fps?: number;
  /** Widest side of the result in pixels. */
  maxWidth?: number;
}

interface Recording {
  frames: { data: string; at: number }[];
  maxWidth: number;
  timer: ReturnType<typeof setInterval>;
  capturing?: Promise<unknown>;
}

const MAX_FRAMES = 300;
const recordings = new Recordings<Recording>((recording, tabId) => {
  clearInterval(recording.timer);
  release(tabId, 'gif');
});

/**
 * Start recording. Frames are taken with the screenshot command, which also works for background
 * tabs. Recording goes on across script runs until `stopGif`, until the frame limit or until the
 * session ends.
 * @param run Current run.
 * @param tabId Target tab; rejects while a client is recording it.
 * @param options Frame rate and size.
 */
export async function startGif(
  { session, signal }: RecordingRun,
  tabId: number,
  options: GifOptions = {},
): Promise<void> {
  if (recordings.get(tabId, session))
    throw new ToolError('A recording is already running on this tab. Stop it first.');
  await recordings.claim(tabId, session);
  await hold(tabId, 'gif');
  if (signal.aborted) {
    release(tabId, 'gif');
    throw signal.reason;
  }
  const fps = Math.min(Math.max(options.fps ?? 4, 1), 10);
  const capture = async () => {
    if (recording.capturing || recording.frames.length >= MAX_FRAMES) return;
    const at = Date.now();
    recording.capturing = captureImage(tabId, {
      format: 'jpeg',
      quality: 70,
      optimizeForSpeed: true,
    })
      .then((data) => {
        // An unchanged page only makes the previous frame last longer.
        if (recording.frames.at(-1)?.data !== data) recording.frames.push({ data, at });
      })
      .catch(() => undefined);
    await recording.capturing;
    recording.capturing = undefined;
  };
  const recording: Recording = {
    frames: [],
    maxWidth: options.maxWidth ?? 800,
    timer: setInterval(capture, 1000 / fps),
  };
  recordings.set(tabId, session, recording);
  await capture();
}

/**
 * Stop recording and save the GIF. With a `path` that cannot be used the recording goes on, so that
 * it can be stopped again with another one.
 * @param run Current run; its session must have started the recording.
 * @param tabId Target tab.
 * @param options `path` for the new file; the default is the bridge's files folder.
 * @returns File path, number of frames and length.
 */
export async function stopGif(
  run: RecordingRun,
  tabId: number,
  options: { path?: string } = {},
): Promise<{ path: string; frames: number; seconds: number }> {
  const recording = recordings.get(tabId, run.session);
  if (!recording)
    throw new ToolError('No recording is running on this tab. Call page.gif.start() first.');
  if (options.path) await askBridge('checkTarget', { name: options.path });
  clearInterval(recording.timer);
  if (!recordings.isCutOff(tabId, run)) await recording.capturing;
  recordings.delete(tabId);
  release(tabId, 'gif');
  const end = Date.now();
  const { frames, maxWidth } = recording;
  if (!frames.length) throw new ToolError('The recording has no frames.');

  const encoder = GIFEncoder();
  let canvas: OffscreenCanvas | undefined;
  for (const [index, { data, at }] of frames.entries()) {
    const blob = await (await fetch(`data:image/jpeg;base64,${data}`)).blob();
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxWidth / bitmap.width);
    canvas ??= new OffscreenCanvas(
      Math.round(bitmap.width * scale),
      Math.round(bitmap.height * scale),
    );
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const palette = quantize(pixels, 256);
    const delay = Math.max((frames[index + 1]?.at ?? end) - at, 100);
    encoder.writeFrame(applyPalette(pixels, palette), canvas.width, canvas.height, {
      palette,
      delay,
    });
  }
  encoder.finish();
  const bytes = encoder.bytes();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32_768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
  const { path } = await askBridge('saveFile', {
    name: options.path ?? 'recording.gif',
    base64: btoa(binary),
  });
  return { path, frames: frames.length, seconds: Math.round((end - frames[0].at) / 100) / 10 };
}
