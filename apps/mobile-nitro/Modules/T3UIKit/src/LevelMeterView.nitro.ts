import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/LevelMeterView";

/**
 * Read aloud's loudness as a row of bars, newest on the right. It moves many times a second, so it
 * only redraws itself: no layout and no accessibility events, which would keep the screen busy.
 */
@Android({ language: "kotlin", implementation: { className: "HybridLevelMeterView" } })
export declare class LevelMeterView extends View {
  public constructor();
  color: string;
  /** Adds a level from 0 to 1. */
  push(level: number): void;
  /** Puts all bars at rest. */
  clear(): void;
}
