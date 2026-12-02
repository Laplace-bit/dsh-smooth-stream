/**
 * In-memory stand-in for the pre-0.1.7 settings registry.
 *
 * 0.2.x removed `SettingsProvider` and the registry seam it backed, but the
 * plugin still carries a legacy branch for 0.1.x kernels. This double keeps
 * that branch covered with the same register/get/update/describe surface the
 * retired provider exposed, without depending on a package that no longer
 * ships it.
 */

import { Service, type Context } from '@deepseek-ai/cordis'

/** Branded namespace accepted by the legacy seam (the brand is structural). */
export type SettingsNamespace = string & { readonly __settingsNamespace?: unique symbol }

/** One settings section: the schema callable that validates a whole value. */
export interface SchemaLike {
  (value: unknown): Record<string, unknown>
}

/** One registered namespace scope, as the legacy seam returned it. */
export interface LegacyScope {
  get(): Record<string, unknown>
  update(patch: Record<string, unknown>): Promise<void>
}

/** Mutable settings registry used by the Host-half specs. */
export class LegacySettings extends Service {
  /** Whether the profile accepts writes; specs flip this to cover refusals. */
  readonly writable = true

  private readonly values = new Map<string, Record<string, unknown>>()
  private readonly schemas = new Map<string, SchemaLike>()

  /**
   * @param ctx - Cordis context the service registers on.
   */
  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  /**
   * Register one namespace and seed it with the schema defaults.
   * @param ns - Namespace key the Host half addresses.
   * @param schema - Section schema, invoked with `{}` for its defaults.
   * @param options - Composition base merged above the defaults.
   * @returns the scope the legacy plugin branch reads and writes through.
   */
  register(ns: string, schema: SchemaLike, options: { base?: Record<string, unknown> } = {}): LegacyScope {
    this.schemas.set(ns, schema)
    if (!this.values.has(ns)) this.values.set(ns, { ...schema({}), ...options.base })
    // The retired provider tied a namespace to the registering fiber, so the
    // specs still assert that disposing the plugin removes it.
    this.ctx.effect(() => () => {
      this.values.delete(ns)
      this.schemas.delete(ns)
    }, `legacy-settings: namespace ${ns}`)
    return {
      get: () => this.get(ns),
      update: async (patch: Record<string, unknown>) => { await this.update(ns, patch) },
    }
  }

  /**
   * Read one namespace's current value.
   * @param ns - Namespace key.
   * @returns the stored section, or an empty record when unregistered.
   */
  get(ns: string): Record<string, unknown> {
    return this.values.get(ns) ?? {}
  }

  /**
   * Merge a patch into one namespace after schema validation.
   * @param ns - Namespace key.
   * @param patch - Partial section to merge.
   */
  async update(ns: string, patch: Record<string, unknown>): Promise<void> {
    const schema = this.schemas.get(ns)
    const merged = { ...this.get(ns), ...patch }
    this.values.set(ns, schema === undefined ? merged : schema(merged))
  }

  /**
   * List the registered namespaces in the shape the legacy seam reported.
   * @returns one row per registered namespace.
   */
  describe(): Array<{ ns: string; revision: number; value: Record<string, unknown> }> {
    return [...this.values].map(([ns, value]) => ({ ns, revision: 0, value }))
  }
}
