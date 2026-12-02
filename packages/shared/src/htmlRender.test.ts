import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import {
  HTML_ARTIFACT_SANDBOX,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
  htmlArtifactDocument,
  htmlRenderThemeMessage,
  stripHtmlRenderBootstrap,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  htmlRenderTheme,
} from "./htmlRender.ts";
import { T3_CODE_DARK_THEME_COLORS } from "./themePalettes.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFileName", () => {
  it("never ends on half of an emoji at the length limit", () => {
    const fits = "a".repeat(118);
    const crosses = "a".repeat(119);
    expect(htmlRenderFileName(`${fits}🚀 report`)).toBe(`${fits}🚀.html`);
    expect(htmlRenderFileName(`${crosses}🚀 report`)).toBe(`${crosses}.html`);
  });
});

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it.each([
    "<html><head data-condition='x > 0'>",
    '<html><head data-condition="x > 0" data-label=\'it "works"\'>',
    "<html data-condition='x > 0'>",
    '<html data-condition="x > 0" data-label="it \'works\'">',
  ])("keeps the bootstrap after the complete opening tag: %s", (opening) => {
    const prefix = `<!doctype html>${opening}`;
    const head = opening.startsWith("<html><head") ? "" : "<head>";
    const content = `${head ? "" : "<title>Report</title></head>"}<body><p>Report</p></body></html>`;
    const injected = injectHtmlRenderBootstrap(prefix + content);
    expect(injected.startsWith(`${prefix}${head}<meta charset="utf-8">`)).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeGreaterThan(prefix.length);
    expect(injected).toContain('<script data-t3-html-render-bootstrap="1">');
    expect(injected.endsWith(content)).toBe(true);
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each([
    '<meta data-name="viewport" content="card">',
    '<meta name="viewport-fit" content="cover">',
    "<meta name=viewport-fit content=cover>",
  ])("injects a default viewport when metadata is only viewport-like: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<meta name='viewport' content='width=600'>",
    "<meta name=viewport />",
    '<meta data-x="1"name="viewport" content="width=600">',
    '<meta data-if="a>b" name="viewport" content="width=600">',
  ])("preserves a genuine viewport declaration: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).not.toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each(["textarea", "iframe", "plaintext"])("keeps the bootstrap outside %s content", (tag) => {
    const fragment = `<${tag}><head><meta name="viewport"></head></${tag}>`;
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeLessThan(injected.indexOf(`<${tag}>`));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    '<template><head><meta name="viewport"></head></template>',
    '<template><template>inner</template><head><meta name="viewport"></head></template>',
    '<template data-if="a<b"><head><meta name="viewport"></head></template>',
  ])("keeps the bootstrap outside inert template content: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeLessThan(injected.indexOf("<template"));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<template ",
    "<template '",
    "<meta ",
    "<meta name ",
    '<meta "',
    "<head ",
    "<head '",
    '<html a="b" ',
  ])("scans a run of unclosed %s tags in one pass", (tag) => {
    const fragment = tag.repeat(2_000_000 / tag.length);
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it("ignores tags written inside comments and scripts", () => {
    const html =
      '<!-- copy <head> and <meta name="viewport"> here --><html><head>' +
      "<script>const tag = '<meta name=\"viewport\">';</script></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    expect(injected.indexOf('<style id="t3-theme">')).toBeGreaterThan(
      injected.indexOf("<html><head>"),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
  });
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("keeps the page's other images, dropping unsafe ones, around the clicked image", () => {
    const b = { src: "https://example.com/b.png", name: "B" };
    const params = {
      ...b,
      images: [{ src: "https://example.com/a.png", name: "A" }, { src: "blob:null/1" }, b, null],
      index: 2,
    };
    const request = (overrides: object) =>
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { ...params, ...overrides },
      });
    expect(request({})).toEqual({
      images: [{ src: "https://example.com/a.png", name: "A" }, b],
      index: 1,
    });
    // An index that does not point at the clicked image falls back to that image alone.
    expect(request({ index: 0 })).toEqual({ images: [b], index: 0 });
    expect(request({ index: -1 })).toEqual({ images: [b], index: 0 });
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

describe("stripHtmlRenderBootstrap", () => {
  it("removes the host bridge while keeping the page's scripts", () => {
    const page =
      '<html><head></head><body><script>document.body.textContent = "ready"</script></body></html>';
    const result = stripHtmlRenderBootstrap(injectHtmlRenderBootstrap(page));
    expect(result).not.toContain("t3/notifications/shortcuts");
    expect(result).toContain('<script>document.body.textContent = "ready"</script>');
  });
});

it("removes versioned and legacy bootstraps independently of their source formatting", () => {
  const legacy = `<script>(function () { var s = document.getElementById('t3-theme');
      /* older release */ notify('ui/open-link'); notify('ui/notifications/host-context-changed'); })();</script>`;
  expect(stripHtmlRenderBootstrap(legacy)).toBe("");
  expect(
    stripHtmlRenderBootstrap('<script data-t3-html-render-bootstrap="2">different()</script>'),
  ).toBe("");
  const page = '<!-- <script>example</script> --><script>const text = "ui/open-link";</script>';
  expect(stripHtmlRenderBootstrap(page)).toBe(page);
});

describe("htmlArtifactDocument", () => {
  const theme = { appearance: "dark", variables: { "--background": "#123456" } } as const;

  it("allows linked tabs to use their own origin without granting the artifact host-origin access", () => {
    const permissions = HTML_ARTIFACT_SANDBOX.split(" ");
    expect(permissions).toContain("allow-popups-to-escape-sandbox");
    expect(permissions).not.toContain("allow-same-origin");
    expect(permissions).not.toContain("allow-top-navigation");
  });

  it("permits HTTPS resources explicitly while denying unspecified resource types", () => {
    const html = htmlArtifactDocument("<p>Artifact</p>", theme);
    const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
    if (!policy) throw new Error("Artifact resource policy is missing");
    const directives = new Map(
      policy.split(";").map((directive) => {
        const [name, ...sources] = directive.trim().split(/\s+/);
        return [name, sources];
      }),
    );
    for (const resource of ["script", "style", "img", "font", "connect"]) {
      expect(directives.get(`${resource}-src`), resource).toContain("https:");
    }
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["about:"]);
  });

  it("executes the preserved page script and consumes HTTPS data after removing the inline bridge", async () => {
    const html = htmlArtifactDocument(
      injectHtmlRenderBootstrap(`<html><head>
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
        <script src="https://cdn.example/chart.js"></script>
        </head><body><img src="https://cdn.example/chart.png"><script>
        globalThis.ready = fetch("https://data.example/chart.json")
          .then(response => response.json())
          .then(data => { document.body.textContent = data.title; });
        </script></body></html>`),
      theme,
    );
    const requests: string[] = [];
    const style = { textContent: "" };
    const body = { textContent: "" };
    const context = NodeVM.createContext({
      URL,
      window: { parent: {}, addEventListener: () => {} },
      document: {
        body,
        getElementById: () => style,
        addEventListener: () => {},
      },
      fetch: async (url: string) => {
        requests.push(url);
        return Response.json({ title: "Loaded chart" });
      },
    });
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!/\bsrc=/.test(script[1] ?? "")) NodeVM.runInContext(script[2] ?? "", context);
    }
    await NodeVM.runInContext("ready", context);
    expect(requests).toEqual(["https://data.example/chart.json"]);
    expect(body.textContent).toBe("Loaded chart");
    expect(style.textContent).toContain("--background:#123456");
    expect(html).toContain('href="https://fonts.googleapis.com/css2?family=Inter"');
    expect(html).toContain('src="https://cdn.example/chart.js"');
    expect(html).toContain('src="https://cdn.example/chart.png"');
  });

  it("initializes the theme before page scripts without retaining host requests", () => {
    const html = htmlArtifactDocument(
      injectHtmlRenderBootstrap("<script>interactive()</script>"),
      theme,
    );
    expect(html).not.toContain("t3/notifications/shortcuts");
    expect(html).not.toContain("window.parent.postMessage");
    expect(html).toContain('<base href="about:blank">');
    expect(html.indexOf("apply(")).toBeLessThan(html.indexOf("interactive()"));
    expect(html).toContain("base-uri about:; form-action 'none'");
  });

  it("applies live parent themes and opens only ordinary web links without an opener", () => {
    const html = htmlArtifactDocument("<p>Artifact</p>", theme);
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
    if (!script) throw new Error("Artifact bootstrap is missing");
    const style = { textContent: "", scrollIntoView: () => {} };
    const parent = {};
    const messages: Array<(event: unknown) => void> = [];
    const clicks: Array<(event: unknown) => void> = [];
    NodeVM.runInNewContext(script, {
      URL,
      window: {
        parent,
        addEventListener: (_name: string, listener: (event: unknown) => void) =>
          messages.push(listener),
      },
      document: {
        getElementById: () => style,
        addEventListener: (_name: string, listener: (event: unknown) => void) =>
          clicks.push(listener),
      },
    });
    expect(style.textContent).toContain("--background:#123456");
    const update = htmlRenderThemeMessage({
      appearance: "light",
      variables: { "--background": "#ffffff" },
    });
    messages[0]?.({ source: {}, data: update });
    expect(style.textContent).toContain("--background:#123456");
    messages[0]?.({ source: parent, data: update });
    expect(style.textContent).toContain("color-scheme:light");
    expect(style.textContent).toContain("--background:#ffffff");
    for (const href of [
      "https://example.com",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "/api/assets",
      "#section",
    ]) {
      const link = {
        matches: () => true,
        getAttribute: () => href,
        target: "",
        rel: "",
        removeAttribute: () => {},
      };
      let prevented = false;
      clicks[0]?.({
        composedPath: () => [link],
        preventDefault: () => {
          prevented = true;
        },
      });
      if (href === "https://example.com") {
        expect(prevented).toBe(false);
        expect(link.target).toBe("_blank");
        expect(link.rel).toBe("noopener noreferrer");
      } else {
        expect(prevented).toBe(true);
      }
    }
  });
});

function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("htmlRenderTheme", () => {
  it("keeps accent-based graphic colors visible on the canvas when the theme accent is dark", () => {
    const { variables } = htmlRenderTheme(
      { ...T3_CODE_DARK_THEME_COLORS, canvas: "#161515", accent: "#21180e" },
      "dark",
    );
    for (const name of ["--chart-1", "--accent"]) {
      expect(contrastRatio(variables[name]!, variables["--background"]!)).toBeGreaterThanOrEqual(3);
    }
  });
});
