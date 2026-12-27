import {
  followReadAloud,
  markReadAloudUserScroll,
  readAloudFeedScrolled,
  registerReadAloudFeed,
} from "@t3tools/client-runtime/read-aloud-follow";
import { readAloudShownText, readAloudTapAtShown } from "@t3tools/shared/read-aloud";
import { ReadAloudFeed, type T3MarkdownView } from "app-t3markdown";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { readPreferences } from "../../state/preferences.ts";
import { showAlert } from "../../ui/uikit.ts";
import { readAloudController } from "./playback.ts";

/** A reply read aloud can read; `markdown` is all of it, which can be more than one view shows. */
export interface ReadAloudTarget {
  readonly id: string;
  readonly markdown: string;
  /** Finished, so it can be read from a selection. */
  readonly readable: boolean;
  /** The reply's host's `windowsDrivePaths` capability. */
  readonly windowsDrivePaths: boolean | undefined;
}

/** The web's `--read-aloud-block` and `--read-aloud-word`: its info blue at these strengths. */
const TINT = {
  light: { block: "#3b82f617", word: "#3b82f652" },
  dark: { block: "#3b82f638", word: "#3b82f68c" },
};

// The view shows a formula as drawn math, not as words of its own.
const SHOWN = { math: true };

/** Shows why reading message `id` failed, if it did. */
export function alertReadAloudError(id: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error") {
    void showAlert(m(msg("Could not read aloud")), result.error ?? "");
  }
}

let feed: ReadAloudFeed | undefined;
let unwatchFeed: (() => void) | null = null;

/** Follows the line read in the list around it, until reading ends. */
function watchFeed() {
  if (unwatchFeed !== null) return;
  const native = (feed ??= new ReadAloudFeed());
  let view = { top: 0, height: 0 };
  let offset = 0;
  const unregister = registerReadAloudFeed({
    measure: (callback) => callback(view),
    offset: () => offset,
    scrollBy: (delta) => native.scrollBy(delta),
  });
  native.setOnLine((top, height, viewTop, viewHeight, at) => {
    view = { top: viewTop, height: viewHeight };
    offset = at;
    const id = readAloudController.getHighlight()?.id;
    if (id !== undefined) followReadAloud(id, { top, height });
  });
  native.setOnScroll((at, byUser) => {
    offset = at;
    if (byUser) markReadAloudUserScroll();
    readAloudFeedScrolled();
  });
  const unsubscribe = readAloudController.subscribe(() => {
    const { status } = readAloudController.getSnapshot();
    if (status === "idle" || status === "error") unwatchFeed?.();
  });
  unwatchFeed = () => {
    unwatchFeed = null;
    unsubscribe();
    unregister();
    native.setOnLine(undefined);
    native.setOnScroll(undefined);
  };
}

/** Tints what is read in `view`, reads on from a tapped word, and offers to read from a selection. */
export function bindReadAloudView(
  view: T3MarkdownView,
  target: ReadAloudTarget,
  appearance: "light" | "dark",
): () => void {
  const { id, markdown } = target;
  const tint = TINT[appearance];
  let tinted = false;
  let reading = false;
  let located: { shown: string; locate: ReturnType<typeof readAloudShownText> } | null = null;

  const showHighlight = () => {
    const highlight = readAloudController.getHighlight();
    if (highlight?.id !== id) {
      if (tinted) view.setReadingHighlight(-1, -1, -1, -1, "", "");
      tinted = false;
      return;
    }
    watchFeed();
    const shown = view.citationText();
    if (located?.shown !== shown) {
      located = { shown, locate: readAloudShownText(markdown, shown, SHOWN) };
    }
    const { block, word } = located.locate(highlight);
    tinted = true;
    view.setReadingHighlight(
      block?.start ?? -1,
      block?.end ?? -1,
      word?.start ?? -1,
      word?.end ?? -1,
      tint.block,
      tint.word,
    );
  };

  const onTap = (offset: number) => {
    const place = readAloudTapAtShown(markdown, view.citationText(), offset, SHOWN);
    if (place === null) return;
    const moved = place.word
      ? readAloudController.seek(id, place.from)
      : readAloudController.jump(id, place.from);
    void moved?.then(() => alertReadAloudError(id));
  };
  // Only while the reply is read, so taps elsewhere keep doing nothing.
  const followReading = () => {
    const now = readAloudController.isReading(id);
    if (now === reading) return;
    reading = now;
    view.setOnTextPress(now ? onTap : undefined);
  };

  const { readAloud: settings } = readPreferences();
  if (target.readable && settings.provider !== "off") {
    view.setOnReadFrom(m(msg("Read from here")), (start) => {
      const place = readAloudTapAtShown(markdown, view.citationText(), start, SHOWN);
      void readAloudController
        .start(id, markdown, settings, place?.from, place !== null, undefined, {
          windowsDrivePaths: target.windowsDrivePaths,
        })
        .then(() => alertReadAloudError(id));
    });
  }
  showHighlight();
  followReading();
  const stop = [
    readAloudController.subscribeHighlight(showHighlight),
    readAloudController.subscribe(followReading),
  ];
  return () => {
    for (const each of stop) each();
    if (tinted) view.setReadingHighlight(-1, -1, -1, -1, "", "");
    view.setOnTextPress(undefined);
    view.setOnReadFrom("", undefined);
  };
}
