import { greet } from './hub.js';

function withParam(greet: (value: string) => string): string {
  return greet('a parameter shadows the import');
}

function withClosure(): string {
  const greet = (value: string): string => `local ${value}`;
  return greet('a closure shadows the import');
}

function withCallback(items: string[]): string[] {
  return items.map((greet) => greet('a callback parameter shadows the import'));
}

function real(): string {
  return greet('the import itself');
}

export const all = [withParam, withClosure, withCallback, real];
