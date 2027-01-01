import type { CaptainProfile } from "@t3tools/contracts/home";

export type Portrait = Pick<CaptainProfile, "shape" | "face" | "color">;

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

export const choices = {
  shape: Object.keys(outlines),
  face: ["smile", "pixel", "glasses", "wink"],
  color: ["#b6a0ff", "#ffa178", "#89dcc1", "#ff99bf", "#8ac7ff", "#ffd46a", "#c5e67a", "#dedbed"],
};

export function portraitSvg({ shape, face, color }: Portrait) {
  const path = Object.hasOwn(outlines, shape)
    ? outlines[shape as keyof typeof outlines]
    : outlines.disk;
  const fill = /^#[a-f0-9]{6}$/i.test(color) ? color : "#b6a0ff";
  const eyes =
    face === "pixel"
      ? '<path d="M21 24h6v8h-6zM37 24h6v8h-6z"/>'
      : '<ellipse cx="23" cy="28" rx="3" ry="4"/>' +
        (face === "wink"
          ? '<path d="M37 29q4-5 8 0" fill="none" stroke="#201b30" stroke-width="3"/>'
          : '<ellipse cx="41" cy="28" rx="3" ry="4"/>');
  const glasses =
    face === "glasses"
      ? '<g fill="none" stroke="#201b30" stroke-width="2"><circle cx="23" cy="28" r="7"/><circle cx="41" cy="28" r="7"/><path d="M30 28h4"/></g>'
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path fill="${fill}" d="${path}"/><g transform="translate(0 ${shape === "droplet" ? 6 : shape === "spark" ? 4 : 0})" fill="#201b30">${eyes}${glasses}<path d="M27 37q5 6 10 0" stroke="#201b30" stroke-width="3" stroke-linecap="round" fill="none"/></g></svg>`;
}
