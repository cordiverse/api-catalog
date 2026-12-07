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
      ['foo:B#_internal', 'exposed-underscore'],
      ['foo:B#_param', 'exposed-underscore'],
      ['foo:I#_method', 'exposed-underscore'],
      ['foo:I#_property', 'exposed-underscore'],
      ['foo:_A', 'exposed-underscore'],
      ['foo:_f', 'exposed-underscore'],
    ])
  })

  it('requires private over @internal only for underscore-prefixed members of non-internal classes', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          export interface I {
            /** @internal */
            _okInterface(): void
          }
          /**
           * Internal class.
           * @internal
           */
          export class InternalClass {
            /** @internal */
            _okInternalClass(): void {}
          }
          /** Public class. */
          export class PublicClass {
            private _okPrivate = 1
            /** @internal */
            okInternalMethod(): void {}
            /** @internal */
            static okInternalStatic = 1
            /** @internal */
            _badMethod(): void {}
            /** @internal */
            static _badStatic = 1
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:PublicClass#_badMethod', 'exposed-underscore'],
      ['foo:PublicClass._badStatic', 'exposed-underscore'],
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
    expect(check(head).map(issue => [issue.id, issue.rule])).toEqual([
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

  it('validates modifier tag placement, typed JSDoc tags and @mode on Events', () => {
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
          export interface Events {
            /**
             * Valid emit.
             * @mode emit
             */
            'ok/emit'(id: string): void
            /** Missing mode. */
            'bad/missing'(id: string): void
            /**
             * Invalid mode value.
             * @mode broadcast
             */
            'bad/value'(id: string): void
            /**
             * Mismatched next.
             * @mode emit
             */
            'bad/next'(id: string, next: () => void): void
            /**
             * Missing next.
             * @mode waterfall
             */
            'bad/waterfall'(id: string): void
            /**
             * Internal event still requires mode.
             * @internal
             */
            'bad/internal'(id: string): void
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
      ['foo:Events#"bad/internal"', 'invalid-event-mode'],
      ['foo:Events#"bad/missing"', 'invalid-event-mode'],
      ['foo:Events#"bad/next"', 'invalid-event-mode'],
      ['foo:Events#"bad/value"', 'invalid-event-mode'],
      ['foo:Events#"bad/waterfall"', 'invalid-event-mode'],
      ['foo:Svc#badTag', 'invalid-tag-position'],
      ['foo:Svc#badTag', 'missing-jsdoc'],
      ['foo:Svc#get', 'redundant-jsdoc-type'],
      ['foo:Svc#missingFirst', 'missing-jsdoc'],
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
      ['foo:exposed', 'forgotten-export', 'function foo:exposed references unexported symbol "Hidden".'],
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
      ['foo:Store#secret', 'cross-package-private', 'packages/bar/src/index.ts'],
      ['foo:Store.token', 'cross-package-private', 'packages/bar/src/index.ts'],
      ['foo:Store#owner', 'cross-package-private', 'packages/bar/src/index.ts'],
    ])
    expect(check(head, base).map(issue => [issue.id, issue.rule])).toEqual([
      ['foo:Store.token', 'cross-package-private'],
      ['foo:Store#owner', 'cross-package-private'],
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
      ['foo:Callable#()', 'signature foo:Callable#() has mutable array parameter "values"; use a readonly array type instead.'],
      ['foo:Callable#new()', 'signature foo:Callable#new() has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:Service#constructor', 'constructor foo:Service#constructor has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:Service#run', 'method foo:Service#run has mutable array parameter "list"; use a readonly array type instead.'],
      ['foo:badArray', 'function foo:badArray has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:badGeneric', 'function foo:badGeneric has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:badInferred', 'function foo:badInferred has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:badShadowed', 'function foo:badShadowed has mutable array parameter "items"; use a readonly array type instead.'],
      ['foo:badUnion', 'function foo:badUnion has mutable array parameter "a"; use a readonly array type instead.'],
      ['foo:badUnion', 'function foo:badUnion has mutable array parameter "b"; use a readonly array type instead.'],
      ['foo:internalReadOnly', 'function foo:internalReadOnly has mutable array parameter "items"; use a readonly array type instead.'],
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

  it('reports non-deprecated workspace usages of workspace @deprecated APIs and exempts deprecated scopes', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** @deprecated Use newFn. */
          export function oldFn(): number { return 1 }
          /** Existing caller. */
          export function existingCaller(): number {
            return oldFn()
          }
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
              // Inside deprecated method implementation: exempt.
              oldFn()
            }
          }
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
          /** Existing caller shifted down. */
          export function existingCaller(): number {
            return oldFn()
          }
          /** New same-package usages. */
          export function badSamePkg(opts: Opts, topts: TypeOpts, item: OldNs.Item): void {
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
      bar: {
        'index.ts': `
          import { oldFn, Service } from 'foo'
          export { oldFn } from 'foo'
          /** Existing cross-package caller shifted down. */
          export function existingCross(): number {
            return oldFn()
          }
          /** New cross-package usage. */
          export function badCross(svc: Service): void {
            svc.legacy('a')
            svc['legacy']('b')
          }
        `,
      },
    })
    expect(check(head).filter(issue => issue.rule === 'deprecated-usage').map(issue => [issue.file, issue.id]).sort()).toEqual([
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:oldFn'],
      ['packages/foo/src/index.ts', 'foo:LegacyCtor#constructor'],
      ['packages/foo/src/index.ts', 'foo:Mode.Legacy'],
      ['packages/foo/src/index.ts', 'foo:OldClass'],
      ['packages/foo/src/index.ts', 'foo:OldClass.helper'],
      ['packages/foo/src/index.ts', 'foo:OldNs.Item'],
      ['packages/foo/src/index.ts', 'foo:Opts#legacy'],
      ['packages/foo/src/index.ts', 'foo:Opts#legacy'],
      ['packages/foo/src/index.ts', 'foo:TypeOpts#oldFlag'],
      ['packages/foo/src/index.ts', 'foo:mixed'],
      ['packages/foo/src/index.ts', 'foo:oldFn'],
      ['packages/foo/src/index.ts', 'foo:oldVal'],
    ])
    expect(check(head, base).filter(issue => issue.rule === 'deprecated-usage').map(issue => [issue.file, issue.id]).sort()).toEqual([
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/bar/src/index.ts', 'foo:Service#legacy'],
      ['packages/foo/src/index.ts', 'foo:LegacyCtor#constructor'],
      ['packages/foo/src/index.ts', 'foo:Mode.Legacy'],
      ['packages/foo/src/index.ts', 'foo:OldClass'],
      ['packages/foo/src/index.ts', 'foo:OldClass.helper'],
      ['packages/foo/src/index.ts', 'foo:OldNs.Item'],
      ['packages/foo/src/index.ts', 'foo:Opts#legacy'],
      ['packages/foo/src/index.ts', 'foo:Opts#legacy'],
      ['packages/foo/src/index.ts', 'foo:TypeOpts#oldFlag'],
      ['packages/foo/src/index.ts', 'foo:mixed'],
      ['packages/foo/src/index.ts', 'foo:oldVal'],
    ])
  })

  it('supports // api-catalog: allow() and expect() directives across comments and blank lines', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          // api-catalog explains its purpose without a colon (ignored)
          /* // api-catalog: allow(unknown-block-comment) */

          /** @deprecated Use newFn. */
          export function oldFn(): number { return 1 }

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
      ['foo:badExpect', 'unfulfilled-expect', 'expected rule "mutable-array-param" on line 23 was not triggered.'],
      ['api-catalog', 'invalid-directive', 'unknown rule "unknown-rule" in api-catalog directive.'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive "allow()"; expected allow(...) or expect(...).'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive "deny(mutable-array-param)"; expected allow(...) or expect(...).'],
      ['api-catalog', 'invalid-directive', 'invalid api-catalog directive "allow(mutable-array-param) missing separator"; expected allow(...) or expect(...).'],
      ['api-catalog', 'invalid-directive', 'unknown rule "invalid-directive" in api-catalog directive.'],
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
})
