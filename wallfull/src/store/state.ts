import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  FREE_PHOTO_LIMIT,
  FREE_RULE_LIMIT,
  licenceFromSettings,
  type LimitReason,
} from '../services/licence';
import { demoPoolItems, demoPools, demoRules, seedWallpapers } from './seed';

/**
 * Persisted application store.
 *
 * Mirrors the WebView build's `src/state.js` shape where the React Native app
 * needs it, but keeps the zustand conventions used by the ported screens.
 * The persisted shape changed when `settings`, the per-pool rotation cursors
 * and the per-rule fire history were added, so the storage version is bumped
 * and `migrate()` upgrades payloads written by earlier builds instead of
 * dropping them.
 */

/**
 * Bump together with any change to the persisted shape (see `migrate`).
 *
 * v3 added `ruleFires` (the per-rule last-fire bookkeeping behind the trigger
 * dedupe). v4 added `settings.licence` (the offline activation record) and made
 * it the source of truth for `settings.licenseTier`, which is now only a
 * backwards-compatible mirror: `migrate` clears a stored `pro` tier that has no
 * matching `licence`, so the placeholder activation of earlier builds cannot
 * survive as a real licence. v5 widened `settings.language` from 'zh' | 'en' to
 * 'system' | 'zh' | 'en' (default 'system') and normalises any value written by
 * an earlier build. v6 drops leftover `unlock` rules: the seeded unlock rule is
 * gone and older installs must not keep showing it, so `migrate` filters those
 * persisted entries away. The storage *key* deliberately stays
 * `wallflow-state-v2`: renaming it would orphan every existing install instead
 * of letting `migrate` add the new field.
 */
const STORAGE_VERSION = 6;

/** Cursor key used by `rotate()` when no album is given: the whole library. */
const LIBRARY_CURSOR = '__library__';

export type Wallpaper = {
  id: string;
  uri: string;
  title: string;
  width: number;
  height: number;
  favorite: boolean;
  createdAt: number;
  /**
   * Live Photo style media: the still above plus an optional short video.
   *
   * Set by the importer (`detectLive` in src/services/live.ts), which writes
   * `false` for an ordinary photo as well, so `undefined` means exactly one
   * thing: "this record predates the feature and was never probed". The
   * preview treats that as a cue to probe it once and store the answer. Both
   * fields stay optional so the demo seed and every earlier record load
   * unchanged as plain stills.
   */
  live?: boolean;
  /**
   * The clip the preview replays, as a `file://` uri into the app cache (the
   * extracted Motion Photo video) or the picked clip's own uri.
   */
  videoUri?: string;
};

/**
 * What `addWallpapers` reports. A refused batch adds nothing at all and says
 * which free-tier ceiling it would have crossed.
 */
export type AddWallpapersResult =
  | { ok: true; added: number; reason?: undefined }
  | { ok: false; reason: LimitReason };

export type Pool = { id: string; name: string; kind: 'favorites' | 'user' };

export type PlayMode = 'sequence' | 'random' | 'shuffle';

/** The two wallpaper surfaces a rule can drive (Rule.screens / Rule.order). */
export type Screen = 'lock' | 'home';

export type Rule = {
  id: string;
  name: string;
  /**
   * `parallax` (gyroscope wallpaper) and `unlock` (ACTION_USER_PRESENT) are two
   * separate event-driven triggers: enabling a parallax rule applies the live
   * wallpaper, while an unlock rule rotates its still images on each unlock.
   */
  trigger:
    | 'daily'
    | 'interval'
    | 'screen'
    | 'unlock'
    | 'battery'
    | 'weekday'
    | 'wifi'
    | 'sunrise'
    | 'parallax';
  config: Record<string, unknown>;
  /**
   * Legacy album binding, copied from `src/state.js`. Rules prefer their own
   * `screens` lists; this album is the fallback when those are empty.
   */
  targetPoolId?: string;
  screens: { lock: string[]; home: string[] };
  order: { lock: PlayMode; home: PlayMode };
  active: boolean;
};

/** Everything a caller has to provide to add a rule; `id` may be supplied. */
export type RuleDraft = Omit<Rule, 'id'> & { id?: string };

/**
 * What `addRule` reports. The success arm keeps the whole Rule (plus `ok`) so
 * existing callers that read `result.id` keep working; the refused arm adds
 * nothing and carries the reason plus an empty id for the same call sites.
 * `RuleEditorSheet` still has to show the limit sheet itself (see NOTES).
 */
export type AddRuleResult =
  | (Rule & { ok: true; reason?: undefined })
  | { ok: false; reason: LimitReason; id: '' };

/**
 * Fire bookkeeping for one rule, persisted so a restart (or a double tick)
 * cannot run the same trigger twice.
 *
 * `lastFireAt` is the epoch millisecond of the last *successful* apply;
 * `lastSlot` is the daily slot that fire consumed (`YYYY-MM-DD@HH:MM`) and is
 * `null` for the other trigger kinds — and for a manual run outside the daily
 * window, which must not swallow the scheduled fire.
 */
export type RuleFireState = {
  lastFireAt: number;
  lastSlot: string | null;
};

/**
 * The stored Pro activation, produced only by `activate()` in
 * src/services/licence.ts after the offline checksum passes. Keeping the code
 * and the moment of activation is what lets 许可证 show them again on the next
 * launch without a network call.
 */
export type Licence = {
  tier: 'pro';
  /** Canonical `WF-XXXX-XXXX-XXXX` code (normalised, uppercase). */
  code: string;
  /** Epoch milliseconds of the activation. */
  activatedAt: number;
};

/**
 * What the user picked in Settings → 语言.
 *
 * `'system'` (the first-launch default) is resolved to a concrete 'zh' / 'en'
 * by `detectSystemLanguage()` in src/i18n/index.ts, so the store keeps the
 * user's choice — "follow the system" — instead of freezing the locale the
 * device happened to have at install time.
 */
export type LanguagePreference = 'system' | 'zh' | 'en';

export type Settings = {
  language: LanguagePreference;
  accent: string;
  target: 'lock' | 'home' | 'both';
  rotationMinutes: number;
  syncEnabled: boolean;
  syncUrl: string;
  lastSyncAt: number | null;
  /**
   * The one licence record: `null` means 未激活. `readLicence()` in
   * src/services/licence.ts is the supported reader — it re-checks the stored
   * code before reporting Pro.
   */
  licence: Licence | null;
  /**
   * Legacy free / pro flag, kept in step by src/services/licence.ts for older
   * backups and payloads. `licence` is the source of truth; do not gate a
   * feature on this field.
   */
  licenseTier: 'free' | 'pro';
};

/**
 * Defaults mirror `state.settings` in src/state.js, plus `licence`: the offline
 * activation record does not exist in the WebView build, whose placeholder only
 * flipped `licenseTier`.
 */
export const DEFAULT_SETTINGS: Settings = {
  language: 'system',
  accent: 'magenta',
  target: 'both',
  rotationMinutes: 240,
  syncEnabled: false,
  syncUrl: '',
  lastSyncAt: null,
  licence: null,
  licenseTier: 'free',
};

export type Stats = { wallpapers: number; pools: number; rules: number };

export type PoolItem = { poolId: string; wallpaperId: string; orderIndex: number };

export type State = {
  wallpapers: Wallpaper[];
  pools: Pool[];
  poolItems: PoolItem[];
  rules: Rule[];
  homeWallpaperId: string | null;
  lockWallpaperId: string | null;
  settings: Settings;
  /** Per-pool rotation cursor: pool id (or LIBRARY_CURSOR) -> last index used. */
  cursors: Record<string, number>;
  /**
   * Per-rule fire bookkeeping, keyed by rule id. Persisted with the rest of the
   * store (AsyncStorage), which is what makes the trigger dedupe survive an app
   * restart. `canFire()` in store/ruleEngine.ts is the gate that reads it.
   */
  ruleFires: Record<string, RuleFireState>;
};

type Actions = {
  /**
   * Append imported wallpapers to the library. An album id also appends one
   * poolItem per photo; without one this is the global import (wallpapers
   * only). The free-tier photo ceiling is checked here and a refused batch
   * changes nothing.
   */
  addWallpapers: (items: Wallpaper[], poolId?: string) => AddWallpapersResult;
  removeWallpaper: (id: string) => void;
  toggleFavorite: (id: string) => void;
  setCurrent: (id: string, screen: 'lock' | 'home' | 'both') => void;
  /**
   * Turn every active `parallax` rule off. Used when a normal still wallpaper
   * is applied: the focus rule for a still image is the still image, so leaving
   * the parallax rule active would let the next rule push bind the live
   * wallpaper over it again.
   */
  deactivateParallaxRules: () => void;
  /**
   * Turn every active rule off once a video live wallpaper takes over the
   * surface. A scheduled still apply would replace the moving wallpaper with a
   * static image — the foreground catch-up tick runs exactly when the system
   * picker returns — so the live wallpaper must become the single owner, the
   * same way `activateParallaxRule` makes a 光栅 rule the owner.
   */
  deactivateActiveRules: () => void;
  setRuleActive: (id: string, active: boolean) => void;
  /**
   * Make one `parallax` rule the live-wallpaper owner after a successful set:
   * write `config.target: 'both'`, switch every other active rule off, and
   * point the current ids at its first photo so the home card and the next
   * preview show what was just applied.
   */
  activateParallaxRule: (id: string) => void;
  /**
   * Point the current-wallpaper ids at a parallax rule's first photo without
   * counting as a normal still-wallpaper apply (and therefore without
   * deactivating the rule). The home card thumbnail and the next preview read
   * these ids.
   */
  showParallaxCurrent: (ruleId: string) => void;
  addRuleImages: (ruleId: string, screen: Screen, ids: string[]) => void;
  moveRuleImage: (ruleId: string, screen: Screen, from: number, to: number) => void;

  /**
   * Advance the current wallpaper inside one album and apply it to both
   * screens. Without `poolId` the whole library rotates.
   *
   * @returns the chosen wallpaper id, or null when the album has no images.
   */
  rotate: (poolId?: string) => string | null;

  /** Album CRUD. A new album always has kind 'user'. */
  createPool: (name: string) => Pool;
  renamePool: (id: string, name: string) => boolean;
  /** Removes the album and its poolItems; the favourites album is protected. */
  deletePool: (id: string) => boolean;

  /** Rule CRUD. `addRule` refuses past the free-tier ceiling with a reason. */
  addRule: (rule: RuleDraft) => AddRuleResult;
  updateRule: (id: string, patch: Partial<Omit<Rule, 'id'>>) => boolean;
  deleteRule: (id: string) => boolean;
  setRuleOrder: (ruleId: string, screen: Screen, mode: PlayMode) => boolean;
  setRuleScreens: (ruleId: string, screen: Screen, ids: string[]) => boolean;

  /**
   * Remember a *successful* fire (manual ones included) so the automatic
   * trigger gate can reject an early repeat. Persisted through the store.
   */
  markRuleFired: (ruleId: string, at: number, slot: string | null) => void;

  setSettings: (patch: Partial<Settings>) => void;
};

let idSequence = 0;

/** Accept only the three values the language radio can write; else follow system. */
function normalizeLanguagePreference(value: unknown): LanguagePreference {
  return value === 'zh' || value === 'en' || value === 'system' ? value : 'system';
}

/**
 * Whether the free-tier ceilings still apply. The licence record is re-read
 * through `licenceFromSettings` on every add, so a corrupted / hand-edited
 * activation can never lift the limits, and deactivating restores them.
 */
function isFreeTier(settings: Settings): boolean {
  return licenceFromSettings(settings) === null;
}

/** `uid(prefix)` equivalent from src/utils.js. */
function makeId(prefix: string): string {
  idSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSequence.toString(36)}`;
}

/**
 * A parallax rule's first live photo, in the same lock-then-home order
 * `resolveParallaxUris` uses for the native layer stack.
 */
function firstParallaxPhotoId(
  rule: Rule,
  wallpapers: readonly Wallpaper[]
): string | null {
  const known = new Set(wallpapers.map((wallpaper) => wallpaper.id));
  const ids = rule.screens.lock.length > 0 ? rule.screens.lock : rule.screens.home;
  return ids.find((id) => known.has(id)) ?? null;
}

/** Every active parallax rule off; the same array when nothing changed. */
function withoutActiveParallax(rules: Rule[]): Rule[] {
  if (!rules.some((rule) => rule.active && rule.trigger === 'parallax')) return rules;
  return rules.map((rule) =>
    rule.active && rule.trigger === 'parallax' ? { ...rule, active: false } : rule
  );
}

/** `select.poolItems(poolId)` resolved to live wallpaper ids, in album order. */
function poolWallpaperIds(state: State, poolId: string): string[] {
  const known = new Set(state.wallpapers.map((wallpaper) => wallpaper.id));
  const ids: string[] = [];
  state.poolItems
    .filter((item) => item.poolId === poolId)
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .forEach((item) => {
      if (known.has(item.wallpaperId) && !ids.includes(item.wallpaperId)) {
        ids.push(item.wallpaperId);
      }
    });
  return ids;
}

export const useStore = create<State & Actions>()(
  persist(
    (set, get) => ({
      wallpapers: seedWallpapers(),
      pools: demoPools,
      poolItems: demoPoolItems(seedWallpapers()),
      rules: demoRules(seedWallpapers()),
      homeWallpaperId: null,
      lockWallpaperId: null,
      settings: DEFAULT_SETTINGS,
      cursors: {},
      ruleFires: {},

      addWallpapers: (items, poolId) => {
        const state = get();
        // A batch is all-or-nothing: the free tier must never end up holding
        // more than FREE_PHOTO_LIMIT photos, so the whole import is refused.
        if (
          items.length > 0 &&
          isFreeTier(state.settings) &&
          state.wallpapers.length + items.length > FREE_PHOTO_LIMIT
        ) {
          return { ok: false, reason: 'photoLimit' };
        }
        set((current) => ({
          wallpapers: [...current.wallpapers, ...items],
          poolItems: poolId
            ? [
                ...current.poolItems,
                ...items.map((item, index) => ({
                  poolId,
                  wallpaperId: item.id,
                  orderIndex: current.poolItems.filter((entry) => entry.poolId === poolId).length + index,
                })),
              ]
            : current.poolItems,
        }));
        return { ok: true, added: items.length };
      },

      removeWallpaper: (id) =>
        set((state) => ({
          wallpapers: state.wallpapers.filter((item) => item.id !== id),
          poolItems: state.poolItems.filter((item) => item.wallpaperId !== id),
          rules: state.rules.map((rule) => ({
            ...rule,
            screens: {
              lock: rule.screens.lock.filter((item) => item !== id),
              home: rule.screens.home.filter((item) => item !== id),
            },
          })),
        })),

      toggleFavorite: (id) =>
        set((state) => ({
          wallpapers: state.wallpapers.map((item) =>
            item.id === id ? { ...item, favorite: !item.favorite } : item
          ),
        })),

      setCurrent: (id, screen) =>
        set((state) => ({
          homeWallpaperId: screen === 'lock' ? state.homeWallpaperId : id,
          lockWallpaperId: screen === 'home' ? state.lockWallpaperId : id,
          // A normal image just replaced whatever was on the screen, so a
          // parallax rule that was driving the surface is no longer the
          // current wallpaper and must not keep being re-applied.
          rules: withoutActiveParallax(state.rules),
        })),

      deactivateParallaxRules: () =>
        set((state) => {
          const rules = withoutActiveParallax(state.rules);
          return rules === state.rules ? {} : { rules };
        }),

      deactivateActiveRules: () =>
        set((state) => {
          if (!state.rules.some((rule) => rule.active)) return {};
          return {
            rules: state.rules.map((rule) =>
              rule.active ? { ...rule, active: false } : rule
            ),
          };
        }),

      setRuleActive: (id, active) =>
        set((state) => {
          const target = state.rules.find((rule) => rule.id === id);
          const rules = state.rules.map((rule) =>
            rule.id === id ? { ...rule, active } : rule
          );
          if (!active || !target || target.trigger !== 'parallax') return { rules };
          const first = firstParallaxPhotoId(target, state.wallpapers);
          if (!first) return { rules };
          return {
            rules,
            homeWallpaperId: first,
            // Android paints one live wallpaper on both surfaces; mirror the
            // lock id only when the rule actually chose lock-screen images.
            lockWallpaperId:
              target.screens.lock.length > 0 ? first : state.lockWallpaperId,
          };
        }),

      activateParallaxRule: (id) =>
        set((state) => {
          const target = state.rules.find((rule) => rule.id === id);
          if (!target || target.trigger !== 'parallax') return {};
          const first = firstParallaxPhotoId(target, state.wallpapers);
          const rules = state.rules.map((rule) => {
            if (rule.id === id) {
              return {
                ...rule,
                config: { ...(rule.config ?? {}), target: 'both' },
                active: true,
              };
            }
            return rule.active ? { ...rule, active: false } : rule;
          });
          if (!first) return { rules };
          return {
            rules,
            homeWallpaperId: first,
            lockWallpaperId:
              target.screens.lock.length > 0 ? first : state.lockWallpaperId,
          };
        }),

      showParallaxCurrent: (ruleId) =>
        set((state) => {
          const rule = state.rules.find((item) => item.id === ruleId);
          if (!rule || rule.trigger !== 'parallax') return {};
          const first = firstParallaxPhotoId(rule, state.wallpapers);
          if (!first) return {};
          return {
            homeWallpaperId: first,
            lockWallpaperId:
              rule.screens.lock.length > 0 ? first : state.lockWallpaperId,
          };
        }),

      addRuleImages: (ruleId, screen, ids) =>
        set((state) => ({
          rules: state.rules.map((rule) => {
            if (rule.id !== ruleId) return rule;
            const list = rule.screens[screen];
            const next = [...list];
            ids.forEach((id) => {
              if (!next.includes(id)) next.push(id);
            });
            return { ...rule, screens: { ...rule.screens, [screen]: next } };
          }),
        })),

      moveRuleImage: (ruleId, screen, from, to) =>
        set((state) => ({
          rules: state.rules.map((rule) => {
            if (rule.id !== ruleId) return rule;
            const list = [...rule.screens[screen]];
            if (from < 0 || to < 0 || from >= list.length || to >= list.length) return rule;
            const [moved] = list.splice(from, 1);
            list.splice(to, 0, moved);
            return { ...rule, screens: { ...rule.screens, [screen]: list } };
          }),
        })),

      rotate: (poolId) => {
        const state = get();
        const ids = poolId
          ? poolWallpaperIds(state, poolId)
          : state.wallpapers.map((wallpaper) => wallpaper.id);
        if (ids.length === 0) return null;

        const cursorKey = poolId || LIBRARY_CURSOR;
        const previous = state.lockWallpaperId ?? state.homeWallpaperId;
        const stored = state.cursors[cursorKey];
        const start = Number.isInteger(stored) ? stored : -1;

        // Walk forward from the cursor and skip whatever is already showing.
        let index = -1;
        for (let step = 1; step <= ids.length; step += 1) {
          const candidate = (start + step) % ids.length;
          if (ids[candidate] !== previous) {
            index = candidate;
            break;
          }
        }
        // A single-image album has nothing else to show: stay on it.
        if (index < 0) index = (start + 1) % ids.length;

        const chosen = ids[index];
        set({
          homeWallpaperId: chosen,
          lockWallpaperId: chosen,
          // Album shuffle applies a normal still image, so it has the same
          // effect as setCurrent: an active parallax rule stops driving the
          // wallpaper instead of being re-bound over the chosen image.
          rules: withoutActiveParallax(state.rules),
          cursors: { ...state.cursors, [cursorKey]: index },
        });
        return chosen;
      },

      createPool: (name) => {
        const pool: Pool = {
          id: makeId('pool'),
          // i18n `pools.new` from src/i18n.js.
          name: String(name ?? '').trim() || '新建专辑',
          kind: 'user',
        };
        set((state) => ({ pools: [...state.pools, pool] }));
        return pool;
      },

      renamePool: (id, name) => {
        const trimmed = String(name ?? '').trim();
        if (!trimmed) return false;
        if (!get().pools.some((pool) => pool.id === id)) return false;
        set((state) => ({
          pools: state.pools.map((pool) => (pool.id === id ? { ...pool, name: trimmed } : pool)),
        }));
        return true;
      },

      deletePool: (id) => {
        const pool = get().pools.find((entry) => entry.id === id);
        if (!pool || pool.kind === 'favorites') return false;
        set((state) => ({
          pools: state.pools.filter((entry) => entry.id !== id),
          poolItems: state.poolItems.filter((item) => item.poolId !== id),
        }));
        return true;
      },

      addRule: (draft) => {
        const state = get();
        // Every rule counts against the free ceiling (the two seeded demo rules
        // included); only a valid activation lifts it.
        if (isFreeTier(state.settings) && state.rules.length >= FREE_RULE_LIMIT) {
          return { ok: false, reason: 'ruleLimit', id: '' };
        }
        const id =
          draft.id && !state.rules.some((rule) => rule.id === draft.id)
            ? draft.id
            : makeId('rule');
        const rule: Rule = { ...draft, id };
        set((current) => ({ rules: [...current.rules, rule] }));
        return { ...rule, ok: true };
      },

      updateRule: (id, patch) => {
        if (!get().rules.some((rule) => rule.id === id)) return false;
        set((state) => ({
          rules: state.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
        }));
        return true;
      },

      deleteRule: (id) => {
        if (!get().rules.some((rule) => rule.id === id)) return false;
        set((state) => {
          const ruleFires = { ...state.ruleFires };
          delete ruleFires[id];
          return {
            rules: state.rules.filter((rule) => rule.id !== id),
            ruleFires,
          };
        });
        return true;
      },

      setRuleOrder: (ruleId, screen, mode) => {
        if (!get().rules.some((rule) => rule.id === ruleId)) return false;
        set((state) => ({
          rules: state.rules.map((rule) => {
            if (rule.id !== ruleId) return rule;
            const order: Rule['order'] = { ...rule.order, [screen]: mode };
            return { ...rule, order };
          }),
        }));
        return true;
      },

      setRuleScreens: (ruleId, screen, ids) => {
        if (!get().rules.some((rule) => rule.id === ruleId)) return false;
        set((state) => ({
          rules: state.rules.map((rule) => {
            if (rule.id !== ruleId) return rule;
            const screens: Rule['screens'] = { ...rule.screens, [screen]: [...ids] };
            return { ...rule, screens };
          }),
        }));
        return true;
      },

      markRuleFired: (ruleId, at, slot) =>
        set((state) => ({
          ruleFires: {
            ...state.ruleFires,
            [ruleId]: { lastFireAt: at, lastSlot: slot },
          },
        })),

      setSettings: (patch) =>
        set((state) => ({ settings: { ...state.settings, ...patch } })),
    }),
    {
      name: 'wallflow-state-v2',
      storage: createJSONStorage(() => AsyncStorage),
      version: STORAGE_VERSION,
      // Upgrades payloads written before `settings` / `cursors` / `ruleFires`
      // existed instead of throwing them away, so imported wallpapers and the
      // fire history survive the shape change. v4 also normalises the licence:
      // `licence` is the source of truth, so a `pro` tier with no activation
      // record (the placeholder activation of the earlier build) drops to free
      // instead of unlocking Pro without a code. v6 removes persisted `unlock`
      // rules, which the seed no longer ships.
      migrate: (persistedState, _version) => {
        const previous = (persistedState ?? {}) as Partial<State>;
        const settings: Settings = {
          ...DEFAULT_SETTINGS,
          ...(previous.settings ?? {}),
        };
        const licence =
          settings.licence && settings.licence.tier === 'pro'
            ? settings.licence
            : null;
        return {
          ...previous,
          rules: Array.isArray(previous.rules)
            ? previous.rules.filter((rule) => rule?.trigger !== 'unlock')
            : previous.rules,
          settings: {
            ...settings,
            language: normalizeLanguagePreference(settings.language),
            licence,
            licenseTier: licence ? 'pro' : 'free',
          },
          cursors: previous.cursors ?? {},
          ruleFires: previous.ruleFires ?? {},
        } as State & Actions;
      },
    }
  )
);

/**
 * `select.stats()` from src/state.js, without the byte total. Rules are
 * counted in full because the RN Rule type has no `system` flag.
 *
 * Call it as `stats()` or `stats(useStore.getState())`; do not pass it
 * straight to `useStore`, since it builds a fresh object on every call.
 */
export function stats(
  source?: Pick<State, 'wallpapers' | 'pools' | 'rules'>
): Stats {
  const state = source ?? useStore.getState();
  return {
    wallpapers: state.wallpapers.length,
    pools: state.pools.length,
    rules: state.rules.length,
  };
}
