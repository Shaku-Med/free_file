/**
 * AirPlay for the hls.js player. hls.js feeds the video from memory, so the
 * TV has no address to open, and the page's own stream is encrypted for the
 * page alone. On tap we mint a cast link and add it as a second source, which
 * is what lets Safari offer a TV at all (webkit.org/blog/15036).
 */

import { mintCastUrl } from './mint.client';

const REUSE_MS = 10 * 60_000;

type Prepared = { fileId: string; url: string; at: number };

const prepared = new WeakMap<HTMLVideoElement, Prepared>();
const pending = new WeakMap<HTMLVideoElement, Promise<string | null>>();

/** The link this video can hand to a TV, if one was prepared for this file. */
export function airPlayUrl(video: HTMLVideoElement, fileId: string | undefined): string | null {
  const p = prepared.get(video);
  return p && p.fileId === fileId ? p.url : null;
}

function offerSource(video: HTMLVideoElement, url: string) {
  // Only a video fed by <source> children can take an alternative.
  if (!video.querySelector('source')) return;
  const last = video.querySelector<HTMLSourceElement>('source[data-airplay]');
  if (last?.src !== url) {
    last?.remove();
    const source = document.createElement('source');
    source.type = 'application/x-mpegURL';
    source.src = url;
    source.dataset.airplay = '';
    video.appendChild(source);
  }
  video.disableRemotePlayback = false;
}

/** Gets the TV link ready. Safe to call early (on press) and again on click. */
export function prepareAirPlay(video: HTMLVideoElement, fileId: string): Promise<string | null> {
  const p = prepared.get(video);
  if (p && p.fileId === fileId && Date.now() - p.at < REUSE_MS) {
    offerSource(video, p.url);
    return Promise.resolve(p.url);
  }
  const running = pending.get(video);
  if (running) return running;

  const job = mintCastUrl(fileId)
    .then((url) => {
      if (url) {
        prepared.set(video, { fileId, url, at: Date.now() });
        offerSource(video, url);
      }
      return url;
    })
    .finally(() => pending.delete(video));
  pending.set(video, job);
  return job;
}
