/**
 * Tiny i18n layer for WallFlow — no external library.
 *
 * The stored preference is `settings.language`: 'system' | 'zh' | 'en', and the
 * default on a fresh install is 'system'. 'system' is resolved to a concrete
 * dictionary once, from the native locale (`NativeModules.I18nManager` /
 * `SettingsManager`) with `Intl.DateTimeFormat()` as the fallback — see
 * `detectSystemLanguage()`.
 *
 * `useT()` subscribes to that one primitive with a zustand selector, so changing
 * the language in Settings re-renders every component that calls the hook
 * immediately — memo boundaries do not block it, because the subscription is
 * inside the component that renders the text.
 *
 *   const t = useT();
 *   t('rules.emptyTitle')
 *   t('photos.deletedToast', { count: 3 })
 *
 * Keys are dot paths into zh.ts / en.ts. A missing English key falls back to the
 * Chinese string, and a key missing from both returns the key itself so an
 * omission is visible instead of blank.
 */
import { useCallback } from 'react';
import { I18nManager, NativeModules } from 'react-native';
import { useStore, type LanguagePreference, type Rule } from '../store/state';
import {
  batteryThresholdFor,
  intervalMinutesFor,
  ruleDefaultName,
  ruleDisplayName,
  selectedWeekdays,
  sunEventOf,
  wifiSsidFor,
} from '../store/ruleEngine';
import { en } from './en';
import { zh, type Dictionary } from './zh';

export type Language = 'zh' | 'en';
export type TFunction = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

const DICTIONARIES: Record<Language, Dictionary> = { zh, en };

/** Narrow an arbitrary locale tag ("zh-Hans-CN", "en_US", …) to a language. */
function normalizeLanguage(tag: unknown): Language | null {
  if (typeof tag !== 'string' || tag.trim() === '') return null;
  const lower = tag.toLowerCase();
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('en')) return 'en';
  return null;
}

/** Cached because the native locale cannot change while the JS bundle runs. */
let cachedSystemLanguage: Language | null = null;

/**
 * The device language, resolved on first use and cached for the session.
 *
 * Order of preference:
 *   1. `I18nManager.getConstants().localeIdentifier` — Android's Locale and
 *      iOS's current locale, which both include the region (`zh_CN`, `en_US`).
 *   2. `NativeModules.I18nManager.localeIdentifier` (older bridge shape) and,
 *      on iOS, `NativeModules.SettingsManager` (`AppleLocale` /
 *      `AppleLanguages[0]`).
 *   3. `Intl.DateTimeFormat().resolvedOptions().locale` — pure JS, present in
 *      Hermes; the last resort when the native modules are unavailable (Jest,
 *      a bridge-less runtime).
 *
 * Anything that is neither Chinese nor English falls back to 'zh', the app's
 * original language. Every native access is guarded: a missing module must not
 * break rendering.
 */
export function detectSystemLanguage(): Language {
  if (cachedSystemLanguage) return cachedSystemLanguage;

  const candidates: unknown[] = [];
  try {
    // Android's Locale / iOS's current locale, e.g. "zh_CN" or "en_US".
    candidates.push(I18nManager.getConstants().localeIdentifier);
    const i18n = NativeModules.I18nManager as
      | { localeIdentifier?: string }
      | undefined;
    candidates.push(i18n?.localeIdentifier);
    const settings = NativeModules.SettingsManager as
      | { settings?: { AppleLocale?: string; AppleLanguages?: string[] } }
      | undefined;
    candidates.push(settings?.settings?.AppleLocale);
    candidates.push(settings?.settings?.AppleLanguages?.[0]);
  } catch {
    // no bridge (tests, web): Intl below is the fallback
  }

  let resolved: Language | null = null;
  for (const candidate of candidates) {
    resolved = normalizeLanguage(candidate);
    if (resolved) break;
  }

  if (!resolved) {
    try {
      resolved = normalizeLanguage(Intl.DateTimeFormat().resolvedOptions().locale);
    } catch {
      // Intl unavailable: keep the Chinese fallback
    }
  }

  cachedSystemLanguage = resolved ?? 'zh';
  return cachedSystemLanguage;
}

/** Turn the stored preference into the language a dictionary can be picked for. */
export function resolveLanguage(preference: LanguagePreference): Language {
  return preference === 'system' ? detectSystemLanguage() : preference;
}

/** Resolve a dot path in one dictionary; undefined when any segment is missing. */
function lookup(dictionary: Dictionary, key: string): unknown {
  let current: unknown = dictionary;
  for (const part of key.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Fill `{name}` placeholders. Unknown placeholders stay visible. */
function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

function translateWith(
  dictionary: Dictionary,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const found = lookup(dictionary, key);
  if (typeof found === 'string') return interpolate(found, vars);
  const fallback = lookup(zh, key);
  if (typeof fallback === 'string') return interpolate(fallback, vars);
  return key;
}

/** Non-hook lookup for code that already knows the language (rare). */
export function translate(
  language: Language,
  key: string,
  vars?: Record<string, string | number>,
): string {
  return translateWith(DICTIONARIES[language] ?? zh, key, vars);
}

/**
 * The hook every screen uses. Re-renders the caller when `settings.language`
 * changes because the store subscription is part of this component.
 */
export function useT(): TFunction {
  const preference = useStore((state) => state.settings.language);
  const dictionary = DICTIONARIES[resolveLanguage(preference)] ?? zh;
  return useCallback<TFunction>(
    (key, vars) => translateWith(dictionary, key, vars),
    [dictionary],
  );
}

/** The language currently in effect ('system' already resolved). */
export function useLanguage(): Language {
  const preference = useStore((state) => state.settings.language);
  return resolveLanguage(preference);
}

/* ------------------------------------------------------------ rule wording */

function clockOf(rule: Rule): string {
  const config = (rule.config ?? {}) as Record<string, unknown>;
  const raw = typeof config.at === 'string' ? config.at.trim() : '';
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) return '08:00';
  const hours = Math.min(23, Math.max(0, Number(match[1])));
  const minutes = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function intervalWording(
  rule: Rule,
  t: TFunction,
  kind: 'name' | 'desc',
): string {
  const minutes = intervalMinutesFor(rule);
  if (minutes < 60) {
    return t(
      kind === 'name' ? 'rule.name.intervalMinutes' : 'rule.desc.intervalMinutes',
      { minutes },
    );
  }
  const hours = minutes / 60;
  const shown = Number.isInteger(hours)
    ? String(hours)
    : String(Math.round(hours * 100) / 100);
  return t(
    kind === 'name' ? 'rule.name.intervalHours' : 'rule.desc.intervalHours',
    { hours: shown },
  );
}

/** 每天 / 工作日 / 周一、三 — localized. */
export function localizedDaysLabel(days: readonly number[], t: TFunction): string {
  if (days.length === 0 || days.length === 7) return t('rule.everyDay');
  const sorted = [...days].sort((left, right) => left - right);
  if (sorted.length === 5 && sorted.every((day) => day >= 1 && day <= 5)) {
    return t('rule.workdays');
  }
  const names = sorted
    .map((day) => t(`rule.weekdayShort.${day}`))
    .join(t('rule.weekdayJoin'));
  return `${t('rule.weekdayPrefix')}${names}`;
}

/** The localized equivalent of `ruleDefaultName(rule)`. */
export function localizedRuleName(rule: Rule, t: TFunction): string {
  const actual = ruleDisplayName(rule);
  // A real custom name is user data and is never translated.
  if (actual !== ruleDefaultName(rule)) return actual;

  const config = (rule.config ?? {}) as Record<string, unknown>;
  switch (rule.trigger as string) {
    case 'interval':
      return intervalWording(rule, t, 'name');
    case 'daily':
      return t('rule.name.daily', { time: clockOf(rule) });
    case 'weekday':
      return t('rule.name.weekday', { time: clockOf(rule) });
    case 'screen':
      return t('rule.name.screenOn');
    case 'unlock':
      return t('rule.name.unlock');
    case 'battery':
      return t('rule.name.battery', { percent: batteryThresholdFor(rule) });
    case 'wifi':
      return t('rule.name.wifi');
    case 'sunrise':
      return t(
        config.when === 'sunset' ? 'rule.name.sunset' : 'rule.name.sunrise',
      );
    default:
      return t('rule.name.auto');
  }
}

/**
 * The localized version of RuleScreen's live trigger description. Mirrors the
 * Chinese wording exactly (including the screen-off vs screen-on distinction
 * between the description and the generated rule name).
 */
export function localizedRuleDescription(rule: Rule, t: TFunction): string {
  const config = (rule.config ?? {}) as Record<string, unknown>;
  switch (rule.trigger as string) {
    case 'interval':
      return intervalWording(rule, t, 'desc');
    case 'daily':
      return t('rule.desc.daily', { time: clockOf(rule) });
    case 'weekday':
      return t('rule.desc.weekday', {
        days: localizedDaysLabel(selectedWeekdays(rule), t),
        time: clockOf(rule),
      });
    case 'screen':
      return t('rule.desc.screenOff');
    case 'battery':
      return t('rule.desc.battery', { percent: batteryThresholdFor(rule) });
    case 'wifi': {
      const network = wifiSsidFor(rule);
      return network
        ? t('rule.desc.wifiNamed', { ssid: network })
        : t('rule.desc.wifi');
    }
    case 'bluetooth': {
      const device = typeof config.name === 'string' ? config.name.trim() : '';
      return device
        ? t('rule.desc.bluetoothNamed', { name: device })
        : t('rule.desc.bluetooth');
    }
    case 'sunrise':
      return t(
        sunEventOf(rule) === 'sunset' ? 'rule.desc.sunset' : 'rule.desc.sunrise',
      );
    case 'unlock':
      return t('rule.desc.unlock');
    default:
      return t('rule.desc.auto');
  }
}

export default useT;
