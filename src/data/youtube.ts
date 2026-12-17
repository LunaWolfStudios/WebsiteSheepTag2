/** The @sheeptag2 channel's Shorts — where the list comes from and how a short is linked. */
import { LINKS } from "./links";

const CHANNEL_ID = "UCzw57oNyk0mCeVSoi-UCUBQ";

/** YouTube keeps a playlist of every channel's public Shorts, newest first, under its channel id. */
export const SHORTS_PLAYLIST = `UUSH${CHANNEL_ID.slice(2)}`;

export const SUBSCRIBE_URL = `${LINKS.youtube}?sub_confirmation=1`;

export interface Short {
  id: string;
  title: string;
  /** ISO date, empty for a short the page found before the build knew about it. */
  published: string;
  views?: number;
}

/** Every upload ends its title with the game's name, which the site has no need to repeat. */
export const shortTitle = (title: string) => title.replace(/\s*[|\-–—]\s*Sheep Tag 2\s*$/i, "").trim();

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
/** The line under a title: the views, when they're known, and the date. */
export const shortInfo = ({ views }: Short, date: string) =>
  views ? `${compact.format(views)} ${views === 1 ? "view" : "views"} · ${date}` : date;

export const shortUrl = (id: string) => `https://www.youtube.com/shorts/${id}`;

/** The full vertical frame, for the player. */
export const posterUrl = (id: string) => `https://i.ytimg.com/vi_webp/${id}/oar2.webp`;

/** A light 4:3 thumbnail with the vertical frame in its middle, for cards that crop to 9:16. */
export const cardUrl = (id: string) => `https://i.ytimg.com/vi_webp/${id}/sddefault.webp`;

/** The 16:9 version, for link previews. */
export const previewUrl = (id: string) => `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`;
