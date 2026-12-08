import { A } from './a.js';
import { Unrelated } from './unrelated.js';

export function run(a: A, u: Unrelated): void {
  a.cancel('typed');
  u.cancel('not-a-method-of-Unrelated');
}
