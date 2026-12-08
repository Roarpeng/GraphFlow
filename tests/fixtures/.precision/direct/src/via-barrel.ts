import { greet } from './barrel.js';

export function viaBarrel(): string {
  return greet('barrel');
}
