import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/ReadAloudFeed";

/**
 * The list around the reply being read, on Android: where the line read is, and scrolling to it.
 * All sizes are dp, from the top of the window; `offset` is how far the list moved since it was
 * first watched.
 */
@Android({ language: "kotlin", implementation: { className: "HybridReadAloudFeed" } })
export declare class ReadAloudFeed extends HybridObject {
  public constructor();
  /** The line of the word tinted last, and the visible part of the list around it. */
  setOnLine(
    listener?: (
      top: number,
      height: number,
      viewTop: number,
      viewHeight: number,
      offset: number,
    ) => void,
  ): void;
  /** The list moved; `byUser` while a finger drags it. */
  setOnScroll(listener?: (offset: number, byUser: boolean) => void): void;
  scrollBy(delta: number): void;
}
