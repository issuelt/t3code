import * as NodeModule from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
  displayNames: Object.getOwnPropertyDescriptor(Intl, "DisplayNames"),
  pluralRules: Object.getOwnPropertyDescriptor(Intl, "PluralRules"),
};
const timeZone = process.env.TZ;

function restoreIntlProperty(
  key: "DisplayNames" | "PluralRules",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) Object.defineProperty(Intl, key, descriptor);
  else delete (Intl as Partial<typeof Intl>)[key];
}

describe("intl-polyfills", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });
  afterAll(() => {
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    restoreIntlProperty("DisplayNames", native.displayNames);
    restoreIntlProperty("PluralRules", native.pluralRules);
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  });

  it("installs DisplayNames and PluralRules directly via polyfill-force with locale data", () => {
    const require = NodeModule.createRequire(import.meta.url);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-displaynames/should-polyfill")]),
    ).toBe(false);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-pluralrules/should-polyfill")]),
    ).toBe(false);
    expect((Intl.DisplayNames as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect((Intl.PluralRules as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect(new Intl.DisplayNames(["en"], { type: "language" }).of("fr")).toBe("French");
    expect(new Intl.PluralRules("pl").select(2)).toBe("few");
  });

  it("follows a device time zone change", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    process.env.TZ = "UTC";
    const utc = date.toLocaleTimeString("en-US");
    process.env.TZ = "Asia/Kolkata";
    expect(date.toLocaleTimeString("en-US")).not.toBe(utc);
    expect(date.toLocaleTimeString("en-US")).toBe(native.toLocaleTimeString.call(date, "en-US"));

    const options = { hour: "numeric", minute: "2-digit" } as const;
    process.env.TZ = "America/New_York";
    new Date(Date.UTC(2026, 6, 31, 12)).toLocaleTimeString([], options);
    process.env.TZ = "America/Santo_Domingo";
    expect(date.toLocaleTimeString([], options)).toBe(
      native.toLocaleTimeString.call(date, [], options),
    );
  });

  it("keeps plural answers apart for rules that differ", () => {
    const counts = [0, 1, 2, 5, 21];
    const ask = (rules: Intl.PluralRules) => counts.map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["other", "one", "other", "other", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual([
      "other",
      "one",
      "two",
      "other",
      "one",
    ]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["many", "one", "few", "many", "one"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
    expect(new Intl.PluralRules("en").select(1)).toBe("one");
  });

  // Nested so it runs before the suite restores the native constructors.
  describe("shared plural rules", () => {
    it("builds one instance for equal arguments", () => {
      const cardinal = new Intl.PluralRules("en");

      expect(new Intl.PluralRules("en")).toBe(cardinal);
      expect(new Intl.PluralRules(["en"])).toBe(cardinal);
      expect(new Intl.PluralRules("en", { type: "ordinal" })).not.toBe(cardinal);
      expect(new Intl.PluralRules("de")).not.toBe(cardinal);
    });

    it("selects the same categories as an unshared instance", () => {
      expect(new Intl.PluralRules("en").select(1)).toBe("one");
      expect(new Intl.PluralRules("en").select(2)).toBe("other");
      expect(new Intl.PluralRules("en", { type: "ordinal" }).select(2)).toBe("two");
      expect(new Intl.PluralRules("en")).toBeInstanceOf(Intl.PluralRules);
    });

    it("does not share arguments a key cannot describe", () => {
      const plain = new Intl.PluralRules("en", {});
      const inherited: Intl.PluralRulesOptions = Object.create({ type: "ordinal" });
      expect(new Intl.PluralRules("en", inherited)).not.toBe(plain);
      expect(new Intl.PluralRules("en", inherited).select(2)).toBe("two");

      const hidden = Object.defineProperty({}, "type", { value: "ordinal" });
      expect(new Intl.PluralRules("en", hidden).select(2)).toBe("two");
      const getter = {
        get type() {
          return "ordinal" as const;
        },
      };
      expect(new Intl.PluralRules("en", getter).select(2)).toBe("two");

      expect(new Intl.PluralRules(new Intl.Locale("ru")).select(2)).toBe("few");
      expect(new Intl.PluralRules(new Intl.Locale("en")).select(2)).toBe("other");
      expect(new Intl.PluralRules()).not.toBe(new Intl.PluralRules());

      // The polyfill reads the list by index; JSON would read its toJSON instead.
      const english = new Intl.PluralRules(["en"]);
      const englishCardinal = new Intl.PluralRules(["en"], { type: "cardinal" });
      const russian = Object.assign(["ru"], { toJSON: () => ["en"] });
      expect(new Intl.PluralRules(russian)).not.toBe(english);
      expect(new Intl.PluralRules(russian).select(2)).toBe("few");
      expect(new Intl.PluralRules(russian, { type: "cardinal" })).not.toBe(englishCardinal);
      expect(new Intl.PluralRules(russian, { type: "cardinal" }).select(2)).toBe("few");
    });

    it("builds a subclass as the subclass", () => {
      class Rules extends Intl.PluralRules {}

      expect(new Rules("en")).toBeInstanceOf(Rules);
      expect(new Intl.PluralRules("en")).not.toBeInstanceOf(Rules);
    });
  });
});
