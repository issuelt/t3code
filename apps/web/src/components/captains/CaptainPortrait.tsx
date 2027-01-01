import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEffect, useRef } from "react";
import type { Captain } from "@t3tools/contracts/home";
import { cn } from "~/lib/utils";

const outlines = {
  disk: "M32 4a28 28 0 1 1 0 56 28 28 0 1 1 0-56",
  squircle: "M32 5C54 5 59 10 59 32S54 59 32 59 5 54 5 32 10 5 32 5",
  arch: "M5 32a27 27 0 0 1 54 0v15q0 11-11 11H16Q5 58 5 47Z",
  spark:
    "M28 5q4-6 8 0l8 13 15 3q6 2 2 8L50 41l2 15q0 6-6 4L32 54l-14 6q-6 2-6-4l2-15L3 29q-4-6 2-8l15-3Z",
  bloom:
    "M20 10C25 0 39 0 44 10 56 7 64 21 58 31 67 42 56 56 45 53 41 65 23 65 19 53 7 56-3 42 6 31 0 21 8 7 20 10Z",
  droplet: "M32 3C25 3 5 28 5 38 5 53 17 60 32 60S59 53 59 38C59 28 39 3 32 3Z",
};
export const colors = [
  "#b6a0ff",
  "#ffa178",
  "#89dcc1",
  "#ff99bf",
  "#8ac7ff",
  "#ffd46a",
  "#c5e67a",
  "#dedbed",
];

type Portrait = Pick<Captain, "shape" | "color" | "face" | "status">;

export function CaptainPortrait({
  shape,
  color,
  face,
  status,
  size = 32,
  animate = false,
}: Portrait & { size?: number; animate?: boolean }) {
  const owner = useOwnerWindow();
  const eyes = useRef<SVGGElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only visible portraits schedule an occasional blink. The editor swatches stay still.
  useEffect(() => {
    const node = eyes.current;
    if (!animate || !node || status === "unavailable") return;
    const reduced = owner.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let timer: number | undefined;
    let blink: Animation | undefined;
    const schedule = () => {
      owner.clearTimeout(timer);
      blink?.cancel();
      if (!visible || owner.document.hidden || reduced.matches) return;
      timer = owner.setTimeout(
        () => {
          schedule();
          if (!visible || owner.document.hidden || reduced.matches) return;
          blink = node.animate(
            [{ transform: "scaleY(1)" }, { transform: "scaleY(0.13)" }, { transform: "scaleY(1)" }],
            { duration: 165, easing: "ease-in-out" },
          );
        },
        4200 + Math.random() * 6800,
      );
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      schedule();
    });
    observer.observe(node);
    reduced.addEventListener("change", schedule);
    owner.document.addEventListener("visibilitychange", schedule);
    return () => {
      owner.clearTimeout(timer);
      blink?.cancel();
      observer.disconnect();
      reduced.removeEventListener("change", schedule);
      owner.document.removeEventListener("visibilitychange", schedule);
    };
  }, [owner, animate, status]);
  const working = status === "working";
  const attention = status === "attention";
  const fill = /^#[0-9a-f]{6}$/i.test(color) ? color : colors[0];
  const path = Object.hasOwn(outlines, shape)
    ? outlines[shape as keyof typeof outlines]
    : outlines.disk;
  const ink = "#201b30";
  const blush = "#b53a53";
  const square = face === "pixel";
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      className={cn(
        "shrink-0 overflow-visible motion-safe:transition-transform motion-safe:group-hover:-rotate-6 motion-safe:group-hover:-translate-y-0.5 motion-safe:group-active:scale-90 motion-safe:duration-200",
        status === "unavailable" && "opacity-60 grayscale",
        working && "rotate-6",
      )}
    >
      <path d={path} fill={fill} />
      <path
        d="M18 47Q30 57 46 47"
        stroke={ink}
        strokeWidth="5"
        strokeLinecap="round"
        fill="none"
        opacity=".09"
      />
      <g
        transform={
          shape === "droplet" ? "translate(0 5)" : shape === "spark" ? "translate(0 3)" : undefined
        }
      >
        <g
          fill={ink}
          className={cn(
            "motion-safe:transition-transform",
            working && "translate-x-0.5",
            attention && "-translate-y-0.5",
          )}
        >
          <g ref={eyes} style={{ transformOrigin: "32px 30px" }}>
            {[22, 42].map((x) =>
              x === 42 && face === "wink" && !attention ? (
                <path
                  key={x}
                  d="M38 32q4-6 8 0"
                  fill="none"
                  stroke={ink}
                  strokeWidth="3"
                  strokeLinecap="round"
                />
              ) : (
                <rect
                  key={x}
                  x={x - 3}
                  y={attention ? 23 : 26}
                  width="6"
                  height={attention ? 12 : working ? 7 : 9}
                  rx={square ? 0 : 3}
                />
              ),
            )}
          </g>
          {face === "glasses" && (
            <path
              d="M13 27h16v5a8 8 0 0 1-16 0Zm22 0h16v5a8 8 0 0 1-16 0Zm-6 2h6"
              stroke={ink}
              strokeWidth="2.4"
              fill="none"
            />
          )}
          {attention ? (
            <ellipse cx="32" cy="41" rx="3" ry="4" />
          ) : (
            <path
              d={working ? "M29 40h6" : square ? "M27 39v3h10v-3" : "M27 39q5 6 10 0"}
              fill="none"
              stroke={ink}
              strokeWidth="3"
              strokeLinecap="round"
            />
          )}
        </g>
        <g fill={blush} opacity=".28">
          <ellipse cx="15" cy="39" rx="4" ry="2" />
          <ellipse cx="49" cy="39" rx="4" ry="2" />
        </g>
      </g>
      {working && <path d="M52 0l2 7 7 2-7 2-2 7-2-7-7-2 7-2Z" fill="currentColor" />}
      {attention && (
        <g stroke="currentColor" strokeWidth="4" strokeLinecap="round">
          <path d="M51 9l4-7m3 14 6-3" />
        </g>
      )}
    </svg>
  );
}
