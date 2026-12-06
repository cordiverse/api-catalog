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
          }
        `,
      },
    })
    expect(check(head).map(issue => [issue.id, issue.rule]).sort()).toEqual([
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
})
