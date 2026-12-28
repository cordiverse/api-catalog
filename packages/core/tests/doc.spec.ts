import { describe, expect, it } from 'vitest'
import { createDocsCatalog, DOCS_SCHEMA_VERSION } from '../src/index.ts'
import { catalog, entries } from './utils.ts'

describe('doc', () => {
  it('extracts the summary and block tags as Markdown', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /**
           * Start a task.
           *
           * - \`immediate\`: run now;
           *   continued item.
           *
           * @param name - the task name.
           * @param options.timeout - the timeout in milliseconds,
           *   spanning two lines.
           * @returns a handle that stops the task.
           * @throws an error if the task exists.
           * @remarks
           * ## Details
           *
           * More text.
           * @experimental
           */
          export function start(name: string, options: { timeout?: number } = {}) {
            return () => {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:start'].doc).toEqual({
      summary: 'Start a task.\n\n- `immediate`: run now;\n  continued item.',
      remarks: '## Details\n\nMore text.',
      params: [
        { name: 'name', text: 'the task name.' },
        { name: 'options.timeout', text: 'the timeout in milliseconds,\n  spanning two lines.' },
      ],
      returns: 'a handle that stops the task.',
      tags: [{ name: 'throws', text: 'an error if the task exists.' }],
    })
  })

  it('extracts deprecation messages, examples and dispatch methods', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface Events {
            /**
             * A task started.
             * @dispatch emit
             */
            'task/start'(name: string): void
          }

          /** A runner. */
          export class Runner {
            /**
             * Run the task.
             * @deprecated Use {@link Runner.start} instead.
             * @example
             * \`\`\`ts
             * runner.run({@link Runner})
             *   .then(() => {})
             * \`\`\`
             * @example Second form
             *     runner.run()
             */
            run() {}
            /** Start the task. */
            start() {}
            /** @deprecated */
            stop() {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:Events#"task/start"'].doc).toEqual({ summary: 'A task started.', dispatch: 'emit' })
    expect(result['foo:Runner#run'].doc).toEqual({
      summary: 'Run the task.',
      deprecated: 'Use <api:foo:Runner#start> instead.',
      examples: [
        '```ts\nrunner.run({@link Runner})\n  .then(() => {})\n```',
        'Second form\n    runner.run()',
      ],
    })
    expect(result['foo:Runner#stop'].deprecated).toBe(true)
    expect(result['foo:Runner#stop'].doc).toBeUndefined()
  })

  it('resolves inline links and @see references to entries', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          import { helper } from './helper.ts'

          /** The context. */
          export class Context {
            /** The registry. */
            registry = 1
            /** Static helper. */
            static helper() {}
          }

          export interface Context {
            /** Use a component. */
            use(): void
          }

          export { helper }

          /**
           * See {@link Context#use}, {@link Context.use | the use method}, {@linkcode Context.helper},
           * {@linkplain Context}, {@link helper} and \`{@link Context}\`.
           *
           * Unresolved: {@link Missing}, {@link Context#missing}, {@link Hidden}, {@linkcode Missing | missing}.
           *
           * URLs: {@link https://example.com/a | example} and {@link https://example.com/b}.
           * @see Context.use
           * @see {@link Context.registry} for the registry
           * @see https://example.com/c the spec
           * @see Missing
           */
          export function linked() {}

          /** @internal */
          export function Hidden() {}
        `,
        'helper.ts': `
          /** A helper. */
          export function helper() {}
        `,
      },
    }, { docs: true }))
    expect(result['core:linked'].doc).toEqual({
      summary: [
        'See <api:core:Context#use>, [the use method](api:core:Context#use), <api:core:Context.helper>,',
        '[Context](api:core:Context), <api:core:helper> and `{@link Context}`.',
        '',
        'Unresolved: `Missing`, `Context#missing`, `Hidden`, `missing`.',
        '',
        'URLs: [example](https://example.com/a) and <https://example.com/b>.',
      ].join('\n'),
      see: [
        '<api:core:Context#use>',
        '<api:core:Context#registry> for the registry',
        '<https://example.com/c> the spec',
        '`Missing`',
      ],
    })
  })

  it('resolves links to members of augmented and picked declarations', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          /** A fiber. */
          export class Fiber {
            /** Register an effect, see {@link Fiber.dispose}. */
            effect() {}
            /** Dispose the fiber. */
            dispose() {}
          }

          /** The context. */
          export class Context {}

          export interface Context extends Pick<Fiber, 'effect'> {}
        `,
      },
      timer: {
        'index.ts': `
          import { Context } from 'core'

          declare module 'core' {
            interface Context {
              /** Sleep. Requires {@link Context.effect}. */
              sleep(ms: number): Promise<void>
            }
          }

          /** The timer service. */
          export class Timer {
            /** @see Context.sleep */
            sleep(ms: number) {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['core:Context#effect'].doc).toEqual({
      summary: 'Register an effect, see <api:core:Fiber#dispose>.',
    })
    expect(result['core:Context#sleep'].doc).toEqual({
      summary: 'Sleep. Requires <api:core:Context#effect>.',
    })
    expect(result['timer:Timer#sleep'].doc).toEqual({
      see: ['<api:core:Context#sleep>'],
    })
  })

  it('inherits the documentation of overridden members without documentation', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** A shape. */
          export interface Shape {
            /** The area of the shape. */
            area(): number
          }

          /** A base. */
          export abstract class Base implements Shape {
            /** Start the base. */
            start() {}
            /** Stop the base. */
            static stop() {}
            abstract area(): number
          }

          /** A derived class. */
          export class Derived extends Base {
            override start() {}
            /** @experimental */
            static override stop() {}
            area() { return 0 }
          }

          /** Another derived class. */
          export class Other extends Derived {
            /** Start differently. */
            override start() {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:Derived#start'].doc).toEqual({ summary: 'Start the base.' })
    expect(result['foo:Derived.stop'].doc).toEqual({ summary: 'Stop the base.' })
    expect(result['foo:Derived#area'].doc).toEqual({ summary: 'The area of the shape.' })
    expect(result['foo:Other#start'].doc).toEqual({ summary: 'Start differently.' })
  })

  it('documents each public overload with its own documentation', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /**
           * Parse a value.
           * @param value - the value to parse.
           */
          export function parse(value: string): number
          export function parse(value: number): number
          export function parse(value: any) { return +value }

          /** A fiber. */
          export class Fiber {
            /** Get the value by name. */
            get(name: string): unknown
            /** Get the values by names. @param names - the names. */
            get(names: readonly string[]): unknown[]
            get(names: any) { return names }
            /** Stop. */
            stop() {}
          }

          /** A context. */
          export class Context {}
          export interface Context extends Pick<Fiber, 'get'> {}
        `,
      },
    }, { docs: true }))
    expect(result['foo:parse'].doc).toEqual({ summary: 'Parse a value.', params: [{ name: 'value', text: 'the value to parse.' }] })
    expect(result['foo:parse'].overloads).toEqual([
      { signature: 'function parse(value: string): number', doc: result['foo:parse'].doc },
      { signature: 'function parse(value: number): number' },
    ])
    const get = [
      { signature: 'get(name: string): unknown', doc: { summary: 'Get the value by name.' } },
      { signature: 'get(names: readonly string[]): unknown[]', doc: { summary: 'Get the values by names.', params: [{ name: 'names', text: 'the names.' }] } },
    ]
    expect(result['foo:Fiber#get'].overloads).toEqual(get)
    expect(result['foo:Fiber#get'].signature).toBe(get.map(overload => overload.signature).join('\n'))
    expect(result['foo:Context#get'].overloads).toEqual(get)
    expect(result['foo:Fiber#stop'].overloads).toBeUndefined()
  })

  it('extracts the non-internal members of enums with their documentation', () => {
    const source = `
      /** A state. */
      export const enum State {
        /** Waiting. */
        PENDING,
        ACTIVE = 'active',
        /** @deprecated Use \`ACTIVE\`. */
        RUNNING = 'running',
        /** @internal */
        HIDDEN,
      }

      /** @experimental */
      export enum Mode {
        A,
        /** The second. */
        B,
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:State'].members).toEqual([
      { name: 'PENDING', stability: 'stable', doc: { summary: 'Waiting.' } },
      { name: 'ACTIVE', value: "'active'", stability: 'stable' },
      { name: 'RUNNING', value: "'running'", stability: 'stable', deprecated: true, doc: { deprecated: 'Use `ACTIVE`.' } },
    ])
    expect(result['foo:Mode'].members).toEqual([
      { name: 'A', stability: 'experimental' },
      { name: 'B', stability: 'experimental', doc: { summary: 'The second.' } },
    ])
    expect(entries(catalog({ foo: { 'index.ts': source } }))['foo:State'].members).toBeUndefined()
  })

  it('declares the names of instances by @instance', () => {
    const source = `
      /**
       * A context.
       * @instance ctx
       */
      export class Context {}
      /** @instance options */
      export interface Options {}
      /** A fiber. */
      export class Fiber {}
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Context'].doc).toEqual({ summary: 'A context.', instance: 'ctx' })
    expect(result['foo:Options'].doc).toEqual({ instance: 'options' })
    expect(result['foo:Fiber'].doc).toEqual({ summary: 'A fiber.' })
  })

  it('resolves links to members keyed by the symbols of static properties', () => {
    const source = `
      const symbols = { services: Symbol('services') as typeof Context.services }
      /** A registry. */
      export class Registry {}
      export interface Context {
        /** The registry. */
        [symbols.services]: Registry
      }
      /** @instance ctx */
      export class Context {
        /** The key of the registry ({@linkcode ctx[Context.services]}). */
        static readonly services: unique symbol = symbols.services
        /** Unknown keys are kept as code: {@link ctx[Context.missing]}, {@link app[Context.services]}. */
        static readonly other = 1
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Context.services'].doc?.summary).toBe('The key of the registry ([`ctx[Context.services]`](api:foo:Context#[Context.services])).')
    expect(result['foo:Context.other'].doc?.summary).toBe('Unknown keys are kept as code: `ctx[Context.missing]`, `app[Context.services]`.')
  })

  it('shows the declarations of the types referenced by @expandType', () => {
    const source = `
      /** A fiber. */
      export class Fiber {
        /**
         * The result.
         * @expandType Settled
         * @expandType Fiber.Options
         */
        settled?: Fiber.Settled
        /** @expandType foo:Fiber.Settled */
        last?: Fiber.Settled
      }
      export namespace Fiber {
        /** A result. */
        export type Settled =
          | { ok: true } // succeeded
          | { ok: false }

        export interface Options {
          /** The timeout. */
          timeout?: number
        }
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Fiber#settled'].doc).toEqual({
      summary: 'The result.',
      expands: [
        { id: 'foo:Fiber.Settled', mode: 'code', code: 'type Settled =\n  | { ok: true } // succeeded\n  | { ok: false }' },
        // An interface that is not the type of a parameter is shown as code by default.
        { id: 'foo:Fiber.Options', mode: 'code', code: 'interface Options {\n  /** The timeout. */\n  timeout?: number\n}' },
      ],
    })
    expect(result['foo:Fiber#last'].doc).toEqual({ expands: [{ id: 'foo:Fiber.Settled', mode: 'code', code: 'type Settled =\n  | { ok: true } // succeeded\n  | { ok: false }' }] })
    expect(entries(catalog({ foo: { 'index.ts': source } }))['foo:Fiber#settled'].doc).toBeUndefined()
  })

  it('shows the types expanded by an overload in its documentation', () => {
    const source = `
      export type Effect = () => void
      /** A fiber. */
      export class Fiber {
        /**
         * Register an effect.
         * @expandType Effect
         */
        effect(setup: () => Effect): void
        effect(setup: () => Promise<Effect>): Promise<void>
        effect(setup: any): any {}
      }
      /** The context. */
      export interface Context extends Pick<Fiber, 'effect'> {}
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    const expands = [{ id: 'foo:Effect', mode: 'code', code: 'type Effect = () => void' }]
    for (const id of ['foo:Fiber#effect', 'foo:Context#effect']) {
      expect(result[id].overloads!.map(overload => overload.doc)).toEqual([{ summary: 'Register an effect.', expands }, undefined])
    }
  })

  it('expands interfaces by their own @expand tags and in modes declared by @expandType', () => {
    const source = `
      /** Options. */
      export interface Options {
        /** The label. */
        label?: string
      }
      /**
       * A config.
       * @expand section
       */
      export interface Config {}
      /** @expand */
      export type Delay = number
      /** A fiber. */
      export class Fiber {
        /**
         * Run.
         * @expandType Options
         */
        run(options?: Options): void {}
        /**
         * Start.
         * @expandType Options section
         * @preventExpand Config
         */
        start(config: Config): Options { return {} }
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    // An interface that is the type of a parameter is shown as a list by default.
    expect(result['foo:Fiber#run'].doc?.expands).toEqual([{ id: 'foo:Options', mode: 'list', code: expect.any(String) }])
    expect(result['foo:Fiber#start'].doc?.expands).toEqual([{ id: 'foo:Options', mode: 'section', code: expect.any(String) }])
    expect(result['foo:Fiber#start'].doc?.preventExpands).toEqual(['foo:Config'])
    expect(result['foo:Config'].doc?.expand).toEqual({ id: 'foo:Config', mode: 'section', code: 'interface Config {}' })
    expect(result['foo:Delay'].doc?.expand).toEqual({ id: 'foo:Delay', mode: 'code', code: 'type Delay = number' })
  })

  it('maps the names in signatures to the entries that they refer to', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          /** The context. */
          export class Context {}
        `,
      },
      foo: {
        'index.ts': `
          import { Context } from 'core'

          /** A state. */
          export enum State { A, B }
          /** @internal */
          export interface Hidden {}

          /** A fiber. */
          export class Fiber<T = unknown> {
            /** The context. */
            ctx!: Context
            /** The result. */
            settled?: Fiber.Settled<T>
            /** Run. */
            run(options: Fiber.Options, hidden?: Hidden): Promise<T> { return null! }
            /** A literal. */
            literal!: { Context: 'Context'; state: State.A }
            /** A conditional. */
            conditional!: T extends string ? Context : State
          }
          export namespace Fiber {
            /** A result. */
            export type Settled<T> = { value: T }
            /** Options. */
            export interface Options {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:Fiber#ctx'].references).toEqual({ Context: 'core:Context' })
    expect(result['foo:Fiber#settled'].references).toEqual({ Settled: 'foo:Fiber.Settled' })
    expect(result['foo:Fiber#run'].references).toEqual({ Options: 'foo:Fiber.Options' })
    // Member names and string literals are not references; enum members are.
    expect(result['foo:Fiber#literal'].references).toEqual({ 'State.A': 'foo:State.A', State: 'foo:State' })
    expect(result['foo:Fiber#conditional'].references).toEqual({ Context: 'core:Context', State: 'foo:State' })
    expect(entries(catalog({ foo: { 'index.ts': 'export class A { b!: A }' } }))['foo:A#b'].references).toBeUndefined()
  })

  it('records the defaults of the type parameters of the generic types in signatures', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface Box<T = any, U = unknown> { value: T; extra: U }
          export interface Pair<A, B> { a: A; b: B }
          export class A {
            box!: Box<string, unknown>
            pair!: Pair<any, unknown>
            gen!: AsyncGenerator<number, void, unknown>
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:A#box'].typeDefaults).toEqual({ Box: ['any', 'unknown'] })
    // Types without defaults are not recorded.
    expect(result['foo:A#pair'].typeDefaults).toBeUndefined()
    expect(result['foo:A#gen'].typeDefaults?.AsyncGenerator).toHaveLength(3)
  })

  it('resolves links to the members of non-internal enums', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** A state. */
          export enum State { A, B }
          /** @internal */
          export enum Hidden { C }
          /** See {@link State.A | \`A\`}, {@link State.B} and {@link Hidden.C}. */
          export function run() {}
        `,
      },
    }, { docs: true }))
    expect(result['foo:run'].doc).toEqual({ summary: 'See [`A`](api:foo:State.A), <api:foo:State.B> and `Hidden.C`.' })
  })

  it('records the members that inherited members are expanded from', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** A timer. */
          export class Timer {
            /**
             * Wait.
             * @expandType Delay
             */
            sleep(ms: Delay) {}
          }
          export type Delay = number
          /** A base. */
          export interface Base {
            /** The id. */
            id: number
          }
          /** The context. */
          export interface Context extends Pick<Timer, 'sleep'>, Base {}
        `,
      },
    }, { docs: true }))
    expect(result['foo:Context#sleep'].origin).toBe('foo:Timer#sleep')
    // An inherited member shows the types that its origin expands.
    expect(result['foo:Context#sleep'].doc).toEqual({ summary: 'Wait.', expands: [{ id: 'foo:Delay', mode: 'code', code: 'type Delay = number' }] })
    expect(result['foo:Context#id'].origin).toBe('foo:Base#id')
    expect(result['foo:Timer#sleep'].origin).toBeUndefined()
  })

  it('declares the names under which entries are shown by @rename', () => {
    const source = `
      /** The context. */
      export interface Context {
        /**
         * The timer.
         * @rename std.timer
         */
        'std:timer': number
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Context#"std:timer"'].doc).toEqual({ summary: 'The timer.', rename: 'std.timer' })
  })

  it('marks members declared in module augmentations', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          export * from './context.ts'
          export * from './fiber.ts'
        `,
        'context.ts': `
          /** A base. */
          export interface Base {
            /** The id. */
            id: number
          }

          export interface Context extends Base {
            /** The name. */
            name: string
          }

          /** The context. */
          export class Context {
            /** Use a plugin. */
            use() {}
          }
        `,
        'fiber.ts': `
          import { Base } from './context.ts'

          declare module './context.ts' {
            interface Context extends Pick<Fiber, 'effect'> {
              /** The fiber. */
              fiber: Fiber
            }
          }

          /** A fiber. */
          export class Fiber {
            /** Register an effect. */
            effect() {}
          }
        `,
      },
      timer: {
        'index.ts': `
          import 'core'

          declare module 'core' {
            interface Context {
              /** Sleep. */
              sleep(ms: number): Promise<void>
            }
          }
        `,
      },
    }, { docs: true }))
    const augmented = Object.values(result).filter(entry => entry.augmented).map(entry => entry.id).sort()
    expect(augmented).toEqual(['core:Context#effect', 'core:Context#fiber', 'core:Context#sleep'])
    expect(entries(catalog({ foo: { 'index.ts': 'export interface A {}\ndeclare module \'./index.ts\' { interface A { x: 1 } }' } }))['foo:A#x'].augmented).toBeUndefined()
  })

  it('marks entries and enum members tagged @hidden', () => {
    const source = `
      /** A fiber. */
      export class Fiber {
        /**
         * The id.
         * @experimental
         * @hidden
         */
        id = 0
        constructor(
          /** @hidden */
          public runtime: unknown,
        ) {}
        /** Stop. */
        stop() {}
      }

      /** A state. */
      export enum State {
        A,
        /** @hidden */
        B,
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Fiber#id'].hidden).toBe(true)
    expect(result['foo:Fiber#id'].doc).toEqual({ summary: 'The id.' })
    expect(result['foo:Fiber#runtime'].hidden).toBe(true)
    expect(result['foo:Fiber#stop'].hidden).toBeUndefined()
    expect(result['foo:State'].members).toEqual([
      { name: 'A', stability: 'stable' },
      { name: 'B', stability: 'stable', hidden: true },
    ])
    expect(entries(catalog({ foo: { 'index.ts': source } }))['foo:Fiber#id'].hidden).toBeUndefined()
  })

  it('records the trailing parameters tagged @hidden in their own JSDoc', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export class A {
            /** Use it. */
            use(component: string): void
            use(
              component: string,
              config: any,
              /**
               * Options.
               * @experimental
               * @hidden
               */
              options: object | undefined,
            ): void
            use() {}
            /** Run it. */
            run(task: string, /** @hidden */ options?: object) {}
          }
        `,
      },
    }, { docs: true }))
    expect(result['foo:A#use'].overloads?.map(overload => overload.hiddenParams)).toEqual([undefined, ['options']])
    expect(result['foo:A#run'].hiddenParams).toEqual(['options'])
  })

  it('marks overloads tagged @hidden, and hides an entry whose overloads are all tagged', () => {
    const source = `
      /** A fiber. */
      export class Fiber {
        /**
         * Register an effect.
         * @hidden
         */
        effect(setup: () => void): void
        effect(setup: () => Promise<void>): Promise<void>
        effect(setup: any): any {}
        /** @hidden */
        run(a: string): void
        /** @hidden */
        run(a: number): void
        run(a: any) {}
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Fiber#effect'].hidden).toBeUndefined()
    expect(result['foo:Fiber#effect'].overloads).toEqual([
      { signature: 'effect(setup: () => void): void', doc: { summary: 'Register an effect.' }, hidden: true },
      { signature: 'effect(setup: () => Promise<void>): Promise<void>' },
    ])
    expect(result['foo:Fiber#run'].hidden).toBe(true)
    expect(result['foo:Fiber#run'].overloads!.some(overload => overload.hidden)).toBe(false)
  })

  it('marks overloads tagged @deprecated, and deprecates an entry whose overloads are all tagged', () => {
    const source = `
      /** A fiber. */
      export class Fiber {
        /**
         * Register an effect.
         * @deprecated Use the other form.
         */
        effect(setup: () => void): void
        effect(setup: () => Promise<void>): Promise<void>
        effect(setup: any): any {}
        /** @deprecated */
        run(a: string): void
        /** @deprecated */
        run(a: number): void
        run(a: any) {}
      }
    `
    const result = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(result['foo:Fiber#effect'].deprecated).toBeUndefined()
    expect(result['foo:Fiber#effect'].deprecatedOverloads).toEqual(['effect(setup: () => void): void'])
    expect(result['foo:Fiber#effect'].doc).toEqual({ summary: 'Register an effect.' })
    expect(result['foo:Fiber#effect'].overloads).toEqual([
      { signature: 'effect(setup: () => void): void', doc: { summary: 'Register an effect.', deprecated: 'Use the other form.' }, deprecated: true },
      { signature: 'effect(setup: () => Promise<void>): Promise<void>' },
    ])
    expect(result['foo:Fiber#run'].deprecated).toBe(true)
    expect(result['foo:Fiber#run'].deprecatedOverloads).toBeUndefined()
    expect(result['foo:Fiber#run'].overloads!.some(overload => overload.deprecated)).toBe(false)
    // The deprecated overloads are recorded without documentation, for the comparison of catalogs.
    expect(entries(catalog({ foo: { 'index.ts': source } }))['foo:Fiber#effect'].deprecatedOverloads).toEqual(['effect(setup: () => void): void'])
  })

  it('marks events and lists the event maps of the EventEmitter types that a declaration extends', () => {
    const result = entries(catalog({
      cordis: {
        'index.ts': `
          /** An event emitter. */
          export class EventEmitter<E> {
            /** Listen. */
            on<K extends keyof E>(name: K, listener: E[K]): void {}
          }
          /** A fiber. */
          export class Fiber {}
          export interface Fiber extends Pick<EventEmitter<Fiber.Events>, 'on'> {}
          export namespace Fiber {
            export interface Events {
              /**
               * Updated.
               * @dispatch emit
               */
              update(): void
            }
          }
        `,
      },
    }, { docs: true }))
    expect(result['cordis:Fiber'].doc?.events).toEqual(['cordis:Fiber.Events'])
    expect(result['cordis:Fiber.Events#update']).toMatchObject({ event: true, doc: { summary: 'Updated.', dispatch: 'emit' } })
    expect(result['cordis:Fiber#on'].event).toBeUndefined()
  })

  it('omits documentation unless requested', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** Parse a value. */
          export function parse(value: string): number
          /** Parse a number. */
          export function parse(value: number): number
          export function parse(value: any) { return +value }
        `,
      },
    }))
    expect(result['foo:parse'].doc).toBeUndefined()
    expect(result['foo:parse'].overloads).toBeUndefined()
  })

  it('extracts source declaration code for non-internal type aliases with docs: true', () => {
    const source = `
      /** A component. */
      export type Component<
        A = any,
        B = A,
      > =
        | Component.Fn<A, B>
        | Component.Obj<A, B>

      export namespace Component {
        export interface Fn<A, B> { (a: A): B }
        export interface Obj<A, B> { apply(a: A): B }
        export type Pair<
          X = string,
          Y = number,
        > = [X, Y]
      }

      /** @internal */
      export type InternalAlias = string
    `
    const withDocs = entries(catalog({ foo: { 'index.ts': source } }, { docs: true }))
    expect(withDocs['foo:Component'].code).toBe([
      'type Component<',
      '  A = any,',
      '  B = A,',
      '> =',
      '  | Component.Fn<A, B>',
      '  | Component.Obj<A, B>',
    ].join('\n'))
    expect(withDocs['foo:Component.Pair'].code).toBe([
      'type Pair<',
      '  X = string,',
      '  Y = number,',
      '> = [X, Y]',
    ].join('\n'))
    expect(withDocs['foo:Component.Fn'].code).toBeUndefined()
    expect(withDocs['foo:InternalAlias'].code).toBeUndefined()

    const withoutDocs = entries(catalog({ foo: { 'index.ts': source } }))
    expect(withoutDocs['foo:Component'].code).toBeUndefined()

    const docs = createDocsCatalog(Object.values(withDocs), '0123456789abcdef')
    expect(docs.entries['foo:Component'].code).toBe(withDocs['foo:Component'].code)
  })
})

describe('createDocsCatalog', () => {
  it('keeps non-internal entries of all packages keyed by identifier', () => {
    const { entries } = catalog({
      foo: {
        'index.ts': `
          /** A. */
          export class A {
            /** Foo. @param x - the value. */
            foo(x: number) {}
            /** @internal */
            bar() {}
          }
        `,
      },
      bar: {
        'index.ts': `
          /** B. */
          export class B {}
        `,
      },
    }, { docs: true, manifests: { bar: { private: true } } })
    const docs = createDocsCatalog(entries, '0123456789abcdef')
    expect(docs.schema_version).toBe(DOCS_SCHEMA_VERSION)
    expect(docs.source_commit).toBe('0123456789abcdef')
    expect(Object.keys(docs.entries)).toEqual(['bar:B', 'foo:A', 'foo:A#foo'])
    expect(docs.entries['foo:A#foo']).toEqual({
      id: 'foo:A#foo',
      module: 'foo',
      path: 'A#foo',
      name: 'foo',
      kind: 'method',
      file: 'packages/foo/src/index.ts',
      line: 5,
      endLine: 5,
      stability: 'stable',
      signature: 'foo(x: number): void',
      doc: { summary: 'Foo.', params: [{ name: 'x', text: 'the value.' }] },
    })
  })
})
