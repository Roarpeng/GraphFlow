import { Base, Child } from './base.js';

export function use(b: Base, c: Child): void {
  b.cancel('base');
  c.cancel('child');
}
