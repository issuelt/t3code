import { createContext, useContext } from "react";
import type { resolveChatCanvasLayout } from "./chatCanvasLayout";
import type { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

/** The inline details card's measured full-density height at a card width. */
export interface DetailsCardMeasurement {
  readonly threadRef: ScopedThreadRef;
  readonly width: number;
  readonly fullContentHeight: number;
}

// The fork's density height is optional so a placement without it falls back to `height`.
type DetailsCardPlacement =
  | (Omit<NonNullable<ReturnType<typeof resolveThreadDetailsCardLayout>>, "densityHeight"> & {
      readonly densityHeight?: number;
    })
  | null;

export const ChatCanvasContext = createContext<{
  container: { width: number; height: number };
  lane: { padding: number; minChatWidth: number };
  layout: ReturnType<typeof resolveChatCanvasLayout>;
  previewKey: string | null;
  measureDetailsCard: (measurement: DetailsCardMeasurement) => void;
  detailsCardTopInset: number;
  /** Where an inline card sits when nothing overlaps it; null when the canvas is too narrow. */
  preferredDetailsCard: DetailsCardPlacement;
  /** Where the inline card sits now; null when it shows as a popover. */
  detailsCardPlacement: DetailsCardPlacement;
} | null>(null);

export const useChatCanvas = () => useContext(ChatCanvasContext);

export const ChatCanvasTimelineContext = createContext<{
  previewEndInset: number | null;
  registerTimeline: (element: HTMLElement | null) => void;
} | null>(null);
