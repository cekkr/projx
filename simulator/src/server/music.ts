// Music for the dashboard's listening panel: a random Apple Music track, as the 30 s preview Apple's
// public iTunes Search API offers for every catalogue song (no account; full tracks are DRM-protected
// and never reach a file). This is the simulator's only outbound request, made only when someone asks
// for a track; previews stay in memory (the last few) and are never written to disk. main.ts creates
// the source and passes it to startSimulator; tests pass a fake.

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Where the track comes from, for the attribution the dashboard shows. */
  source: string;
  /** The track's page in the Apple Music catalogue, if known. */
  pageUrl: string | null;
}

/**
 * A track on this machine the operator named at start (`--music <file>` or SIM_MUSIC), streamed to
 * the dashboard with range requests, so a long one (an album, an hour of music) needs no decoding up
 * front. The dashboard knows it only as `LOCAL_TRACK_ID`, never by its path.
 */
export interface LocalTrack {
  file: string;
  title: string;
  size: number;
  contentType: string;
}

export const LOCAL_TRACK_ID = 'local';

const AUDIO_TYPES: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
};

/** The audio type of a file by its extension, or null when browsers would not play it. */
export function audioTypeOf(file: string): string | null {
  const dot = file.lastIndexOf('.');
  return dot < 0 ? null : AUDIO_TYPES[file.slice(dot).toLowerCase()] ?? null;
}

/** How the dashboard sees a local track: by its id and title, never its path. */
export function localTrackInfo(track: LocalTrack): MusicTrack {
  return { id: LOCAL_TRACK_ID, title: track.title, artist: '', album: '', source: 'Local file', pageUrl: null };
}

/** Parses a single `bytes=a-b` range against a file of `size` bytes; null when unsatisfiable. */
export function byteRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start: number;
  let end: number;
  if (match[1] === '') {
    // The last n bytes.
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : null;
}

export interface MusicSource {
  /** Picks a random track and loads its audio. */
  random(): Promise<MusicTrack>;
  /** The audio of a track `random` returned, while it is still held. */
  audio(id: string): { contentType: string; data: Uint8Array } | null;
}

/** Search terms a random track is drawn from: dance music, for a party. */
const TERMS = ['house', 'techno', 'disco', 'funk', 'dance', 'electronic', 'soul', 'afrobeat', 'drum and bass', 'reggae', 'hip hop', 'pop', 'latin', 'garage', 'trance'];
const SEARCH_URL = 'https://itunes.apple.com/search';
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const HELD_TRACKS = 4;
const TIMEOUT_MS = 10_000;

export interface AppleMusicOptions {
  fetch?: typeof fetch;
  random?: () => number;
  /** Store country for the catalogue (two letters). */
  country?: string;
}

/** Previews and pages come only from Apple's hosts over HTTPS. */
export function isAppleUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'apple.com' || url.hostname.endsWith('.apple.com'));
  } catch {
    return false;
  }
}

export function appleMusicPreviews(options: AppleMusicOptions = {}): MusicSource {
  const get = options.fetch ?? fetch;
  const random = options.random ?? Math.random;
  const country = options.country ?? 'US';
  const held = new Map<string, { contentType: string; data: Uint8Array }>();
  return {
    async random() {
      const term = TERMS[Math.floor(random() * TERMS.length)]!;
      const search = new URL(SEARCH_URL);
      search.search = new URLSearchParams({ term, media: 'music', entity: 'song', limit: '50', country }).toString();
      const found = await get(search, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!found.ok) throw new Error(`Apple Music search failed (${found.status})`);
      const body = await found.json() as { results?: Array<Record<string, unknown>> };
      const songs = (body.results ?? []).filter((result) => isAppleUrl(result.previewUrl) && result.trackId !== undefined);
      if (!songs.length) throw new Error(`Apple Music has no previews for "${term}"`);
      const song = songs[Math.floor(random() * songs.length)]!;
      // No redirects: the audio comes from the Apple host the search named, or not at all.
      const preview = await get(song.previewUrl as string, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!preview.ok || !/^audio\//.test(preview.headers.get('content-type') ?? '')) throw new Error('the Apple Music preview could not be loaded');
      // Previews are unencrypted AAC in MP4, whatever their label (audio/x-m4p), which browsers decode.
      const contentType = 'audio/mp4';
      const data = new Uint8Array(await preview.arrayBuffer());
      if (data.byteLength > MAX_PREVIEW_BYTES) throw new Error('the Apple Music preview is too large');
      const id = String(song.trackId);
      held.set(id, { contentType, data });
      while (held.size > HELD_TRACKS) held.delete(held.keys().next().value!);
      return {
        id,
        title: String(song.trackName ?? 'Unknown track'),
        artist: String(song.artistName ?? 'Unknown artist'),
        album: String(song.collectionName ?? ''),
        source: 'Apple Music preview',
        pageUrl: isAppleUrl(song.trackViewUrl) ? song.trackViewUrl : null,
      };
    },
    audio(id) {
      return held.get(id) ?? null;
    },
  };
}
