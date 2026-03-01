import { size } from './utils/vector-math.js';
import assert from 'assert';

console.log('Testing size function...');

const from = [15.998, 0.002, 0.002] as const;
const to = [0.002, 15.998, 15.998] as const;

const s = size(from, to);
console.log('Size:', s);

try {
    assert.strictEqual(s[0], 15.996, 'X size should be 15.996');
    console.log('Test passed!');
} catch (e: any) {
    console.error('Test failed:', e.message);
    process.exit(1);
}
