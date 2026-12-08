// GT validates every locale with Intl.Locale and English Intl.DisplayNames, and selects every plural
// branch with Intl.PluralRules; Hermes has none of them, so plural messages would render as raw ICU.
// gt-react-native's Babel plugin would inject these; plain imports keep the Metro and Babel config unchanged.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
// Skip shouldPolyfill(): when native Intl.DisplayNames/PluralRules are missing, FormatJS runs
// intl-localematcher across the full generated locale lists on every Hermes cold start.
import "@formatjs/intl-displaynames/polyfill-force";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill-force";
import "@formatjs/intl-pluralrules/locale-data/en";
import "@formatjs/intl-pluralrules/locale-data/de";
import "@formatjs/intl-pluralrules/locale-data/es";
import "@formatjs/intl-pluralrules/locale-data/fr";
import "@formatjs/intl-pluralrules/locale-data/ja";
import "@formatjs/intl-pluralrules/locale-data/ko";
import "@formatjs/intl-pluralrules/locale-data/pl";
import "@formatjs/intl-pluralrules/locale-data/pt";
import "@formatjs/intl-pluralrules/locale-data/ru";
import "@formatjs/intl-pluralrules/locale-data/sv";
import "@formatjs/intl-pluralrules/locale-data/zh";
import { Platform } from "react-native";

// The plural polyfill runs decimal arithmetic on every select: the markdown view asks for 101
// counts per message it mounts (~100 ms opening a long thread) and plural messages ask per render.
// A category depends only on the rules' resolved options and the number.
const selectPlural = Intl.PluralRules.prototype.select;
const rulesKeys = new WeakMap<Intl.PluralRules, string>();
const categoriesByRules = new Map<string, Map<number, Intl.LDMLPluralRule>>();
Intl.PluralRules.prototype.select = function (this: Intl.PluralRules, value: number) {
  if (typeof value !== "number") return selectPlural.call(this, value);
  let key = rulesKeys.get(this);
  if (key === undefined) {
    key = JSON.stringify(this.resolvedOptions());
    rulesKeys.set(this, key);
  }
  let categories = categoriesByRules.get(key);
  if (!categories || categories.size > 1000) {
    categories = new Map();
    categoriesByRules.set(key, categories);
  }
  const cached = categories.get(value);
  if (cached !== undefined) return cached;
  const category = selectPlural.call(this, value);
  categories.set(value, category);
  return category;
};

// Hermes on Android builds a fresh collator across JNI for every localeCompare, so sorting a few
// hundred labels took a quarter second; one shared collator compares the same way ~17x faster.
if (Platform.OS === "android") {
  const collator = new Intl.Collator();
  const localeCompare = String.prototype.localeCompare;
  String.prototype.localeCompare = function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return locales === undefined && options === undefined
      ? collator.compare(this, that)
      : localeCompare.call(this, that, locales, options);
  };

  // Date's locale methods pay the same per-call cost (~25x a shared formatter), so they reuse one
  // formatter per locale and options. Defaults follow ECMA-402 ToDateTimeOptions.
  const dateFields = ["weekday", "year", "month", "day"] as const;
  const timeFields = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"] as const;
  const formatters = new Map<string, Intl.DateTimeFormat>();
  const cachedDateMethod = (
    native: (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) => string,
    required: "any" | "date" | "time",
    defaults: "all" | "date" | "time",
  ) =>
    function (this: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      // Native keeps the spec's TypeError for a time style on a date-only method (and the
      // reverse), its own text for an invalid date, and inherited options the spread would drop.
      if (
        (options != null && Object.getPrototypeOf(options) !== Object.prototype) ||
        (required === "date" && options?.timeStyle !== undefined) ||
        (required === "time" && options?.dateStyle !== undefined) ||
        (options?.timeZone === undefined &&
          (options?.timeZoneName !== undefined ||
            options?.timeStyle === "full" ||
            options?.timeStyle === "long")) ||
        Number.isNaN(this.getTime())
      )
        return native.call(this, locales, options);
      // Intl.Locale objects stringify to their tags; JSON would collapse them all to {}. Without an
      // explicit zone, a UTC formatter shows the wall time shifted by the date's native local offset,
      // which follows device zone changes; a formatter bound to the device zone would keep its old
      // zone, and naming the current zone would mean building a formatter per call.
      const local = options?.timeZone === undefined;
      const key = JSON.stringify([
        required,
        defaults,
        typeof locales === "object" ? [locales].flat().map(String) : locales,
        options,
      ]);
      let formatter = formatters.get(key);
      if (!formatter) {
        const has = (fields: ReadonlyArray<keyof Intl.DateTimeFormatOptions>) =>
          fields.some((field) => options?.[field] !== undefined);
        const needsDefaults =
          options?.dateStyle === undefined &&
          options?.timeStyle === undefined &&
          !(required !== "time" && has(dateFields)) &&
          !(required !== "date" && has(timeFields));
        formatter = new Intl.DateTimeFormat(locales, {
          ...options,
          ...(local ? { timeZone: "UTC" } : {}),
          ...(needsDefaults && defaults !== "time"
            ? { year: "numeric", month: "numeric", day: "numeric" }
            : {}),
          ...(needsDefaults && defaults !== "date"
            ? { hour: "numeric", minute: "numeric", second: "numeric" }
            : {}),
        });
        formatters.set(key, formatter);
      }
      return formatter.format(
        local ? new Date(this.getTime() - this.getTimezoneOffset() * 60_000) : this,
      );
    };
  Date.prototype.toLocaleString = cachedDateMethod(Date.prototype.toLocaleString, "any", "all");
  Date.prototype.toLocaleDateString = cachedDateMethod(
    Date.prototype.toLocaleDateString,
    "date",
    "date",
  );
  Date.prototype.toLocaleTimeString = cachedDateMethod(
    Date.prototype.toLocaleTimeString,
    "time",
    "time",
  );
}

// GT builds a new Intl.PluralRules for every plural message it formats, and the polyfill's
// constructor compares the locale with every locale it knows. One launch formats over a hundred
// plural messages, so equal arguments share one instance. An instance holds no state that changes.
const PolyfilledPluralRules = Intl.PluralRules;
const sharedPluralRules = new Map<string, Intl.PluralRules>();

/**
 * The key for arguments a string describes in full: locale tags, and options that are a plain
 * record of primitive values. Null for anything else, such as an Intl.Locale, inherited options
 * or an option getter.
 */
function sharedPluralRulesKey(args: ReadonlyArray<unknown>): string | null {
  const [locales, options] = args;
  // A plain copy read by index, as the polyfill reads the list: serializing the caller's array
  // would run its own toJSON, so ["ru"] could key as ["en"].
  const tags =
    typeof locales === "string"
      ? [locales]
      : Array.isArray(locales)
        ? Array.from({ length: locales.length }, (_, index): unknown => locales[index])
        : null;
  if (args.length > 2 || tags === null || !tags.every((tag) => typeof tag === "string")) {
    return null;
  }
  if (options === undefined) return JSON.stringify([tags]);
  if (
    typeof options !== "object" ||
    options === null ||
    Object.getPrototypeOf(options) !== Object.prototype
  ) {
    return null;
  }
  const entries = Object.entries(Object.getOwnPropertyDescriptors(options))
    .map(([name, property]) => [name, property.value] as const)
    .sort(([left], [right]) => (left < right ? -1 : 1));
  return entries.every(([, value]) => ["string", "number", "boolean"].includes(typeof value))
    ? JSON.stringify([tags, entries])
    : null;
}

const SharedPluralRules: typeof Intl.PluralRules = new Proxy(PolyfilledPluralRules, {
  construct(target, args, newTarget) {
    // A subclass must get its own instance.
    const key = newTarget === SharedPluralRules ? sharedPluralRulesKey(args) : null;
    const shared = key === null ? undefined : sharedPluralRules.get(key);
    if (shared !== undefined) return shared;
    const rules: Intl.PluralRules = Reflect.construct(target, args, newTarget);
    if (key !== null) sharedPluralRules.set(key, rules);
    return rules;
  },
});
// The property is read-only in the lib types; the polyfill defines it the same way.
Object.defineProperty(Intl, "PluralRules", {
  configurable: true,
  writable: true,
  value: SharedPluralRules,
});
