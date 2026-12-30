import { describe, expect, it } from 'vitest'
import { check, diff, render, REPORT_MARKER } from '../src/index.ts'
import { catalog } from './utils.ts'

describe('render', () => {
  it('uses api-catalog marker with a trailing blank line and reports no changes for an empty diff', () => {
    const empty = { added: [], removed: [], modified: [] }
    expect(REPORT_MARKER).toBe('<!-- api-catalog -->')
    expect(render(empty)).toBe([
      '<!-- api-catalog -->',
      '',
      'No API changes.',
      '',
    ].join('\n'))
  })

  it('renders the deprecation of an overload before its signature', () => {
    const source = (tag: string) => `${tag}\nexport function foo(x: string): void\nexport function foo(x: number): void\nexport function foo(x: any) {}\n`
    const output = render(diff(catalog({ foo: { 'index.ts': source('') } }), catalog({ foo: { 'index.ts': source('/** @deprecated */') } })))
    expect(output).toContain([
      '// packages/foo/src/index.ts:2',
      '// export function foo(x: string): void',
      '// export function foo(x: number): void',
      '/** @deprecated */',
      'export function foo(x: string): void',
      'export function foo(x: number): void',
    ].join('\n'))
  })

  it('renders the stability and the deprecation of an entry, omitting those of its container', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /**
           * Experimental and deprecated.
           * @experimental
           * @deprecated
           */
          export class Old {
            /** Inherited. */
            inherited(): void {}
          }
        `,
      },
    })
    expect(render(diff({ ...head, entries: [] }, head))).toContain([
      '/** @experimental @deprecated */',
      'export class Old {',
      '  inherited(): void',
      '}',
    ].join('\n'))
  })

  it('renders whole-added interfaces without per-member locations and keeps valid TypeScript syntax', () => {
    const base = catalog({
      foo: {
        'index.ts': 'export interface Empty {}\n',
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          export interface Empty extends Error {}
          export interface CustomError extends Error {
            error: any
            suppressed: any
          }
          export interface CustomErrorConstructor {
            new (error: any, suppressed: any): CustomError
            (error: any, suppressed: any): CustomError
            readonly prototype: CustomError
          }
          /** Custom error constructor. */
          export const CustomError: CustomErrorConstructor = null as any
        `,
      },
    })

    const output = render(diff(base, head))

    expect(output).toBe([
      '<!-- api-catalog -->',
      '',
      '## `foo`',
      '',
      '### Added',
      '',
      '```ts',
      '// packages/foo/src/index.ts:13',
      'export const CustomError: CustomErrorConstructor',
      'export interface CustomError extends Error {',
      '  error: any',
      '  suppressed: any',
      '}',
      '',
      '// packages/foo/src/index.ts:7',
      'export interface CustomErrorConstructor {',
      '  (error: any, suppressed: any): CustomError;',
      '  new (error: any, suppressed: any): CustomError;',
      '  readonly prototype: CustomError',
      '}',
      '```',
      '',
      '### Modified',
      '',
      '```ts',
      '// packages/foo/src/index.ts:2',
      '// export interface Empty {}',
      'export interface Empty extends Error {}',
      '```',
      '',
    ].join('\n'))
  })

  it('renders default-only declarations without export prefix and places export default last', () => {
    const base = catalog({ foo: { 'index.ts': '' } })
    const head = catalog({
      foo: {
        'index.ts': `
          namespace Env {
            export interface Config {
              populate?: boolean
            }
          }
          /** Env component. */
          const Env = { name: 'env' as const }
          export default Env
        `,
      },
    })
    expect(render(diff(base, head))).toBe([
      '<!-- api-catalog -->',
      '',
      '## `foo`',
      '',
      '### Added',
      '',
      '```ts',
      '// packages/foo/src/index.ts:8',
      'const Env: {',
      '  name: "env";',
      '}',
      '',
      'namespace Env {',
      '  // packages/foo/src/index.ts:3',
      '  interface Config {',
      '    populate?: boolean | undefined',
      '  }',
      '}',
      '',
      '// packages/foo/src/index.ts:9',
      'export default Env',
      '```',
      '',
    ].join('\n'))
  })

  it('omits the namespace merged into a declaration, whose members are listed on their own', () => {
    const base = catalog({ foo: { 'index.ts': '/** Foo. */\nexport class Foo {}\n' } })
    const head = catalog({
      foo: { 'index.ts': '/** Foo. */\nexport class Foo {}\nexport interface Foo extends Error {}\nexport namespace Foo {\n  export type Item = string\n}\n' },
    })
    const output = render(diff(base, head))
    expect(output).toContain([
      '### Modified',
      '',
      '```ts',
      '// packages/foo/src/index.ts:2',
      '// export class Foo {}',
      'export class Foo {}',
      'export interface Foo extends Error {}',
      '```',
    ].join('\n'))
    expect(output).not.toMatch(/namespace Foo \{\}|^namespace$/m)
  })

  it('renders added, modified and removed APIs compactly in containers', () => {
    const base = catalog({
      foo: {
        'index.ts': `
          /** Foo class. */
          export class Foo {
            /** Stable method whose signature changes. */
            sigOnly(x: number): number { return x }
            /**
             * Deprecated method whose signature changes.
             * @deprecated Use sigOnly.
             */
            depSig(x: number): void {}
            /**
             * Experimental method becoming deprecated.
             * @experimental
             */
            stabOnly(): void {}
            /**
             * Experimental method becoming stable.
             * @experimental
             */
            graduate(): void {}
            /**
             * Experimental method changing both stability and signature.
             * @experimental
             */
            both(x: number): void {}
            /** Static property becoming experimental. */
            static flag = true
            /** Removed method. */
            oldMethod(): void {}
          }
          export namespace Ns {
            /** Removed helper. */
            export function gone(): void {}
          }
        `,
      },
    })
    const head = catalog({
      foo: {
        'index.ts': `
          /** Foo class. */
          export class Foo {
            /** Stable method whose signature changes. */
            sigOnly(x: string): string { return x }
            /**
             * Deprecated method whose signature changes.
             * @deprecated Use sigOnly.
             */
            depSig(x: string): void {}
            /**
             * Deprecated method.
             * @deprecated Use graduate.
             */
            stabOnly(): void {}
            /** Graduated method. */
            graduate(): void {}
            /**
             * Deprecated method changing both.
             * @deprecated
             */
            both(x: string): void {}
            /**
             * Static property becoming experimental.
             * @experimental
             */
            static flag = true
            /**
             * Added method.
             * @experimental
             */
            addedMethod(): void {}
          }
          export namespace Ns {
            /** Added type. */
            export type Item = string
          }
        `,
      },
    })

    const output = render(diff(base, head))

    expect(output).toBe([
      '<!-- api-catalog -->',
      '',
      '## `foo`',
      '',
      '### Added',
      '',
      '```ts',
      'interface Foo {',
      '  // packages/foo/src/index.ts:32',
      '  /** @experimental */',
      '  addedMethod(): void',
      '}',
      '',
      'namespace Ns {',
      '  // packages/foo/src/index.ts:36',
      '  type Item = string;',
      '}',
      '```',
      '',
      '### Modified',
      '',
      '```ts',
      'class Foo {',
      '  // packages/foo/src/index.ts:22',
      '  // /** @experimental */',
      '  // both(x: number): void',
      '  /** @deprecated */',
      '  both(x: string): void',
      '  // packages/foo/src/index.ts:10',
      '  /** @deprecated */',
      '  // depSig(x: number): void',
      '  depSig(x: string): void',
      '  // packages/foo/src/index.ts:17',
      '  // /** @experimental */',
      '  graduate(): void',
      '  // packages/foo/src/index.ts:5',
      '  // sigOnly(x: number): number',
      '  sigOnly(x: string): string',
      '  // packages/foo/src/index.ts:15',
      '  // /** @experimental */',
      '  /** @deprecated */',
      '  stabOnly(): void',
      '  // packages/foo/src/index.ts:27',
      '  /** @experimental */',
      '  static flag: boolean',
      '}',
      '```',
      '',
      '### Removed',
      '',
      '```ts',
      'interface Foo {',
      '  // packages/foo/src/index.ts:29',
      '  oldMethod(): void',
      '}',
      '',
      'namespace Ns {',
      '  // packages/foo/src/index.ts:33',
      '  function gone(): void',
      '}',
      '```',
      '',
    ].join('\n'))
  })

  it('groups module augmentations under the declaring package wrapped in declare module', () => {
    const base = catalog({
      core: { 'index.ts': 'export interface Events {}\n' },
      plugin: {
        'index.ts': `
          import 'core'
          declare module 'core' {
            interface Events {
              'plugin/ping'(): void
            }
          }
        `,
      },
    })
    const head = catalog({
      core: { 'index.ts': 'export interface Events {}\n' },
      plugin: {
        'index.ts': `
          import 'core'
          declare module 'core' {
            interface Events {
              /**
               * Ping event.
               * @experimental
               * @dispatch emit
               */
              'plugin/ping'(): void
              /**
               * Pong event.
               * @experimental
               * @dispatch emit
               */
              'plugin/pong'(): void
            }
          }
        `,
      },
    })

    expect(render(diff(base, head))).toBe([
      '<!-- api-catalog -->',
      '',
      '## `plugin`',
      '',
      '### Added',
      '',
      '```ts',
      "declare module 'core' {",
      '  interface Events {',
      '    // packages/plugin/src/index.ts:16',
      '    /** @experimental */',
      '    "plugin/pong"(): void',
      '  }',
      '}',
      '```',
      '',
      '### Modified',
      '',
      '```ts',
      "declare module 'core' {",
      '  interface Events {',
      '    // packages/plugin/src/index.ts:10',
      '    /** @experimental */',
      '    "plugin/ping"(): void',
      '  }',
      '}',
      '```',
      '',
    ].join('\n'))
  })

  it('omits inherited members whose change duplicates the change of their original member', () => {
    const source = (type: string) => `
      /** Fiber class. */
      export class Fiber {
        /** Register an effect. */
        effect(x: ${type}): void {}
      }
      export interface Context extends Pick<Fiber, 'effect'> {}
    `
    const base = catalog({ foo: { 'index.ts': source('number') } })
    const head = catalog({ foo: { 'index.ts': source('string') } })

    expect(render(diff(base, head))).toBe([
      '<!-- api-catalog -->',
      '',
      '## `foo`',
      '',
      '### Modified',
      '',
      '```ts',
      'interface Fiber {',
      '  // packages/foo/src/index.ts:5',
      '  // effect(x: number): void',
      '  effect(x: string): void',
      '}',
      '```',
      '',
    ].join('\n'))
  })

  it('renders API check issues as a linked table', () => {
    const head = catalog({
      foo: {
        'index.ts': 'export function undocumented(): void {}\n',
      },
    })
    const output = render({ added: [], removed: [], modified: [] }, {
      repository: 'https://github.com/cordiverse/cordis',
      headCommit: 'abcdef',
      issues: check(head),
    })
    expect(output).toContain('## API Check Issues')
    expect(output).toContain('[packages/foo/src/index.ts:1](https://github.com/cordiverse/cordis/blob/abcdef/packages/foo/src/index.ts#L1)')
    expect(output).toContain('`missing-jsdoc`')
  })

  it('renders package names and JSDoc tags of issue messages in code spans', () => {
    const head = catalog({
      foo: {
        'index.ts': `
          /** @internal */
          export function internalFn(): void {}
        `,
      },
      bar: {
        'index.ts': `
          import { internalFn } from '@acme/foo'
          /** Calls an internal function. */
          export function callInternal(): void { internalFn() }
        `,
      },
    }, {
      manifests: {
        foo: { name: '@acme/foo' },
        bar: { name: '@acme/bar', dependencies: { '@acme/foo': '*' } },
      },
    })
    const issues = check(head)
    expect(issues.map(issue => issue.rule)).toEqual(['cross-package-internal'])
    expect(issues[0].message).toContain('`@internal` API `@acme/foo:internalFn` from `@acme/bar`')
    const output = render({ added: [], removed: [], modified: [] }, { issues })
    expect(output).toContain('`@internal` API `@acme/foo:internalFn` from `@acme/bar`')
  })

  it('locates entries and issues relative to the repository root of a workspace in a subdirectory', () => {
    const head = catalog({
      foo: {
        'index.ts': 'export function undocumented(): void {}\n',
      },
    })
    const output = render(diff({ ...head, entries: [] }, head), {
      repository: 'https://github.com/cordiverse/cordis',
      headCommit: 'abcdef',
      issues: check(head),
      subdir: 'workspace',
    })
    expect(output).toContain('// workspace/packages/foo/src/index.ts:1')
    expect(output).toContain('[workspace/packages/foo/src/index.ts:1](https://github.com/cordiverse/cordis/blob/abcdef/workspace/packages/foo/src/index.ts#L1)')
  })

  it('scans private workspace packages and labels them (private) in Markdown', () => {
    const base = catalog({ foo: { 'index.ts': '' } })
    const head = catalog({
      foo: {
        'index.ts': '/** Public helper. */\nexport function pub(): void {}\n',
      },
      'priv': {
        'index.ts': '/** Private pkg helper. */\nexport function helper(): void {}\n',
      },
    })
    // Simulate private flag on priv entries as produced by extract() on `"private": true` packages.
    for (const entry of head.entries) {
      if (entry.module === 'priv') entry.private = true
    }
    const output = render(diff(base, head))
    expect(output).toContain('## `foo`\n')
    expect(output).toContain('## `priv` (private)\n')
  })
})
