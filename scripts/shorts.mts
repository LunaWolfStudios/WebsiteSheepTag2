/**
 * The list of YouTube Shorts behind the /shorts page.
 *
 * YouTube's public feed only holds the newest 15, so the list the live site already serves
 * fills in the ones that have dropped off the end of it, with the views they had at the time.
 * Nothing has to be committed when a short goes out.
 *
 * Run directly, it only reports whether the live site is missing anything. The "Check for new
 * shorts" workflow uses that to decide whether to deploy.
 */
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { SITE } from "../src/data/site.ts";
import { SHORTS_PLAYLIST, shortTitle, shortUrl, type Short } from "../src/data/youtube.ts";

const FEED = `https://www.youtube.com/feeds/videos.xml?playlist_id=${SHORTS_PLAYLIST}`;
const LIVE = `${SITE.url}/shorts.json`;
const FEED_LIMIT = 15;
const ATTEMPTS = 4;

/** YouTube's feeds answer with the odd 404 or 500, so every failure is worth another go. */
async function fetchText(url: string): Promise<string> {
  let problem = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return await res.text();
      problem = `HTTP ${res.status}`;
    } catch (e) {
      problem = (e as Error).message;
    }
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  throw new Error(`${url}: ${problem}`);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeXml = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : (ENTITIES[name] ?? all),
  );

function parseFeed(xml: string): Short[] {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => {
    const field = (tag: string) => entry.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? "";
    return {
      id: field("yt:videoId"),
      title: shortTitle(decodeXml(field("title"))),
      published: new Date(field("published")).toISOString(),
      views: Number(entry.match(/<media:statistics views="(\d+)"/)?.[1] ?? 0),
    };
  });
}

/** Null when the site can't be read. A site with no list yet reads as an empty one. */
async function fetchLive(): Promise<Short[] | null> {
  try {
    const res = await fetch(LIVE, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
    if (res.status === 404) return [];
    if (!res.ok) return null;
    return (await res.json()) as Short[];
  } catch {
    return null;
  }
}

/** YouTube refuses to describe a video that was deleted or made private. */
async function isPublic({ id }: Short): Promise<boolean> {
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(shortUrl(id))}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return ![400, 401, 403, 404].includes(res.status);
  } catch {
    return true;
  }
}

export async function loadShorts(): Promise<{ shorts: Short[]; live: Short[] | null }> {
  const [feed, live] = await Promise.all([
    fetchText(FEED)
      .then(parseFeed)
      .catch((e: Error) => {
        console.warn(`[shorts] the feed didn't load, using the live list. ${e.message}`);
        return null;
      }),
    fetchLive(),
  ]);
  if (!feed) {
    if (live?.length) return { shorts: live, live };
    throw new Error("Neither YouTube's feed nor the live site has a list of shorts");
  }
  if (feed.length < FEED_LIMIT) return { shorts: feed, live };
  // Deploying the feed on its own here would drop every older short for good.
  if (!live) throw new Error(`The feed is full and ${LIVE} can't be read, so older shorts would be lost`);

  const inFeed = new Set(feed.map((s) => s.id));
  const oldest = feed[feed.length - 1].published;
  const older = live.filter((s) => !inFeed.has(s.id) && s.published <= oldest);
  const kept = await Promise.all(older.map(isPublic));
  return { shorts: [...feed, ...older.filter((_, i) => kept[i])], live };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { shorts, live } = await loadShorts();
  const changed = live !== null && JSON.stringify(shorts) !== JSON.stringify(live);
  console.log(`[shorts] ${shorts.length} on YouTube, ${live?.length ?? "unknown"} on the site, changed: ${changed}`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}
