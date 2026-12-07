import assert from 'node:assert/strict';
import { greet } from '../src/hub.js';

assert.equal(greet('test'), 'hello test');
