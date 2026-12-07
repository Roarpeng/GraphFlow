import { A } from './a.js';

// The receiver is an inline object type that has nothing to do with A.
export function duck(x: { cancel: (id: string) => void }): void {
  x.cancel('duck');
}
