// The few Node modules the TypeScript tests use (the package has no @types/node: the Worker runs on
// workerd). Node's built-in SQLite stands in for the Durable Object's (test/appConfig.test.ts).
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
  }
}

declare module 'node:fs' {
  export function readdirSync(path: URL, options: { recursive: true; encoding: 'utf8' }): string[];
  export function readFileSync(path: URL, encoding: 'utf8'): string;
}

interface ImportMeta {
  readonly url: string;
}
