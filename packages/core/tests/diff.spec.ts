import { describe, expect, it } from 'vitest'
import { check, diff } from '../src/index.ts'
import { catalog } from './utils.ts'

function compare(base: string, head: string) {
  return diff(catalog({ foo: { 'index.ts': base } }), catalog({ foo: { 'index.ts': head } }))
}

describe('diff', () => {
  it('ignores changes of implementations, comments and locations', () => {
    const result = compare(`
      export class A {
        foo(x: number): number { return x }
        bar = 1
      }
    `, `
      // A comment.

      export class A {
        /** Foo. */
        foo(x: number): number { return x * 2 }

        bar = 2
      }
    `)
    expect(result).toEqual({ added: [], removed: [], modified: [] })
  })

  it('compares the members of a namespace merged into a declaration rather than the declaration', () => {
    const result = compare('export class A {}\n', 'export class A {}\nexport namespace A {\n  export type B = string\n}\n')
    expect(result.modified).toEqual([])
    expect(result.added.map(entry => entry.id)).toEqual(['foo:A.B'])
  })

  it('detects changes of signatures, including inferred types', () => {
    const result = compare(`
      export class A {
        foo(x: number) { return x }
        bar?: string
      }
    `, `
      export class A {
        foo(x: number) { return String(x) }
        readonly bar?: string
      }
    `)
    expect(result.modified.map(({ head, changes }) => [head.id, changes])).toEqual([
      ['foo:A#bar', ['signature']],
      ['foo:A#foo', ['signature']],
    ])
  })

  it('detects added, removed and stability-changed entries', () => {
    const result = compare(`
      export class A {
        foo() {}
        bar() {}
      }
    `, `
      export class A {
        /** Foo. @deprecated */
        foo() {}
        baz() {}
      }
    `)
    expect(result.added.map(entry => entry.id)).toEqual(['foo:A#baz'])
    expect(result.removed.map(entry => entry.id)).toEqual(['foo:A#bar'])
    expect(result.modified.map(({ head, changes }) => [head.id, changes])).toEqual([['foo:A#foo', ['stability']]])
  })

  it('detects the deprecation of an entry whose stability is unchanged', () => {
    const result = compare(`
      /** @experimental */
      export function foo() {}
    `, `
      /**
       * @experimental
       * @deprecated
       */
      export function foo() {}
    `)
    expect(result.modified.map(({ base, head, changes }) => [base.stability, head.stability, head.deprecated, changes])).toEqual([
      ['experimental', 'experimental', true, ['stability']],
    ])
  })

  it('detects the deprecation of an overload', () => {
    const result = compare(`
      export function foo(x: string): void
      export function foo(x: number): void
      export function foo(x: any) {}
    `, `
      /** @deprecated */
      export function foo(x: string): void
      export function foo(x: number): void
      export function foo(x: any) {}
    `)
    expect(result.modified.map(({ head, changes }) => [head.deprecated, head.deprecatedOverloads, changes])).toEqual([
      [undefined, ['function foo(x: string): void'], ['stability']],
    ])
  })

  it('omits changes that involve only internal entries', () => {
    const result = compare(`
      export class A {
        /** @internal */
        foo(x: number) {}
        /** @internal */
        bar() {}
      }
    `, `
      export class A {
        /** @internal */
        foo(x: string) {}
        /** @internal */
        baz() {}
      }
    `)
    expect(result).toEqual({ added: [], removed: [], modified: [] })
  })
})

describe('check', () => {
  it('requires @internal on classes, functions, methods and properties named with an underscore', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** A. */
          export class _A {}
          /** f. */
          export function _f() {}
          /** v. */
          export const _v = 1
          export type _T = string
          export interface I {
            _method(): void
            _property: number
          }
          /** B. */
          export class B {
            constructor(
              /** param. */
              public _param: number,
            ) {}
            /** @internal */
            _internal() {}
            private _private() {}
            /**
             * Exp.
             * @experimental
             */
            _experimental() {}
            /**
             * Legacy.
             * @deprecated Use public() instead.
             */
            _deprecated() {}
            /** Public. */
            public() {}
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:B#_param', 'exposed-underscore'],
      ['foo:I#_method', 'exposed-underscore'],
      ['foo:I#_property', 'exposed-underscore'],
      ['foo:_A', 'exposed-underscore'],
      ['foo:_f', 'exposed-underscore'],
    ])
  })

  it('requires an underscore prefix on @internal members of non-internal classes', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          export interface I {
            /** @internal */
            _okInterface(): void
            /** @internal */
            okInterfacePlain(): void
          }
          /**
           * Internal class.
           * @internal
           */
          export class InternalClass {
            _okInternalClass(): void {}
            okInternalClassPlain(): void {}
          }
          /** Public class. */
          export class PublicClass {
            constructor(
              /** @internal */
              public _okParam: number,
              /** @internal */
              public badParam: number,
            ) {}
            private _okPrivate = 1
            private okPrivatePlain = 1
            /** @internal */
            _okMethod(): void {}
            /** @internal */
            static _okStatic = 1
            /** @internal */
            static [Symbol.for('ok')] = 1
            /** @internal */
            badMethod(): void {}
            /** @internal */
            static badStatic = 1
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:PublicClass#badMethod', 'exposed-underscore'],
      ['foo:PublicClass#badParam', 'exposed-underscore'],
      ['foo:PublicClass.badStatic', 'exposed-underscore'],
    ])
  })

  it('accepts @internal inherited from a container for underscore-prefixed members', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /**
           * Internal class.
           * @internal
           */
          export class InternalClass {
            _inherited() {}
            /** @internal */
            _explicit() {}
          }
          /**
           * Experimental class.
           * @experimental
           */
          export class ExperimentalClass {
            /** Undecorated underscore method. */
            _notInternal() {}
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'exposed-underscore').map(issue => [issue.id, issue.rule])).toEqual([
      ['foo:ExperimentalClass#_notInternal', 'exposed-underscore'],
    ])
  })

  it('reports only new violations with a base', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** A. */
          export class A {
            /** Existing. */
            _existing() {}
            private _exposed() {}
          }
          export interface B {
            /** @internal */
            _untagged(): void
          }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          /** A. */
          export class A {
            /** Existing. */
            _existing() {}
            /** Exposed. */
            _exposed() {}
            /** Added. */
            _added() {}
          }
          export interface B {
            _untagged(): void
          }
        `,
      },
    })
    expect(check(head, base).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:A#_added', 'exposed-underscore'],
      ['foo:A#_exposed', 'exposed-underscore'],
      ['foo:B#_untagged', 'exposed-underscore'],
    ])
  })

  it('enforces JSDoc scope and exemptions', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          export type PlainType = string
          export interface PlainInterface {
            undocumentedProp: number
            undocumentedMethod(): void
          }
          /** Base class. */
          export abstract class Base {
            abstract abstractMethod(): void
            /** Base method. */
            baseMethod(): void {}
          }
          /** Child class. */
          export class Child extends Base implements PlainInterface {
            constructor(public paramProp: number) { super() }
            abstractMethod(): void {}
            baseMethod(): void {}
            undocumentedProp = 1
            undocumentedMethod(): void {}
            ownMethod(): void {}
            /** @see Base.baseMethod */
            linkedMethod(): void {}
            /** @deprecated Use ownMethod instead. */
            oldMethod(): void {}
            [Symbol.iterator]() { return [][Symbol.iterator]() }
          }
          export enum MissingEnum { A, B }
          export const missingConst = 1
          export function missingFn() {}
          /**
           * Internal function.
           * @internal
           */
          export function internalFn() {}
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:Base#abstractMethod', 'missing-jsdoc'],
      ['foo:Child#ownMethod', 'missing-jsdoc'],
      ['foo:Child#paramProp', 'missing-jsdoc'],
      ['foo:MissingEnum', 'missing-jsdoc'],
      ['foo:missingConst', 'missing-jsdoc'],
      ['foo:missingFn', 'missing-jsdoc'],
    ])
  })

  it('validates modifier tag placement and typed JSDoc tags', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** Service. */
          export class Svc {
            /**
             * Typed overload.
             * @param {string} name - key.
             */
            get<K extends 'a' | 'b'>(name: K): number
            get(name: string): any
            get(name: string) { return 0 }

            /** First overload. */
            narrow(x: number): number
            narrow(x: string): string
            narrow(x: number | string) { return x }

            missingFirst(x: number): number
            /** Second overload only. */
            missingFirst(x: string): string
            missingFirst(x: number | string) { return x }

            /** @experimental Misplaced summary. */
            badTag(): void {}
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:Svc#badTag', 'invalid-tag-position'],
      ['foo:Svc#badTag', 'missing-jsdoc'],
      ['foo:Svc#get', 'redundant-jsdoc-type'],
      ['foo:Svc#missingFirst', 'missing-jsdoc'],
    ])
  })

  it('validates the @dispatch of events, the members of the type arguments of the cordis EventEmitter', () => {
    const head = catalog({
      cordis: {
        'index.ts': `
          /** An event emitter. */
          export class EventEmitter<E> {
            /** Listen. */
            on<K extends keyof E>(name: K, listener: E[K]): void {}
          }
          export interface Events {
            /**
             * Valid emit.
             * @dispatch emit
             */
            'ok/emit'(id: string): void
            /**
             * Valid cascade.
             * @dispatch cascade
             */
            'ok/cascade'(id: string, next: () => void): void
            /** Missing mode. */
            'bad/missing'(id: string): void
            /**
             * Invalid mode value.
             * @dispatch waterfall
             */
            'bad/value'(id: string): void
            /**
             * Mismatched next.
             * @dispatch emit
             */
            'bad/next'(id: string, next: () => void): void
            /**
             * Missing next.
             * @dispatch cascade
             */
            'bad/cascade'(id: string): void
            /**
             * Internal event still requires mode.
             * @internal
             */
            'bad/internal'(id: string): void
          }
          /** A context. */
          export class Context {}
          export interface Context extends Pick<EventEmitter<Events>, 'on'> {}
          /** Not an event map. */
          export interface Other {
            /** Not an event. */
            plain(id: string): void
          }
        `,
      },
      foo: {
        'index.ts': `
          import { EventEmitter } from 'cordis'
          declare module 'cordis' {
            interface Events {
              /** Augmented event without mode. */
              'foo/missing'(id: string): void
            }
          }
          export interface FooEvents {
            /** Missing mode. */
            'missing'(): void
          }
          /** A service. */
          export class Foo {
            /** The emitter. */
            events = new EventEmitter<FooEvents>()
          }
        `,
      },
      // Another class named \`EventEmitter\` declares no event map.
      bar: {
        'index.ts': `
          /** Another emitter. */
          export class EventEmitter<E> {}
          export interface BarEvents {
            /** Not an event. */
            'missing'(): void
          }
          /** A service. */
          export class Bar {
            /** The emitter. */
            events = new EventEmitter<BarEvents>()
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['cordis:Events#"bad/cascade"', 'invalid-event-dispatch'],
      ['cordis:Events#"bad/internal"', 'invalid-event-dispatch'],
      ['cordis:Events#"bad/missing"', 'invalid-event-dispatch'],
      ['cordis:Events#"bad/next"', 'invalid-event-dispatch'],
      ['cordis:Events#"bad/value"', 'invalid-event-dispatch'],
      ['cordis:Events#"foo/missing"', 'invalid-event-dispatch'],
      ['foo:FooEvents#missing', 'invalid-event-dispatch'],
    ])
  })

  it('reports unexported same-package symbols referenced by public APIs', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          interface Hidden { x: number }
          export interface Visible { y: number }
          /** Public API referencing hidden type. */
          export function exposed(a: Hidden, b: Visible): void {}
          /**
           * Internal API may reference hidden type.
           * @internal
           */
          export function internalApi(a: Hidden): void {}
        `,
      },
      bar: {
        'index.ts': `
          import type { Visible } from 'foo'
          declare module 'foo' {
            interface Visible {
              /** Augmented field. */
              extra?: number
            }
          }
          /** Plugin referencing augmented symbol from another package. */
          export function useVisible(v: Visible): void {}
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule, issue.message])).toEqual([
      ['foo:exposed', 'forgotten-export', 'function `foo:exposed` references unexported symbol `Hidden`.'],
    ])
  })

  it('reports cross-package bracket access to private members while allowing same-package access', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** Service class. */
          export class Store {
            private secret = 1
            private static token = 'x'
            constructor(private owner: string) {}
          }
          /** Same-package friend. */
          export function samePkg(s: Store) {
            return [s['secret'], Store['token'], s['owner']]
          }
        `,
      },
      bar: {
        'index.ts': `
          import { Store } from 'foo'
          /** Existing violation. */
          export function readOld(s: Store) {
            return s['secret']
          }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          /** Service class. */
          export class Store {
            private secret = 1
            private static token = 'x'
            constructor(private owner: string) {}
          }
          /** Same-package friend. */
          export function samePkg(s: Store) {
            return [s['secret'], Store['token'], s['owner']]
          }
        `,
      },
      bar: {
        'index.ts': `
          import { Store } from 'foo'
          /** Existing violation shifted down. */
          export function readOld(s: Store) {
            return s['secret']
          }
          /** New violations. */
          export function readNew(s: Store) {
            return [Store['token'], s['owner']]
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule, issue.file])).toEqual([
      ['foo:Store#secret', 'cross-package-internal', 'packages/bar/src/index.ts'],
      ['foo:Store.token', 'cross-package-internal', 'packages/bar/src/index.ts'],
      ['foo:Store#owner', 'cross-package-internal', 'packages/bar/src/index.ts'],
    ])
    expect(check(head, base).map(issue => [issue.id, issue.rule])).toEqual([
      ['foo:Store.token', 'cross-package-internal'],
      ['foo:Store#owner', 'cross-package-internal'],
    ])
  })

  it('exempts computed-symbol overrides and requires JSDoc on merged class-interface members', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          const kHook = Symbol('hook')
          /** Base class. */
          export class Base {
            /** Hook key. */
            static readonly hook: typeof kHook = kHook;
            /** Base hook. */
            [kHook](): void {}
          }
          /** Derived class. */
          export class Derived extends Base {
            [Base.hook](): void {}
          }
          export interface Merged {
            /** Documented method. */
            documented(): void
            undocumented(): void
          }
          /** Merged class. */
          export class Merged {}
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule])).toEqual([
      ['foo:Merged#undocumented', 'missing-jsdoc'],
    ])
  })

  it('reports mutable array types on top-level non-rest parameters unless directly mutated', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          export interface Opts { items: string[] }
          export interface Callable {
            (values: string[]): void
            new (items: Array<number>): object
          }
          /** Functions. */
          export function badArray(items: string[]): void {}
          /** Array generic. */
          export function badGeneric(items: Array<number>): void {}
          /** Union and optional. */
          export function badUnion(a?: (string[]) | string, b: number | Array<string> = 1): void {}
          /** Inferred default array. */
          export function badInferred(items = ['a']): void {}
          /** Shadowed inner array mutation does not exempt the parameter. */
          export function badShadowed(items: string[]): void {
            const fn = () => {
              const items: string[] = []
              items.push('x')
            }
            void [items, fn]
          }
          /** Rest parameter is exempt. */
          export function okRest(...args: string[]): void {
            void args
          }
          /** Directly mutated parameters are exempt. */
          export function okMutated(a: string[], b: number[], c: string[], d: (string | undefined)[]): void {
            a.push('x')
            b[0] = 1
            c.length = 0
            delete d[0]
          }
          /** Overloaded function checks implementation body for direct mutation. */
          export function okOverloadMutated(items: string[]): void
          export function okOverloadMutated(items: number[]): void
          export function okOverloadMutated(items: (string | number)[]) {
            items.splice(0, 1)
          }
          /** Parameters passed to mutable array parameters or assigned/returned as mutable arrays are exempt. */
          function consumeMutable(arr: string[]): void { arr.push('x') }
          /** Forwarding to mutable callee is exempt. */
          export function okForward(items: string[]): void {
            consumeMutable(items)
          }
          /** Assigning to mutable target or returning mutable array is exempt. */
          export function okAssignAndReturn(a: string[], b: string[]): string[] {
            let target: string[] = []
            target = a
            void target
            return b
          }
          /** Constructor parameter property mutated by a class method is exempt. */
          export class MutatingQueue {
            constructor(private input: string[]) {}
            /** Shift next item. */
            next(): string | undefined {
              return this.input.shift()
            }
          }
          /** Readonly forms and non-top-level arrays are allowed. */
          export function ok(
            a: readonly string[],
            b: ReadonlyArray<number>,
            c: Readonly<string[]>,
            d: Opts,
            e: { nested: string[] },
            f: (cbItems: string[]) => void,
            g: [string, number],
            ...rest: readonly string[]
          ): void {}
          /**
           * Internal callable is also checked when not mutated.
           * @internal
           */
          export function internalReadOnly(items: string[]): void {
            void items.length
          }
          /**
           * Internal callable mutating in place is exempt.
           * @internal
           */
          export function internalMutate(items: string[]): void {
            items.sort()
          }
          /** Overloaded function ignores implementation signature. */
          export function overloaded(items: readonly string[]): void
          export function overloaded(items: string[]) {}
          /** Service class. */
          export class Service {
            constructor(public items: string[]) {}
            /** Method. */
            run(this: Service, list: number[]): void {}
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'mutable-array-param').map(issue => [issue.id, issue.message]).sort()).toEqual([
      ['foo:Callable#()', 'signature `foo:Callable#()` has mutable array parameter `values`; use a readonly array type instead.'],
      ['foo:Callable#new()', 'signature `foo:Callable#new()` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:Service#constructor', 'constructor `foo:Service#constructor` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:Service#run', 'method `foo:Service#run` has mutable array parameter `list`; use a readonly array type instead.'],
      ['foo:badArray', 'function `foo:badArray` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:badGeneric', 'function `foo:badGeneric` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:badInferred', 'function `foo:badInferred` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:badShadowed', 'function `foo:badShadowed` has mutable array parameter `items`; use a readonly array type instead.'],
      ['foo:badUnion', 'function `foo:badUnion` has mutable array parameter `a`; use a readonly array type instead.'],
      ['foo:badUnion', 'function `foo:badUnion` has mutable array parameter `b`; use a readonly array type instead.'],
      ['foo:internalReadOnly', 'function `foo:internalReadOnly` has mutable array parameter `items`; use a readonly array type instead.'],
    ])
  })

  it('reports redundant public modifiers on class members and readonly/override constructor parameter properties', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** Base class. */
          export class Base {
            /** Base field. */
            x = 1
          }
          /** Class. */
          export class Existing {
            /** Existing violation. */
            public oldField = 1
          }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          /** Base class. */
          export class Base {
            /** Base field. */
            x = 1
          }
          /** Class. */
          export class Existing extends Base {
            public constructor(
              /** Plain public param property is required. */
              public okParam: number,
              /** Readonly alone is sufficient. */
              readonly okReadonly: number,
              /** Redundant public with readonly. */
              public readonly badReadonly: number,
              /** Redundant public with override. */
              public override x: number,
            ) {
              super()
            }
            /** Existing violation. */
            public oldField = 1
            /** Redundant public field. */
            public newField = 2
            /** Redundant public static. */
            public static version = 1
            /** Redundant public method. */
            public method(): void {}
            /** Redundant public accessor. */
            public get value(): number { return 1 }
            /** Redundant public on overload implementation. */
            overloaded(v: string): void
            public overloaded(v: any) {}
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'redundant-public').map(issue => issue.id).sort()).toEqual([
      'foo:Existing#badReadonly',
      'foo:Existing#constructor',
      'foo:Existing#method',
      'foo:Existing#newField',
      'foo:Existing#oldField',
      'foo:Existing#overloaded',
      'foo:Existing#value',
      'foo:Existing#x',
      'foo:Existing.version',
    ])
    expect(check(head, base).filter(issue => issue.rule === 'redundant-public').map(issue => issue.id).sort()).toEqual([
      'foo:Existing#badReadonly',
      'foo:Existing#constructor',
      'foo:Existing#method',
      'foo:Existing#newField',
      'foo:Existing#overloaded',
      'foo:Existing#value',
      'foo:Existing#x',
      'foo:Existing.version',
    ])
  })

  it('reports cross-package usages of workspace @deprecated APIs while exempting same-package and deprecated scopes', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** @deprecated Use newFn. */
          export function oldFn(): number { return 1 }
        `,
      },
      bar: {
        'index.ts': `
          import { oldFn } from 'foo'
          /** Existing cross-package caller. */
          export function existingCross(): number {
            return oldFn()
          }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          /** @deprecated Use newFn. */
          export function oldFn(): number { return 1 }
          /** @deprecated Old value. */
          export const oldVal = 42
          /** @deprecated Old class. */
          export class OldClass {
            /** Static helper. */
            static helper(): void {}
          }
          /** Class with deprecated constructor. */
          export class LegacyCtor {
            /** @deprecated */
            constructor() {}
          }
          /** Enum with deprecated member. */
          export enum Mode {
            Active = 1,
            /** @deprecated */
            Legacy = 2,
          }
          /** @deprecated Old namespace. */
          export namespace OldNs {
            export interface Item { id: string }
          }
          export interface Opts {
            /** @deprecated */
            legacy?: boolean
          }
          export type TypeOpts = {
            /** @deprecated */
            oldFlag?: boolean
          }
          /** Overloaded with one deprecated overload. */
          export function mixed(x: string): void
          /** @deprecated Pass a string instead. */
          export function mixed(x: number): void
          export function mixed(x: string | number) {}
          /** All-deprecated overloaded method container. */
          export class Service {
            /** @deprecated */
            legacy(x: string): void
            legacy(x: any) {
              void x
            }
          }
          /** Same-package usages are exempt. */
          export function samePkgCaller(): number {
            return oldFn()
          }
        `,
      },
      bar: {
        'index.ts': `
          import { LegacyCtor, mixed, Mode, OldClass, oldFn, type OldNs, oldVal, type Opts, Service, type TypeOpts } from 'foo'
          export { oldFn } from 'foo'
          /**
           * Wrapper still deprecated: exempt.
           * @deprecated
           */
          export function deprecatedWrapper(): number {
            const c = new OldClass()
            void c
            return oldFn()
          }
          /**
           * JSDoc reference to {@link oldFn} is exempt.
           * @see oldFn
           */
          export function okCaller(opts: Opts): void {
            mixed('ok')
            void Mode.Active
            void opts
          }
          /** Existing cross-package caller shifted down. */
          export function existingCross(): number {
            return oldFn()
          }
          /** New cross-package usages. */
          export function badCross(svc: Service, opts: Opts, topts: TypeOpts, item: OldNs.Item): void {
            svc.legacy('a')
            svc['legacy']('b')
            void new OldClass()
            void new LegacyCtor()
            OldClass.helper()
            void Mode.Legacy
            mixed(123)
            const { legacy } = opts
            const x: Opts = { legacy: true }
            const y = { oldVal }
            void [legacy, x, y, topts.oldFlag, item]
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'deprecated-usage').map(issue => [issue.file, issue.id]).sort()).toEqual([
      ['packages/bar/src/index.ts', 'foo:LegacyCtor#constructor'],
      ['packages/bar/src/index.ts', 'foo:Mode.Legacy'],
      ['packages/bar/src/index.ts', 'foo:OldClass'],
      ['packages/bar/src/index.ts', 'foo:OldClass.helper'],
      ['packages/bar/src/index.ts', 'foo:OldNs.Item'],
      ['packages/bar/src/index.ts', 'foo:Opts#legacy'],
      ['packages/bar/src/index.ts', 'foo:Opts#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:TypeOpts#oldFlag'],
      ['packages/bar/src/index.ts', 'foo:mixed'],
      ['packages/bar/src/index.ts', 'foo:oldFn'],
      ['packages/bar/src/index.ts', 'foo:oldVal'],
    ])
    expect(check(head, base).filter(issue => issue.rule === 'deprecated-usage').map(issue => [issue.file, issue.id]).sort()).toEqual([
      ['packages/bar/src/index.ts', 'foo:LegacyCtor#constructor'],
      ['packages/bar/src/index.ts', 'foo:Mode.Legacy'],
      ['packages/bar/src/index.ts', 'foo:OldClass'],
      ['packages/bar/src/index.ts', 'foo:OldClass.helper'],
      ['packages/bar/src/index.ts', 'foo:OldNs.Item'],
      ['packages/bar/src/index.ts', 'foo:Opts#legacy'],
      ['packages/bar/src/index.ts', 'foo:Opts#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:TypeOpts#oldFlag'],
      ['packages/bar/src/index.ts', 'foo:mixed'],
      ['packages/bar/src/index.ts', 'foo:oldVal'],
    ])
  })

  it('supports // api-catalog: allow() and expect() directives across comments and blank lines', () => {
    const head = catalog({
      dep: {
        'index.ts': `
          /** @deprecated Use newFn. */
          export function oldFn(): number { return 1 }
        `,
      },
      foo: {
        'index.ts': `
          import { oldFn } from 'dep'
          // api-catalog explains its purpose without a colon (ignored)
          /* // api-catalog: allow(unknown-block-comment) */

          // api-catalog: allow(mutable-array-param) -- placed above JSDoc and blank line

          /** Documented function. */
          export function aboveJsDoc(items: string[]): void { void items }

          /** Documented function. */
          // api-catalog: expect(mutable-array-param) -- placed below JSDoc
          export function belowJsDoc(items: string[]): void { void items }

          // api-catalog: allow(mutable-array-param) -- silent when rule is not triggered
          /** Already readonly. */
          export function unusedAllow(items: readonly string[]): void { void items }

          // api-catalog: expect(mutable-array-param)
          /** Unfulfilled expect. */
          export function badExpect(items: readonly string[]): void { void items }

          /** Stacked directives and expression-level directive. */
          export class Svc {
            // api-catalog: expect(redundant-public)
            // api-catalog: expect(mutable-array-param)
            /** Stacked method. */
            public stacked(items: string[]): number {
              const s = \`prefix \${items.length} // api-catalog: allow(bogus)\`
              const re = /foo\\/\\/ api-catalog: allow(bogus)/
              void [s, re]
              // api-catalog: expect(deprecated-usage) -- compatibility shim
              return oldFn()
            }
          }

          // api-catalog: allow(mutable-array-param, unknown-rule)
          /** Unknown rule alongside valid rule. */
          export function partialInvalid(items: string[]): void { void items }

          // api-catalog: allow()
          /** Empty rule list. */
          export function emptyRules(): void {}

          // api-catalog: deny(mutable-array-param)
          /** Invalid modifier. */
          export function badModifier(): void {}

          // api-catalog: allow(mutable-array-param) missing separator
          /** Missing double dash before reason. */
          export function badReason(): void {}

          // api-catalog: allow(invalid-directive)
          /** Meta-rule cannot be suppressed. */
          export function metaRule(): void {}

          // api-catalog: allow(mutable-array-param)
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule, issue.message])).toEqual([
      ['foo:badExpect', 'unfulfilled-expect', 'expected rule `mutable-array-param` on line 21 was not triggered.'],
      ['api-catalog', 'invalid-directive', 'unknown rule `unknown-rule` in api-catalog directive.'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive `allow()`; expected `allow(...)` or `expect(...)`.'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive `deny(mutable-array-param)`; expected `allow(...)` or `expect(...)`.'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive `allow(mutable-array-param) missing separator`; expected `allow(...)` or `expect(...)`.'],
      ['api-catalog', 'invalid-directive', 'unknown rule `invalid-directive` in api-catalog directive.'],
      ['api-catalog', 'invalid-directive', 'api-catalog directive has no following code line.'],
    ])
  })

  it('evaluates directives before comparing head against base', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** Existing violation without directive. */
          export function a(items: string[]): void { void items }
          // api-catalog: expect(mutable-array-param)
          /** Fulfilled expect in base. */
          export function b(items: string[]): void { void items }
          // api-catalog: allow(mutable-array-param)
          /** Suppressed in base. */
          export function c(items: string[]): void { void items }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          // api-catalog: expect(mutable-array-param)
          /** Adding expect on pre-existing violation succeeds. */
          export function a(items: string[]): void { void items }
          // api-catalog: expect(mutable-array-param)
          /** Fixing violation without removing expect fails. */
          export function b(items: readonly string[]): void { void items }
          /** Removing allow without fixing violation fails. */
          export function c(items: string[]): void { void items }
        `,
      },
    })
    expect(check(head, base).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:b', 'unfulfilled-expect'],
      ['foo:c', 'mutable-array-param'],
    ])
  })

  it('reports cross-package access to @internal APIs while allowing same-package access and re-exports', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** @internal */
          export function internalFn(): number { return 1 }
          /** @internal */
          export interface InternalType { x: number }
          /** @internal */
          export const symbols = {
            token: Symbol('token'),
          }
          /** Public service. */
          export class Service {
            /** @internal */
            secretMethod(): void {}
          }
          /** Same-package usage is allowed. */
          export function samePkg(svc: Service): number {
            svc.secretMethod()
            void symbols.token
            return internalFn()
          }
        `,
      },
      bar: {
        'index.ts': `
          import { internalFn, type InternalType, Service, symbols } from 'foo'
          export * from 'foo'
          /** Cross-package usages of @internal APIs. */
          export function useInternal(svc: Service, arg: InternalType): number {
            svc.secretMethod()
            void [arg, symbols.token]
            return internalFn()
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'cross-package-internal').map(issue => [issue.file, issue.id]).sort()).toEqual([
      ['packages/bar/src/index.ts', 'foo:InternalType'],
      ['packages/bar/src/index.ts', 'foo:Service#secretMethod'],
      ['packages/bar/src/index.ts', 'foo:internalFn'],
      ['packages/bar/src/index.ts', 'foo:symbols.token'],
    ])
  })

  it('treats same-package @internal types referenced in public signatures as forgotten-export', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** @internal */
          export interface InternalOpt { x: number }
          export namespace Ns {
            /** @internal */
            export interface Hidden { y: number }
            export interface Visible { z: number }
          }
          /** Public API leaking declaration-level internal types. */
          export function leak(a: InternalOpt, b: Ns.Hidden, c: Ns.Visible): void {
            void [a, b, c]
          }
          /**
           * Internal API may reference internal types.
           * @internal
           */
          export function okInternal(a: InternalOpt, b: Ns.Hidden): void {
            void [a, b]
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'forgotten-export').map(issue => [issue.id, issue.message])).toEqual([
      ['foo:leak', 'function `foo:leak` references unexported symbol `Hidden`.'],
      ['foo:leak', 'function `foo:leak` references unexported symbol `InternalOpt`.'],
    ])
  })

  it('exempts non-recursive file-private type aliases while recursively checking their referenced types', () => {
    const head = catalog({
      undeclared: {
        'index.ts': `
          export interface ExternalSecret { id: string }
        `,
      },
      foo: {
        'helper.ts': `
          type HelperLocal = string | number
          /** Public helper returning a file-private type alias. */
          export function fromHelper(): HelperLocal { return 1 }
        `,
        'index.ts': `
          import type { ExternalSecret } from 'undeclared'
          export { fromHelper } from './helper.ts'
          export interface PublicNode { next?: NodeRef }
          type NodeRef = PublicNode | null
          type Leaf = string | number
          type Pair<T = Leaf> = readonly [T, Leaf]
          export namespace Ns {
            type LocalInNs = Pair<boolean>
            /** Uses namespace-private type alias. */
            export function useNsLocal(x: LocalInNs): void { void x }
          }
          namespace PrivateNs {
            export type InPrivateNs = string | boolean
          }
          /** Uses non-recursive file-private type aliases only. */
          export function ok(a: Pair, b: NodeRef, c: PrivateNs.InPrivateNs): Pair {
            void [a, b, c]
            return [1, 'a']
          }

          interface HiddenIface { x: number }
          /** @internal */
          export interface InternalIface { y: number }
          type LeaksHidden = HiddenIface | null
          type LeaksInternal = { inner: InternalIface }
          type LeaksDep = ExternalSecret | null
          /** Leaks private and internal types through file-private aliases. */
          export function leakThroughAlias(a: LeaksHidden, b: LeaksInternal, c: LeaksDep): void {
            void [a, b, c]
          }
        `,
      },
    }, {
      manifests: {
        undeclared: {},
        foo: {},
      },
    })
    const issues = check(head)
      .filter(issue => issue.rule === 'forgotten-export' || issue.rule === 'undeclared-type-dependency')
      .map(issue => [issue.id, issue.rule, issue.message])
    expect(issues).toEqual([
      ['foo:leakThroughAlias', 'forgotten-export', 'function `foo:leakThroughAlias` references unexported symbol `HiddenIface`.'],
      ['foo:leakThroughAlias', 'forgotten-export', 'function `foo:leakThroughAlias` references unexported symbol `InternalIface`.'],
      ['foo:leakThroughAlias', 'undeclared-type-dependency', 'function `foo:leakThroughAlias` references type from undeclared dependency `undeclared`.'],
    ])
  })

  it('reports @internal, submodule-exported, recursive and merged type aliases as forgotten-export', () => {
    const head = catalog({
      foo: {
        'sub.ts': `
          export type SubDirect = string | number
          type SubNamed = boolean | number
          export { type SubNamed }
          export namespace SubNs {
            export type InSubNs = string | boolean
          }
          export namespace Dotted.Inner {
            export type InDotted = number | null
          }
        `,
        'index.ts': `
          import type { SubDirect, SubNamed, SubNs, Dotted } from './sub.ts'
          /** @internal */
          type InternalAlias = string | number
          /** @internal */
          namespace InternalNs {
            export type InInternalNs = string | number
          }
          type SelfRec = { next?: SelfRec }
          type WrapRec = SelfRec | null
          type MutualA = { b?: MutualB }
          type MutualB = { a?: MutualA }
          type Merged = string | number
          namespace Merged {
            export const tag = 1
          }
          /** Uses submodule-exported type aliases not re-exported from package entry. */
          export function useSub(a: SubDirect, b: SubNamed, c: SubNs.InSubNs, d: Dotted.Inner.InDotted): void {
            void [a, b, c, d]
          }
          /** Uses internal type aliases. */
          export function useInternal(a: InternalAlias, b: InternalNs.InInternalNs): void {
            void [a, b]
          }
          /** Uses recursive and merged type aliases. */
          export function useRecursive(a: SelfRec, b: WrapRec, c: MutualA, d: Merged): void {
            void [a, b, c, d]
          }
        `,
      },
    })
    const issues = check(head)
      .filter(issue => issue.rule === 'forgotten-export')
      .map(issue => [issue.id, issue.message])
    expect(issues).toEqual([
      ['foo:useInternal', 'function `foo:useInternal` references unexported symbol `InInternalNs`.'],
      ['foo:useInternal', 'function `foo:useInternal` references unexported symbol `InternalAlias`.'],
      ['foo:useRecursive', 'function `foo:useRecursive` references unexported symbol `Merged`.'],
      ['foo:useRecursive', 'function `foo:useRecursive` references unexported symbol `MutualA`.'],
      ['foo:useRecursive', 'function `foo:useRecursive` references unexported symbol `SelfRec`.'],
      ['foo:useSub', 'function `foo:useSub` references unexported symbol `InDotted`.'],
      ['foo:useSub', 'function `foo:useSub` references unexported symbol `InSubNs`.'],
      ['foo:useSub', 'function `foo:useSub` references unexported symbol `SubDirect`.'],
      ['foo:useSub', 'function `foo:useSub` references unexported symbol `SubNamed`.'],
    ])
  })

  it('reports undeclared type dependencies for non-private packages', () => {
    const head = catalog({
      dep: {
        'index.ts': `
          export interface DepType { id: string }
        `,
      },
      undeclared: {
        'index.ts': `
          export interface MissingWsType { x: number }
        `,
      },
      app: {
        'index.ts': `
          import type { DepType } from 'dep'
          import type { MissingWsType } from 'undeclared'
          import type { ExtDeclared } from 'ext-declared'
          import type { ExtMissing } from 'ext-missing'
          import type { LibType } from 'typed-lib'
          /** Declared workspace, peer and external dependencies are allowed. */
          export function ok(a: DepType, b: ExtDeclared): Promise<string> {
            void [a, b]
            return Promise.resolve('')
          }
          /** Undeclared workspace, external and @types dependencies are reported. */
          export function bad(a: MissingWsType, b: ExtMissing, c: LibType): import('ext-inline').InlineType {
            void [a, b, c]
            return {} as any
          }
          /**
           * Internal APIs are exempt.
           * @internal
           */
          export function internalFn(a: MissingWsType): void { void a }
        `,
      },
      priv: {
        'index.ts': `
          import type { MissingWsType } from 'undeclared'
          /** Private packages are exempt. */
          export function privFn(a: MissingWsType): void { void a }
        `,
      },
    }, {
      manifests: {
        dep: {},
        undeclared: {},
        app: {
          dependencies: { 'ext-declared': '^1.0.0', 'typed-lib': '^1.0.0' },
          peerDependencies: { dep: '*' },
          devDependencies: { undeclared: '*', 'ext-missing': '^1.0.0', '@types/typed-lib': '^1.0.0' },
        },
        priv: {
          private: true,
        },
      },
      extraFiles: {
        'node_modules/ext-declared/package.json': JSON.stringify({ name: 'ext-declared', types: 'index.d.ts' }),
        'node_modules/ext-declared/index.d.ts': 'export interface ExtDeclared { a: number }\n',
        'node_modules/ext-missing/package.json': JSON.stringify({ name: 'ext-missing', types: 'index.d.ts' }),
        'node_modules/ext-missing/index.d.ts': 'export interface ExtMissing { b: number }\n',
        'node_modules/ext-inline/package.json': JSON.stringify({ name: 'ext-inline', types: 'index.d.ts' }),
        'node_modules/ext-inline/index.d.ts': 'export interface InlineType { c: number }\n',
        'node_modules/typed-lib/package.json': JSON.stringify({ name: 'typed-lib', main: 'index.js' }),
        'node_modules/typed-lib/index.js': 'export {}\n',
        'node_modules/@types/typed-lib/package.json': JSON.stringify({ name: '@types/typed-lib', types: 'index.d.ts' }),
        'node_modules/@types/typed-lib/index.d.ts': 'export interface LibType { d: number }\n',
      },
    })
    expect(check(head).filter(issue => issue.rule === 'undeclared-type-dependency').map(issue => [issue.id, issue.message]).sort()).toEqual([
      ['app:bad', 'function `app:bad` references type from undeclared dependency `@types/typed-lib`.'],
      ['app:bad', 'function `app:bad` references type from undeclared dependency `ext-inline`.'],
      ['app:bad', 'function `app:bad` references type from undeclared dependency `ext-missing`.'],
      ['app:bad', 'function `app:bad` references type from undeclared dependency `undeclared`.'],
    ])
  })

  it('validates @param tags against callable parameters and constructor parameter properties', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /**
           * Valid params including dotted path and overload union.
           * @param opts - options object.
           * @param opts.flag - flag option.
           * @param extra - extra argument on second overload.
           */
          export function ok(opts: { flag?: boolean }): void
          export function ok(opts: { flag?: boolean }, extra: number): void
          export function ok(opts: { flag?: boolean }, extra?: number) { void [opts, extra] }

          /**
           * Function-typed variable supports param tags.
           * @param value - input value.
           */
          export const okFnVar: (value: string) => void = (value) => { void value }

          /**
           * Non-callable variable with param tag.
           * @param ghost - invalid.
           */
          export const badVar = 1

          /**
           * Unknown parameter name.
           * @param renamed - stale name.
           * @param missing.nested - stale root.
           */
          export function badParam(actual: string): void { void actual }

          /**
           * Class with param tag on class declaration.
           * @param bogus - invalid.
           */
          export class Svc {
            /**
             * Constructor repeating public/protected param properties.
             * @param pub - redundant.
             * @param prot - redundant.
             * @param priv - private param property is allowed in constructor param tags.
             * @param regular - regular param is allowed.
             */
            constructor(
              /** Public prop. */
              public pub: string,
              /** Protected prop. */
              protected prot: string,
              private priv: string,
              regular: number,
            ) {
              void [this.priv, regular]
            }
          }

          /** Hidden parameters. */
          export function hide(
            /** @hidden */ a: string,
            b: string,
            /** @hidden */ c?: string,
          ): void { void [a, b, c] }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'invalid-param-tag').map(issue => [issue.id, issue.message])).toEqual([
      ['foo:Svc', 'class `foo:Svc` has `@param` `bogus` on a non-callable declaration.'],
      ['foo:Svc#constructor', 'constructor `foo:Svc#constructor` repeats parameter property `prot` in constructor `@param`; document it on the parameter property instead.'],
      ['foo:Svc#constructor', 'constructor `foo:Svc#constructor` repeats parameter property `pub` in constructor `@param`; document it on the parameter property instead.'],
      ['foo:badParam', 'function `foo:badParam` documents unknown parameter `missing.nested` in `@param`.'],
      ['foo:badParam', 'function `foo:badParam` documents unknown parameter `renamed` in `@param`.'],
      ['foo:badVar', 'variable `foo:badVar` has `@param` `ghost` on a non-callable declaration.'],
      ['foo:hide', 'function `foo:hide` hides parameter `a`, which a parameter that is not hidden follows; only trailing parameters can be hidden.'],
    ])
  })

  it('reports hidden entries that are neither experimental nor deprecated', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** A service. */
          export class Svc {
            /** @hidden */
            constructor() {}
            /**
             * Experimental.
             * @experimental
             * @hidden
             */
            exp() {}
            /**
             * Deprecated.
             * @deprecated
             * @hidden
             */
            dep() {}
            /** @hidden */
            [Symbol.iterator]() { return [][Symbol.iterator]() }
            /** Partially hidden. */
            run(a: string): void
            /** @hidden */
            run(a: number): void
            run(a: unknown) { void a }
            /** @hidden */
            all(a: string): void
            /** @hidden */
            all(a: number): void
            all(a: unknown) { void a }
          }

          /**
           * Experimental container.
           * @experimental
           */
          export namespace Exp {
            /** @hidden */
            export const value = 1
          }

          /** An enum. */
          export enum Kind {
            A,
            /** @hidden */
            B,
            /**
             * @experimental
             * @hidden
             */
            C,
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'hidden-stable').map(issue => issue.id).sort()).toEqual([
      'foo:Kind',
      'foo:Svc#all',
      'foo:Svc#constructor',
    ])
  })

  it('reports invalid expansion tags', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** A type. */
          export type Valid = 1
          /** @expand list */
          export type Alias = 1
          /** Options. */
          export interface Options {}
          /** @expand */
          export interface Expanded {}
          /** A value. */
          export const value = 1
          /** A fiber. */
          export class Fiber {
            /**
             * Expands.
             * @expandType Valid
             * @expandType Missing
             * @expandType value
             * @expandType Valid table
             * @expandType Valid list
             * @expandType Options list
             * @preventExpand Expanded
             * @preventExpand Options
             */
            run(): void {}
            /**
             * Expands in the old form.
             * @expand Valid
             */
            stop(): void {}
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'invalid-expand-tag').map(issue => issue.message)).toEqual([
      'type `foo:Alias` has `@expand` `list`, whose mode applies only to an interface.',
      'method `foo:Fiber#run` has `@expandType` `Missing`, which does not resolve to an entry.',
      'method `foo:Fiber#run` has `@expandType` `value`, which is not a type alias or interface.',
      'method `foo:Fiber#run` has `@expandType` `Valid table`, whose mode is not code, list or section.',
      'method `foo:Fiber#run` has `@expandType` `Valid list`, whose mode applies only to an interface.',
      'method `foo:Fiber#run` has `@expandType` `Options list`, whose mode list requires a parameter of that type.',
      'method `foo:Fiber#run` has `@preventExpand` `Options`, which names a type without an `@expand` tag.',
      'method `foo:Fiber#stop` has `@expand` `Valid`, which applies only to a type alias or interface; use `@expandType` <reference> to expand a type in the documentation of an entry.',
    ])
  })

  it('reports @instance tags that are not identifiers, not on classes or in conflict', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /**
           * A context.
           * @instance ctx
           * @instance context
           */
          export class Context {}
          /**
           * A fiber.
           * @instance my fiber
           */
          export class Fiber {}
          /**
           * A function.
           * @instance fn
           */
          export function run(): void {}
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'invalid-instance-tag').map(issue => issue.message)).toEqual([
      'class `foo:Context` has `@instance` `context`, which conflicts with another `@instance` tag.',
      'class `foo:Fiber` has `@instance` `my fiber`, which is not an identifier.',
      'function `foo:run` has `@instance` `fn`, which applies only to classes and interfaces.',
    ])
  })

  it('reports @rename tags that are not paths or in conflict', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** A context. */
          export interface Context {
            /**
             * The timer.
             * @rename std.timer
             * @rename std:timer
             * @rename timer
             */
            'std:timer': number
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'invalid-rename-tag').map(issue => issue.message)).toEqual([
      'property `foo:Context#"std:timer"` has `@rename` `std:timer`, which is not a chain of identifiers joined by ".".',
      'property `foo:Context#"std:timer"` has `@rename` `timer`, which conflicts with another `@rename` tag.',
    ])
  })

  it('reports redundant, duplicate and shadowed stability tags with required exemptions', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /**
           * Experimental class.
           * @experimental
           */
          export class ExpClass {
            /**
             * Redundant experimental.
             * @experimental
             */
            repeated(): void {}
            /**
             * Underscore member requires direct experimental tag: exempt.
             * @experimental
             */
            _requiredDirect(): void {}
          }
          /**
           * Deprecated class.
           * @deprecated
           */
          export class DepClass {
            /**
             * Bare deprecated is redundant.
             * @deprecated
             */
            bare(): void {}
            /**
             * Specific replacement pointer is exempt.
             * @deprecated Use newMethod() instead.
             */
            withPointer(): void {}
          }
          /**
           * Experimental namespace.
           * @experimental
           */
          export namespace ExpNs {
            /**
             * Redundant on namespace member.
             * @experimental
             */
            export function helper(): void {}
          }
          /**
           * Duplicate and shadowed tags on one declaration.
           * @internal
           * @experimental
           * @experimental
           */
          export function multiTag(): void {}
          /**
           * Deprecation combines with a stability tag.
           * @experimental
           * @deprecated
           */
          export function combined(): void {}
          /**
           * Overloads with distinct stability tags on separate declarations are allowed.
           * @experimental
           */
          export function overloaded(x: string): void
          /** @deprecated Pass a string. */
          export function overloaded(x: number): void
          export function overloaded(x: string | number) { void x }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'redundant-stability-tag').map(issue => [issue.id, issue.message]).sort()).toEqual([
      ['foo:DepClass#bare', 'method `foo:DepClass#bare` repeats `@deprecated` which is already inherited from its container.'],
      ['foo:ExpClass#repeated', 'method `foo:ExpClass#repeated` repeats `@experimental` which is already inherited from its container.'],
      ['foo:ExpNs.helper', 'function `foo:ExpNs.helper` repeats `@experimental` which is already inherited from its container.'],
      ['foo:multiTag', 'function `foo:multiTag` has `@experimental` shadowed by a higher-precedence stability tag.'],
      ['foo:multiTag', 'function `foo:multiTag` specifies `@experimental` more than once.'],
    ])
  })
})
