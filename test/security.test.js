import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { secretEqual, token, validOrigin, cleanText, platforms, statuses } from '../src/security.js';
test('secrets are compared without accepting other types', () => { assert.equal(secretEqual('abc','abc'), true); assert.equal(secretEqual('abc','abd'), false); assert.equal(secretEqual(undefined,'abc'), false); });
test('tokens are unpredictable length and distinct', () => { assert.equal(token().length, 43); assert.notEqual(token(), token()); });
test('origin comparison is exact', () => { assert.equal(validOrigin('https://rcc.example','https://rcc.example'),true); assert.equal(validOrigin('https://rcc.example.evil','https://rcc.example'),false); assert.equal(validOrigin(undefined,'https://rcc.example'),false); });
test('input validation rejects empty and excessive names', () => { assert.equal(cleanText('  hi ',4),'hi'); assert.equal(cleanText(' ',4),null); assert.equal(cleanText('hello',4),null); assert.equal(cleanText({},4),null); });
test('platforms and statuses have constrained values', () => { assert.ok(platforms.includes('website')); assert.ok(statuses.includes('limited')); assert.ok(!statuses.includes('approved')); });
