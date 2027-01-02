import { describe, expect, it } from 'vitest'
import { catalog, entries } from './utils.ts'

describe('extract', () => {
  it('determines stability from tags and containers', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** A. */
          export class A {
            /** Stable. */
            stable() {}
            /** Experimental. @experimental */
            experimental() {}
            /** Deprecated. @deprecated Use \`stable()\`. */
            deprecated() {}
            /** Internal. @internal */
            internal() {}
            /** Underscored. */
            _underscored() {}
          }

          /** B. @experimental */
          export class B {
            /** Inherited. */
            inherited() {}
            /** Own. @deprecated */
            own() {}
          }

          /**
           * C.
           * @experimental
           * @deprecated Use \`A\`.
           */
          export class C {
            /** Inherited. */
            inherited() {}
            /** Own. @internal */
            internal() {}
          }
        `,
      },
    }))
    expect(result['foo:A#stable'].stability).toBe('stable')
    expect(result['foo:A#experimental'].stability).toBe('experimental')
    expect(result['foo:A#internal'].stability).toBe('internal')
    expect(result['foo:A#_underscored'].stability).toBe('stable')
    expect(result['foo:B#inherited'].stability).toBe('experimental')
    // Deprecation is independent of stability and is inherited from containers.
    const status = (id: string) => [result[id].stability, !!result[id].deprecated]
    expect(status('foo:A#stable')).toEqual(['stable', false])
    expect(status('foo:A#deprecated')).toEqual(['stable', true])
    expect(status('foo:B#own')).toEqual(['experimental', true])
    expect(status('foo:C')).toEqual(['experimental', true])
    expect(status('foo:C#inherited')).toEqual(['experimental', true])
    expect(status('foo:C#internal')).toEqual(['internal', true])
  })

  it('prints the unique symbols that declarations declare themselves as unique symbol', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export const key: unique symbol = Symbol('key')
          export class A {
            static readonly key: unique symbol = Symbol('key')
            static readonly alias: typeof A.key = A.key
          }
        `,
      },
    }))
    expect(result['foo:key'].signature).toBe('const key: unique symbol')
    expect(result['foo:A.key'].signature).toBe('readonly key: unique symbol')
    // A reference to the symbol of another declaration keeps its type.
    expect(result['foo:A.alias'].signature).toBe('readonly alias: typeof key')
  })

  it('sorts the constituents of unions by their text, followed by null and undefined', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface B {}
          export interface A {}
          export const value: { x: string | B | A } = { x: '' }
          export interface Config {
            item?: undefined | string | null | B | A
          }
          export class C {
            item: Promise<B | A> | 'b' | 'a' = 'a'
            method(x: number | string): B | A | void {}
          }
        `,
      },
    }))
    expect(result['foo:value'].signature).toBe('const value: {\n  x: A | B | string;\n}')
    expect(result['foo:Config#item'].signature).toBe('item?: A | B | string | null | undefined')
    expect(result['foo:C#item'].signature).toBe('item: "a" | "b" | Promise<A | B>')
    expect(result['foo:C#method'].signature).toBe('method(x: number | string): A | B | void')
  })

  it('omits the trailing type arguments equal to the defaults of their type parameters', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface Options<K extends string = string> { key: K }
          export type Box<T = any, U = T, O extends Options = Options> = { value: T; extra: U; options: O }
          export interface Pair<A, B> { a: A; b: B }
          export class A {
            omitted!: Box
            explicit!: Box<any, any, Options<string>>
            dependent!: Box<string, string>
            partial!: Box<string, number>
            // An argument before one that differs from its default is kept.
            inner!: Box<any, any, Options<'a'>>
            nested!: Promise<Box<Box>[]>
            pair!: Pair<any, unknown>
            method(a: Box, b?: Box<string>): Box { return null! }
          }
          export const value = { box: null! as Box }
        `,
      },
    }))
    expect(result['foo:A#omitted'].signature).toBe('omitted: Box')
    expect(result['foo:A#explicit'].signature).toBe('explicit: Box')
    expect(result['foo:A#dependent'].signature).toBe('dependent: Box<string>')
    expect(result['foo:A#partial'].signature).toBe('partial: Box<string, number>')
    expect(result['foo:A#inner'].signature).toBe('inner: Box<any, any, Options<"a">>')
    expect(result['foo:A#nested'].signature).toBe('nested: Promise<Box<Box>[]>')
    expect(result['foo:A#pair'].signature).toBe('pair: Pair<any, unknown>')
    expect(result['foo:A#method'].signature).toBe('method(a: Box, b?: Box<string> | undefined): Box')
    expect(result['foo:value'].signature).toBe('const value: {\n  box: Box;\n}')
  })

  it('keeps type arguments that only share the name of the default', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface Config { foo: string }
          export interface Box<T = Config> { value: T }
        `,
      },
      bar: {
        'index.ts': `
          import { Box, Config as FooConfig } from 'foo'
          export interface Config { bar: string }
          export class A {
            own!: Box<Config>
            foo!: Box<FooConfig>
          }
        `,
      },
    }))
    expect(result['bar:A#own'].signature).toBe('own: Box<Config>')
    expect(result['bar:A#foo'].signature).toBe('foo: Box')
  })

  it('omits default type arguments of merged and self-referencing types', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export function Inject<K>(key: K) {}
          export type Inject<A = string, B = A> = { a: A; b: B }
          export interface Tree<T = Tree<any>> { child: T }
          export class A {
            inject!: Inject
            tree!: Tree
            any!: Tree<any>
          }
        `,
      },
    }))
    expect(result['foo:A#inject'].signature).toBe('inject: Inject')
    expect(result['foo:A#tree'].signature).toBe('tree: Tree')
    expect(result['foo:A#any'].signature).toBe('any: Tree<any>')
  })

  it('includes protected members and excludes private members', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export class A {
            constructor(protected ctx: string, private secret: string) {}
            protected foo() {}
            private bar() {}
            #baz() {}
          }
          class Hidden {}
        `,
      },
    }))
    expect(result['foo:A#ctx'].signature).toBe('protected ctx: string')
    expect(result['foo:A#foo'].signature).toBe('protected foo(): void')
    expect(Object.keys(result)).not.toContain('foo:A#secret')
    expect(Object.keys(result)).not.toContain('foo:A#bar')
    expect(Object.keys(result).filter(id => id.includes('baz') || id.includes('Hidden'))).toEqual([])
  })

  it('merges module augmentations into the augmented declaration', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          export class Context {}
        `,
      },
      timer: {
        'index.ts': `
          import { Context } from 'core'

          declare module 'core' {
            interface Context {
              /** The timer. */
              timer: number
            }
          }
        `,
      },
    }))
    expect(result['core:Context#timer']).toMatchObject({
      file: 'packages/timer/src/index.ts',
      line: 7,
      signature: 'timer: number',
    })
  })

  it('attributes an inherited member to the package of the interface that inherits it', () => {
    const result = entries(catalog({
      core: {
        'index.ts': `
          export class Context {}
          export class Emitter {
            /** Register a listener. */
            on(name: string): void {}
          }
        `,
      },
      http: {
        'index.ts': `
          import { Emitter } from 'core'

          declare module 'core' {
            interface Context extends Pick<Emitter, 'on'> {}
          }

          export interface Http extends Pick<Emitter, 'on'> {}
          export class Http {}
        `,
      },
    }))
    expect(result['http:Http#on']).toMatchObject({ file: 'packages/core/src/index.ts', inherited: true })
    expect(result['http:Http#on'].package).toBeUndefined()
    expect(result['core:Context#on']).toMatchObject({ package: 'http', inherited: true })
  })

  it('locates the lines of a declaration with the overloads and the implementation that follow it', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': [
          '/** A. */',
          'export class A {',
          '  /** One. */',
          '  run(x: number): void',
          '  run(x: string): void',
          '  run(x: any) {',
          '    return x',
          '  }',
          '  stop() {}',
          '}',
          '',
          'export function f(x: number): void',
          'export function f(x: string): void',
          'export function f(x: any) {}',
          'export const g = 1',
        ].join('\n'),
      },
    }))
    const lines = (id: string) => [result[id].line, result[id].endLine]
    expect(lines('foo:A')).toEqual([2, 10])
    expect(lines('foo:A#run')).toEqual([4, 8])
    expect(lines('foo:A#stop')).toEqual([9, 9])
    expect(lines('foo:f')).toEqual([12, 14])
    expect(lines('foo:g')).toEqual([15, 15])
  })

  it('catalogs a re-exported declaration once under its own package and tracks default alias', () => {
    const result = entries(catalog({
      core: { 'index.ts': 'export class Context {}' },
      loader: { 'index.ts': `export * from 'core'\nexport { Context as default } from 'core'` },
    }))
    expect(Object.keys(result).sort()).toEqual(['core:Context', 'loader:default'])
    expect(result['loader:default'].signature).toBe('export default Context')
  })

  it('catalogs an augmented declaration once with its augmentations', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          interface Foo {}
          class Foo {}
          namespace Foo {}
          export { Foo }
          export default Foo
        `,
      },
      bar: {
        'index.ts': `
          import 'foo'

          declare module 'foo' {
            interface Foo {
              bar(): void
            }
          }
        `,
      },
    }))
    expect(Object.keys(result).sort()).toEqual(['foo:Foo', 'foo:Foo#bar', 'foo:default'])
    expect(result['foo:default'].signature).toBe('export default Foo')
  })

  it('describes overloads without the implementation', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          /** Foo. @experimental */
          export function foo(x: string): string
          export function foo(x: number): number
          /** The implementation. @deprecated */
          export function foo(x: any) { return x }
        `,
      },
    }))
    expect(result['foo:foo'].signature).toBe('function foo(x: string): string\nfunction foo(x: number): number')
    expect(result['foo:foo'].line).toBe(3)
    expect(result['foo:foo'].stability).toBe('experimental')
  })

  it('expands members inherited from Pick, Record and local interfaces', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export type Level = 'info' | 'warn'
          export interface Base<T> {
            /** The value. */
            value: T
            /**
             * Experimental helper.
             * @experimental
             */
            helper(): T
          }
          export class Service {
            /** Get item. */
            get(name: string): number { return 0 }
            /**
             * Set item.
             * @experimental
             */
            set(name: string, value: number): void {}
            private secret() {}
          }
          export interface Target extends Pick<Service, 'get' | 'set'>, Base<string>, Record<Level, (msg: string) => void>, PromiseLike<void> {
            /** Own property. */
            own: boolean
          }
        `,
      },
    }))
    expect(result['foo:Target#get']).toMatchObject({
      kind: 'method',
      stability: 'stable',
      inherited: true,
      signature: 'get(name: string): number',
    })
    expect(result['foo:Target#set']).toMatchObject({
      kind: 'method',
      stability: 'experimental',
      inherited: true,
      signature: 'set(name: string, value: number): void',
    })
    expect(result['foo:Target#value']).toMatchObject({
      kind: 'property',
      inherited: true,
      signature: 'value: string',
    })
    expect(result['foo:Target#helper']).toMatchObject({
      kind: 'method',
      stability: 'experimental',
      inherited: true,
      signature: 'helper(): string',
    })
    expect(result['foo:Target#info']).toMatchObject({
      kind: 'property',
      inherited: true,
      signature: 'info: (msg: string) => void',
    })
    expect(result['foo:Target#warn']).toMatchObject({
      kind: 'property',
      inherited: true,
      signature: 'warn: (msg: string) => void',
    })
    // External lib interfaces like PromiseLike are not expanded, and private members are excluded.
    expect(result['foo:Target#then']).toBeUndefined()
    expect(result['foo:Target#secret']).toBeUndefined()
    // Expanded base types are represented by the inherited members, not by the signature.
    expect(result['foo:Target'].signature).toBe('interface Target extends PromiseLike<void>')
  })

  it('omits the headers of merged interfaces whose base types are all expanded', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export class Service {
            /** Get item. */
            get(name: string): number { return 0 }
          }
          /** A. */
          export class A<T = unknown> {}
          export interface A<T = unknown> extends Pick<Service, 'get'> {}
        `,
      },
    }))
    expect(result['foo:A'].signature).toBe('class A<T = unknown>')
    expect(result['foo:A#get']).toMatchObject({ inherited: true, signature: 'get(name: string): number' })
  })

  it('extracts export default expression assignments and default-only named declarations', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export interface Opts { enabled: boolean }
          /** Default component. */
          export default { name: 'demo', apply(opts: Opts) {} }
        `,
      },
      bar: {
        'index.ts': `
          namespace Env {
            export interface Config { populate?: boolean }
          }
          /** Env component. */
          const Env = { name: 'env' as const }
          export default Env
        `,
      },
    }))
    expect(result['foo:default']).toMatchObject({
      kind: 'variable',
      signature: [
        'declare const _default: {',
        '  name: string;',
        '  apply(opts: Opts): void;',
        '}',
        'export default _default',
      ].join('\n'),
      jsdoc: { required: true, documented: true },
    })
    expect(result['bar:Env']).toMatchObject({
      kind: 'variable',
      defaultOnly: true,
      jsdoc: { required: true, documented: true },
    })
    expect(result['bar:Env.Config']).toMatchObject({ kind: 'interface' })
    expect(result['bar:default']).toMatchObject({
      kind: 'variable',
      signature: 'export default Env',
      defaultOnly: true,
    })
  })

  it('excludes private static members on a class merged with a namespace', () => {
    const result = entries(catalog({
      foo: {
        'index.ts': `
          export namespace Client {
            export interface Config { timeout?: number }
          }
          /** Client. */
          export class Client {
            private static _secret: string
            /** Public static. */
            static version = 1
          }
        `,
      },
    }))
    expect(result['foo:Client._secret']).toBeUndefined()
    expect(result['foo:Client.version']).toMatchObject({ kind: 'property', signature: 'version: number' })
    expect(result['foo:Client.Config']).toMatchObject({ kind: 'interface' })
  })

  it('recognizes statement-level @internal on named and wildcard re-exports', () => {
    const result = entries(catalog({
      foo: {
        'a.ts': `
          export function namedInternal(): void {}
          export interface HiddenType { x: number }
        `,
        'b.ts': `
          export function starInternal(): void {}
          export const starConst = 1
        `,
        'index.ts': `
          import type { HiddenType } from './a.ts'
          /** @internal */
          export { namedInternal, type HiddenType } from './a.ts'
          /** @internal */
          export * from './b.ts'
          /** Public API referencing a type only re-exported as internal. */
          export function pub(arg: HiddenType): void {}
        `,
      },
    }))
    expect(result['foo:namedInternal']).toMatchObject({ stability: 'internal' })
    expect(result['foo:HiddenType']).toMatchObject({ stability: 'internal' })
    expect(result['foo:starInternal']).toMatchObject({ stability: 'internal' })
    expect(result['foo:starConst']).toMatchObject({ stability: 'internal' })
    expect(result['foo:pub']).toMatchObject({
      stability: 'stable',
      forgottenExports: ['HiddenType'],
    })
  })
})
