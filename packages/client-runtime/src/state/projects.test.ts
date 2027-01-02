import { describe, expect, it } from "vite-plus/test";

import {
  canStartCaptain,
  hasUnrepresentableProjectPathWhitespace,
  inferProjectTitleFromPath,
  isHomeProject,
  resolveFolderPickerInitialPath,
  resolveProjectPathForDispatch,
  withoutHomeProjects,
} from "./projects.ts";

describe("isHomeProject and withoutHomeProjects", () => {
  it("only offers a new Labs captain in a loaded, ordinary project", () => {
    const config = {
      settings: { captainsEnabled: true },
      scratchWorkspaceRoot: "/data/scratch",
      homeWorkspaceRoot: "/data/home",
    };
    expect(canStartCaptain({ workspaceRoot: "/work/app" }, config)).toBe(true);
    expect(canStartCaptain({ workspaceRoot: "/data/home" }, config)).toBe(false);
    expect(canStartCaptain({ workspaceRoot: "/data/scratch" }, config)).toBe(false);
    expect(canStartCaptain({ workspaceRoot: "/legacy", isScratch: true }, config)).toBe(false);
    expect(canStartCaptain(null, config)).toBe(false);
  });

  it("matches only Home's folder and keeps scratch projects available for new threads", () => {
    const home = { environmentId: "env-1", workspaceRoot: "/data/home" };
    const scratch = {
      environmentId: "env-1",
      workspaceRoot: "/data/scratch",
      isScratch: true as const,
    };
    const app = { environmentId: "env-1", workspaceRoot: "/work/app" };
    const unloaded = { environmentId: "env-loading", workspaceRoot: "/other/app" };
    const configs = new Map([["env-1", { homeWorkspaceRoot: "/data/home" }]]);

    expect(isHomeProject(home, "/data/home")).toBe(true);
    expect(isHomeProject(scratch, "/data/home")).toBe(false);
    expect(isHomeProject(scratch, undefined)).toBe(false);
    expect(withoutHomeProjects([home, scratch, app, unloaded], configs)).toEqual([scratch, app]);
  });
});

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("hasUnrepresentableProjectPathWhitespace", () => {
  it("rejects paths that would lose whitespace from the final folder name", () => {
    for (const path of [
      "/workspace/demo ",
      "/workspace/demo /",
      "/workspace/demo /child/..",
      "demo /.",
    ]) {
      expect(hasUnrepresentableProjectPathWhitespace(path, "Linux"), path).toBe(true);
    }
    expect(hasUnrepresentableProjectPathWhitespace("./demo /.", "Linux", "/workspace")).toBe(true);
  });

  it("rejects Windows paths whose folder name ends in whitespace Windows keeps", () => {
    for (const path of [
      "C:\\Users\\me\\inbox\u3000",
      "C:\\Users\\me\\inbox\u3000\\",
      "C:\\Users\\me\\inbox\u3000\\child\\..",
      "inbox\u3000\\.",
      "C:\\Users\\me\\inbox \\",
    ]) {
      expect(hasUnrepresentableProjectPathWhitespace(path, "Win32"), path).toBe(true);
    }
  });

  it("allows a normal folder with a trailing slash and whitespace in a parent folder", () => {
    expect(hasUnrepresentableProjectPathWhitespace("/workspace/demo /child/", "Linux")).toBe(false);
    expect(hasUnrepresentableProjectPathWhitespace("C:\\demo\u3000\\child\\", "Win32")).toBe(false);
  });
});

describe("resolveFolderPickerInitialPath", () => {
  it.each([
    ["/workspace/demo /", "/workspace/demo "],
    ["./demo /", undefined],
  ])("keeps the space that ends the folder name in %j", (browseDirectoryPath, parentPath) => {
    expect(
      resolveFolderPickerInitialPath({
        browseDirectoryPath,
        browseParentPath: parentPath,
        currentProjectCwd: "/workspace",
        platform: "Linux",
      }),
    ).toBe("/workspace/demo ");
  });
});
