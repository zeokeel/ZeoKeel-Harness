/**
 * Fake permission-preset service for the cron tool specs: the upstream
 * `PermissionPresetService` slice `cron_create` reads (roster, the caller
 * session's current preset, and each preset's knob bundle).
 */
import type { CronPermissionPresets } from '../../src/host-executor.ts'

export type PresetBundle = { readonly sandbox: string, readonly approval: string }

/** Same knob table as the upstream default plus a read-only entry. */
export const DEFAULT_BUNDLES: Readonly<Record<string, PresetBundle>> = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
}

/**
 * @param names - the roster.
 * @param current - the caller session's preset (defaults to the first name).
 * @param bundles - knob bundles; omitted ⇒ no `resolve` (identity-only service shape).
 */
export function fakePresets(
  names: readonly string[],
  current: string | (() => string) = names[0] ?? 'custom',
  bundles?: Readonly<Record<string, PresetBundle>>,
): CronPermissionPresets {
  return {
    names,
    set: () => {},
    current: () => (typeof current === 'function' ? current() : current),
    ...(bundles === undefined ? {} : {
      resolve: (name: string) => {
        const bundle = bundles[name]
        if (bundle === undefined) throw new Error(`unknown preset ${name}`)
        return bundle
      },
    }),
  }
}

/** Tool execution context carrying a caller agent session. */
export const CALLER_EXEC = { agent: { session: { id: 'caller-session' } } } as never
