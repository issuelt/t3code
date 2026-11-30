import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
};
const timeZone = process.env.TZ;

describe("Android Date locale formatter cache", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });
  afterAll(() => {
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  });

  it("keeps different Intl.Locale objects apart", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    const options = { month: "long", timeZone: "UTC" } as const;
    expect(date.toLocaleDateString(new Intl.Locale("en-US"), options)).toBe("January");
    expect(date.toLocaleDateString(new Intl.Locale("de-DE"), options)).toBe("Januar");
  });

  it("reads inherited options", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 9));
    const options = Object.create({ hour: "2-digit", timeZone: "UTC" });
    expect(date.toLocaleString("en-US", options)).toBe("09 AM");
  });

  it("follows a device time zone change", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    process.env.TZ = "UTC";
    const utc = date.toLocaleTimeString("en-US");
    process.env.TZ = "Asia/Kolkata";
    expect(date.toLocaleTimeString("en-US")).not.toBe(utc);
    expect(date.toLocaleTimeString("en-US")).toBe(native.toLocaleTimeString.call(date, "en-US"));
  });
});

describe("shared plural rules", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });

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
  });

  it("builds a subclass as the subclass", () => {
    class Rules extends Intl.PluralRules {}

    expect(new Rules("en")).toBeInstanceOf(Rules);
    expect(new Intl.PluralRules("en")).not.toBeInstanceOf(Rules);
  });
});
